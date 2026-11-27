const { maxDurationMinutes, maxFileBytes, maxFileSizeMb } = require('../config');

const maxDuration = maxDurationMinutes * 60;
const encodeBlockSize = 1152;
const mp3Rates = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
let fileSequence = 0;

function checkDuration(duration) {
  if (duration > maxDuration + 0.05) {
    throw new Error(`请选择 ${maxDurationMinutes} 分钟以内的音频。`);
  }
  return duration;
}

async function readAudioDuration(path) {
  const duration = await new Promise((resolve, reject) => {
    const audio = wx.createInnerAudioContext();
    let settled = false;
    let startedProbe = false;
    const finish = (error, duration) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      audio.destroy();
      if (error) reject(error);
      else resolve(duration);
    };
    const fail = () => finish(new Error('无法读取音频时长，请选择能正常播放的 MP3、M4A 或 WAV。'));
    const reportDuration = () => {
      if (settled) return true;
      const duration = audio.duration;
      if (!Number.isFinite(duration) || duration <= 0) return false;
      finish(null, duration);
      return true;
    };
    const timer = setTimeout(fail, 10000);
    try {
      audio.volume = 0;
      audio.onCanplay(() => {
        if (reportDuration() || startedProbe) return;
        startedProbe = true;
        audio.play();
      });
      audio.onPlay(reportDuration);
      audio.onTimeUpdate(reportDuration);
      audio.onError(fail);
      audio.src = path;
    } catch {
      fail();
    }
  });
  return checkDuration(duration);
}

function fileCall(method, options) {
  const fs = wx.getFileSystemManager();
  return new Promise((resolve, reject) => fs[method]({ ...options, success: resolve, fail: reject }));
}

function closeAudioContext(context) {
  if (context) Promise.resolve(context.close()).catch(() => {});
}

function decode(context, data) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('读取音频超时，请重新选择文件。')), 45000);
    const fail = () => {
      clearTimeout(timeout);
      reject(new Error('无法读取这份音频，请选择能正常播放的 MP3、M4A 或 WAV 文件。'));
    };
    try {
      context.decodeAudioData(data, (buffer) => {
        clearTimeout(timeout);
        resolve(buffer);
      }, fail);
    } catch {
      fail();
    }
  });
}

async function readLocalAudio(file) {
  if (typeof wx.createWebAudioContext !== 'function') {
    throw new Error('当前微信版本无法在手机上剪辑音频，请更新微信后重试。');
  }
  let data;
  try {
    ({ data } = await fileCall('readFile', { filePath: file.path }));
  } catch {
    throw new Error('无法读取聊天文件，请在聊天里重新下载后再选择。');
  }
  const context = wx.createWebAudioContext();
  try {
    const buffer = await decode(context, data);
    if (!buffer?.length || !buffer.numberOfChannels || !Number.isFinite(buffer.duration)) {
      throw new Error('文件中没有可剪辑的音频。');
    }
    return { context, buffer, name: file.name, duration: checkDuration(buffer.duration) };
  } catch (error) {
    closeAudioContext(context);
    throw error;
  }
}

function toPcm16(sample) {
  const bounded = Math.max(-1, Math.min(1, sample));
  return bounded * (bounded < 0 ? 32768 : 32767);
}

function copyPcm(channel, output, firstFrame, inputFrameCount, resampleRatio) {
  if (resampleRatio === 1) {
    for (let i = 0; i < output.length; i += 1) output[i] = toPcm16(channel[firstFrame + i]);
    return;
  }
  for (let i = 0; i < output.length; i += 1) {
    const inputFrame = (firstFrame + i) * resampleRatio;
    const start = Math.floor(inputFrame);
    const fraction = inputFrame - start;
    const next = Math.min(start + 1, inputFrameCount - 1);
    output[i] = toPcm16(channel[start] * (1 - fraction) + channel[next] * fraction);
  }
}

function discardLocalFile(path) {
  if (path) fileCall('unlink', { filePath: path }).catch(() => {});
}

function nextOutputPath(format) {
  return `${wx.env.USER_DATA_PATH}/audio-trim-${Date.now()}-${fileSequence++}.${format}`;
}

function localResult(sourceName, localPath, duration, format) {
  const name = sourceName.replace(/\.[^.]+$/, '').slice(0, 100) || '音频';
  return { localPath, ownedPath: localPath, name: `${name}（剪辑版）.${format}`, duration };
}

async function readRange(file, position, length) {
  try {
    const { data } = await fileCall('readFile', { filePath: file.path, position, length });
    if (data.byteLength !== length) throw new Error('unexpected end of source');
    return new Uint8Array(data);
  } catch {
    throw new Error('无法完整读取原音频，请在聊天里重新下载后再选择。');
  }
}

async function detectAudioFormat(file) {
  const bytes = await readRange(file, 0, Math.min(12, file.size));
  const tag = (at) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (tag(0) === 'RIFF' && tag(8) === 'WAVE') return 'wav';
  if (tag(4) === 'ftyp' || tag(4) === 'moov' || tag(4) === 'mdat') return 'm4a';
  const { firstFrameAt, UnsupportedMp3Error } = require('./mp3-frames');
  try {
    await firstFrameAt((position, length) => readRange(file, position, length), file.size);
    return 'mp3';
  } catch (error) {
    if (!(error instanceof UnsupportedMp3Error)) throw error;
    throw new Error('无法识别音频格式，请选择能播放的 MP3、M4A 或 WAV。');
  }
}

