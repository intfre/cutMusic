const assert = require('node:assert/strict');
const test = require('node:test');
const { createPreviewPlayer } = require('../miniprogram/lib/preview-player');

function mockPlayer(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1000 });
  const callbacks = {};
  const stops = [];
  const positions = [];
  const seeks = [];
  const audio = {
    currentTime: 10,
    paused: false,
    play() { callbacks.Play(); },
    seek(time) { seeks.push(time); },
    destroy() {}
  };
  for (const event of ['Canplay', 'Play', 'TimeUpdate', 'Seeked', 'Waiting', 'Ended', 'Pause', 'Stop', 'Error']) {
    audio['on' + event] = (callback) => { callbacks[event] = callback; };
  }
  const player = createPreviewPlayer(audio, {
    first: 10, last: 80, position: 10,
    onPosition: (value) => positions.push(value),
    onPlaying() {},
    onSeeking() {},
    onEnd: () => stops.push('ended'),
    onPause: () => stops.push('paused'),
    onError: () => stops.push('error')
  });
  t.after(() => player.close());
  player.open('example.mp3');
  callbacks.Canplay();
  return { player, audio, callbacks, positions, seeks, stops, tick: (ms) => t.mock.timers.tick(ms) };
}

test('preview advances between native updates and freezes while buffering', (t) => {
  const { audio, callbacks, positions, tick } = mockPlayer(t);
  tick(100);
  assert.equal(positions.at(-1), 10.1);
  tick(100);
  assert.equal(positions.at(-1), 10.2);
  tick(100);
  audio.currentTime = 10.21;
  callbacks.TimeUpdate();
  assert.equal(positions.at(-1), 10.25);
  callbacks.Waiting();
  tick(400);
  assert.equal(positions.at(-1), 10.25);
  audio.currentTime = 10.5;
  callbacks.TimeUpdate();
  assert.equal(positions.at(-1), 10.5);
});

test('an outdated seek callback cannot override a newer drag position', (t) => {
  const { player, audio, callbacks, positions, seeks, stops, tick } = mockPlayer(t);
  player.seek(40);
  player.seek(15.125);
  audio.currentTime = 40;
  callbacks.Seeked();
  callbacks.Seeked();
  assert.deepEqual(seeks, [40, 15.125]);
  tick(100);
  assert.equal(positions.length, 0);
  audio.currentTime = 15.125;
  // 有的设备只更新播放位置，不发 seeked。
  tick(50);
  tick(100);
  assert.ok(positions.at(-1) > 15.125 && positions.at(-1) < 16);
  assert.deepEqual(stops, []);
});
