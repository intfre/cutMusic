const tickMs = 50;
const seekTolerance = 0.12;
const maxClockLeadMs = 250;

function createPreviewPlayer(audio, { first, last, position, onPosition, onPlaying, onSeeking, onEnd, onPause, onError }) {
  let closed = false;
  let playRequested = false;
  let starting = true;
  let advancing = false;
  let seek;
  let nextSeek;
  let anchor = position;
  let anchoredAt = Date.now();
  let lastReported = position;
  let lastNative = NaN;

  function anchorClock(value) {
    anchor = Math.min(last, Math.max(first, value));
    anchoredAt = Date.now();
  }

  function fail() {
    if (!closed) onError();
  }

  function beginPlaying(value) {
    if (starting) {
      starting = false;
      clearTimeout(startTimeout);
      onPlaying();
    }
    lastNative = audio.currentTime;
    audio.volume = 1;
    advancing = true;
    anchorClock(value);
  }

  function requestSeek(target) {
    lastReported = target;
    if (seek) {
      nextSeek = target;
      return;
    }
    advancing = false;
    onSeeking(true);
    audio.volume = 0;
    seek = { target, deadline: Date.now() + 4000 };
    try {
      audio.seek(target);
    } catch {
      fail();
    }
  }

  function finishSeek(actual) {
    const target = seek.target;
    seek = null;
    if (nextSeek != null) {
      const target = nextSeek;
      nextSeek = null;
      requestSeek(target);
      return;
    }
    onSeeking(false);
    beginPlaying(Math.abs(actual - target) <= seekTolerance ? Math.max(target, actual) : target);
    if (audio.paused) audio.play();
  }

  function updateClock() {
    if (closed || !playRequested) return;
    const actual = audio.currentTime;
    if (seek) {
      // 部分设备漏报 seeked，位置到达目标也能继续。跳转期间忽略旧位置。
      if (Math.abs(actual - seek.target) <= seekTolerance) finishSeek(actual);
      else if (Date.now() >= seek.deadline) fail();
      return;
    }
    if (starting) return;
    if (Number.isFinite(actual) && actual >= first && actual > (Number.isFinite(lastNative) ? lastNative : -1)) {
      lastNative = actual;
      if (!audio.paused) advancing = true;
      anchorClock(actual);
    }
    if (!advancing || audio.paused) return;
    const estimate = anchor + Math.min(Date.now() - anchoredAt, maxClockLeadMs) / 1000;
    // 自然播放时不倒退。计时预测只跨越相邻的原生定位回调。
    lastReported = Math.min(last, Math.max(lastReported, estimate));
    if (lastReported >= last) onEnd();
    else onPosition(lastReported);
  }

  audio.onCanplay(() => {
    if (closed || playRequested) return;
    playRequested = true;
    audio.play();
  });
  audio.onPlay(() => {
    if (closed || seek) return;
    const actual = audio.currentTime;
    if (starting && position > 0 && (!Number.isFinite(actual) || Math.abs(actual - position) > seekTolerance)) {
      requestSeek(position);
      return;
    }
    beginPlaying(Number.isFinite(actual) ? Math.max(lastReported, actual) : lastReported);
  });
  audio.onTimeUpdate(updateClock);
  audio.onSeeked(() => {
    if (closed || !seek) return;
    const actual = audio.currentTime;
    if (Math.abs(actual - seek.target) <= 0.35) finishSeek(actual);
  });
  audio.onWaiting(() => { advancing = false; });
  audio.onEnded(() => {
    if (!closed && !seek) onEnd();
  });
  const stopped = () => {
    if (!closed && !seek && !starting) onPause(lastReported);
  };
  audio.onPause(() => {
    if (!closed && audio.paused) stopped();
  });
  audio.onStop(stopped);
  audio.onError(fail);
  const tick = setInterval(updateClock, tickMs);
  const startTimeout = setTimeout(fail, 10000);
  audio.startTime = position;
  audio.volume = position > 0 ? 0 : 1;

  return {
    open(path) {
      audio.src = path;
    },
    seek: requestSeek,
    close() {
      closed = true;
      clearInterval(tick);
      clearTimeout(startTimeout);
      audio.destroy();
    }
  };
}

module.exports = { createPreviewPlayer };