async function trimLocalAudio(file, format, head, tail, isAborted, onProgress, { fromVideo = false } = {}) {
  const localPath = nextOutputPath(format);
  const fs = wx.getFileSystemManager();
  const canWriteAt = ['open', 'write', 'close'].every((method) => typeof fs[method] === 'function');
  const saveError = '无法保存音频，请检查微信存储空间后重试。';
  let validResult = false;
  let hasFile = false;
  let fd;
  let written = 0;
  const read = async (position, length) => {
    try {
      return await readRange(file, position, length);
    } catch (error) {
      if (fromVideo) throw new Error('无法读取视频，请确认视频已下载到手机后重试。');
      throw error;
    }
  };
  const write = async (bytes, position = written) => {
    if (fromVideo && position + bytes.byteLength > maxFileBytes) {
      throw new Error(`提取出的音频超过 ${maxFileSizeMb} MB，请先在相册里截短视频。`);
    }
    try {
      if (canWriteAt) {
        if (fd == null) ({ fd } = await fileCall('open', { filePath: localPath, flag: 'w' }));
        const { bytesWritten } = await fileCall('write', {
          fd, data: bytes.buffer, offset: bytes.byteOffset, length: bytes.byteLength, position
        });
        if (bytesWritten !== bytes.byteLength) throw new Error('incomplete write');
      } else {
        if (position !== written) throw new Error('positioned writes not supported');
        const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        await fileCall(hasFile ? 'appendFile' : 'writeFile', { filePath: localPath, data });
        hasFile = true;
      }
      written = Math.max(written, position + bytes.byteLength);
    } catch {
      throw new Error(saveError);
    }
  };
  try {
    const options = { size: file.size, read, append: write, head, tail, isAborted, onProgress };
    let result;
    if (format === 'mp3') result = await require('./mp3-frames').trimMp3Frames(options);
    else if (format === 'wav') result = await require('./wav-trim').trimWav(options);
    else if (format === 'm4a') {
      result = await require('./m4a-trim').trimM4a({
        ...options, canWriteAt, fromVideo, validateDuration: fromVideo ? checkDuration : undefined
      });
    }
    if (fd != null) {
      try {
        await fileCall('close', { fd });
        fd = null;
      } catch {
        throw new Error(saveError);
      }
    }
    if (!result) return null;
    validResult = true;
    if (fromVideo) return { path: localPath, ownedPath: localPath, name: file.name + '.m4a', size: written, duration: result.duration };
    return localResult(file.name, localPath, result.duration, format);
  } finally {
    if (fd != null) await fileCall('close', { fd }).catch(() => {});
    if (!validResult) discardLocalFile(localPath);
  }
}

function extractVideoAudio(file, isAborted, onProgress) {
  return trimLocalAudio(file, 'm4a', 0, 0, isAborted, onProgress, { fromVideo: true });
}

async function encodeLocalAudio(source, start, end, isAborted, onProgress = () => {}) {
  const { Mp3Encoder } = require('../vendor/lamejs');
  const { buffer } = source;
  const sampleRate = mp3Rates.includes(buffer.sampleRate) ? buffer.sampleRate : 44100;
  const resampleRatio = buffer.sampleRate / sampleRate;
  const channelCount = Math.min(2, buffer.numberOfChannels);
  const encoder = new Mp3Encoder(channelCount, sampleRate, 128);
  const channels = Array.from({ length: channelCount }, (_, channel) => buffer.getChannelData(channel));
  const startFrame = Math.round(start * sampleRate);
  const endFrame = Math.min(Math.round(end * sampleRate), Math.floor(buffer.length / resampleRatio));
  if (endFrame <= startFrame) throw new Error('剪掉的时间太长，请保留一段音频。');

  const pcm = channels.map(() => new Int16Array(encodeBlockSize));
  const chunks = [];
  let outputSize = 0;
  let lastYield = Date.now();
  onProgress(0);
  for (let frame = startFrame; frame < endFrame; frame += encodeBlockSize) {
    if (isAborted()) return null;
    const length = Math.min(encodeBlockSize, endFrame - frame);
    const block = pcm.map((array) => array.subarray(0, length));
    channels.forEach((channel, i) => copyPcm(channel, block[i], frame, buffer.length, resampleRatio));
    const packet = encoder.encodeBuffer(block[0], block[1]);
    if (packet.length) {
      chunks.push(packet);
      outputSize += packet.length;
    }
    if (Date.now() - lastYield > 40) {
      onProgress(Math.floor((frame + length - startFrame) / (endFrame - startFrame) * 99));
      await new Promise((resolve) => setTimeout(resolve, 0));
      lastYield = Date.now();
    }
  }
  const lastPacket = encoder.flush();
  chunks.push(lastPacket);
  const output = new Uint8Array(outputSize + lastPacket.length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }

  const localPath = nextOutputPath('mp3');
  try {
    await fileCall('writeFile', { filePath: localPath, data: output.buffer });
  } catch {
    discardLocalFile(localPath);
    throw new Error('无法保存 MP3，请检查微信存储空间后重试。');
  }
  if (isAborted()) {
    discardLocalFile(localPath);
    return null;
  }
  onProgress(100);
  return localResult(source.name, localPath, (endFrame - startFrame) / sampleRate, 'mp3');
}

module.exports = { detectAudioFormat, readAudioDuration, readLocalAudio, closeAudioContext, trimLocalAudio, extractVideoAudio, encodeLocalAudio, discardLocalFile };
