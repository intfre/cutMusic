const { execFile } = require('node:child_process');
const { constants, createReadStream, createWriteStream } = require('node:fs');
const { access, chmod, copyFile, mkdtemp, open, rm, stat } = require('node:fs/promises');
const { get } = require('node:https');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);
const maxBytes = 100 * 1024 * 1024;
const formats = ['-protocol_whitelist', 'file', '-format_whitelist', 'wav,mov'];
const supportedMp3Rates = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
const binaries = new Map();

class AudioError extends Error {}

async function mediaBinary(name, override, moduleName) {
  if (override) return override;
  if (!binaries.has(name)) {
    const prepare = async () => {
      const bundled = require.resolve(moduleName);
      if (await access(bundled, constants.X_OK).then(() => true, () => false)) return bundled;
      const folder = await mkdtemp(join(tmpdir(), `${name}-`));
      const path = join(folder, name);
      try {
        await copyFile(bundled, path);
        await chmod(path, 0o700);
        return path;
      } catch (error) {
        await rm(folder, { recursive: true, force: true });
        throw error;
      }
    };
    binaries.set(name, prepare().catch((error) => {
      binaries.delete(name);
      throw error;
    }));
  }
  return binaries.get(name);
}

async function readPcmWav(path, size) {
  const file = await open(path, 'r');
  const chunk = Buffer.alloc(16);
  const read = async (position, count) => (await file.read(chunk, 0, count, position)).bytesRead === count;
  try {
    if (!await read(0, 12) || chunk.toString('ascii', 0, 4) !== 'RIFF' || chunk.toString('ascii', 8, 12) !== 'WAVE') return null;
    let format;
    let bytes;
    for (let offset = 12; offset + 8 <= size && !(format && bytes !== undefined);) {
      if (!await read(offset, 8)) return null;
      const tag = chunk.toString('ascii', 0, 4);
      const length = chunk.readUInt32LE(4);
      offset += 8;
      if (offset + length > size) return null;
      if (tag === 'fmt ' && length >= 16 && await read(offset, 16)) {
        if (![1, 3].includes(chunk.readUInt16LE(0))) return null;
        format = {
          channels: chunk.readUInt16LE(2), sample_rate: chunk.readUInt32LE(4), frameBytes: chunk.readUInt16LE(12)
        };
      } else if (tag === 'data') {
        bytes = length;
      }
      offset += length + (length % 2);
    }
    if (!format?.sample_rate || !format.frameBytes || !bytes) return null;
    return { ...format, duration: Math.floor(bytes / format.frameBytes) / format.sample_rate };
  } finally {
    await file.close();
  }
}

async function readAudioInfo(source, job) {
  if (job.inputPath.endsWith('.wav')) {
    const pcm = await readPcmWav(source, job.size);
    if (pcm) return pcm;
  }
  const ffprobe = await mediaBinary('ffprobe', process.env.AUDIO_FFPROBE_PATH, '@ffprobe-installer/linux-x64/ffprobe');
  const { stdout } = await run(ffprobe, [
    '-v', 'error', ...formats, '-select_streams', 'a:0',
    '-show_entries', 'format=duration:stream=duration,codec_type,channels,sample_rate', '-of', 'json', source
  ], { timeout: 8000, maxBuffer: 65536 }).catch((error) => {
    console.error('ffprobe', error.code, error.signal, String(error.stderr || '').slice(0, 300));
    throw new AudioError('云端无法读取这份音频，请选择能播放的 WAV 或 M4A。');
  });
  const info = JSON.parse(stdout);
  const stream = info.streams?.[0];
  if (!stream) throw new AudioError('未找到可以剪辑的音频。');
  return { ...stream, duration: Number(stream.duration) || Number(info.format?.duration) };
}

function download(url, destination, expectedBytes) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const request = get(url, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new AudioError('找不到已上传的音频，请重新选择文件。'));
        return;
      }
      const sizeGuard = new Transform({
        transform(chunk, encoding, done) {
          total += chunk.length;
          if (total > expectedBytes) return done(new AudioError('上传文件大小有误，请重新选择文件。'));
          done(null, chunk);
        }
      });
      pipeline(response, sizeGuard, createWriteStream(destination, { mode: 0o600 })).then(() => {
        if (total !== expectedBytes) reject(new AudioError('上传文件不完整，请重试。'));
        else resolve();
      }, reject);
    });
    const timer = setTimeout(() => request.destroy(new AudioError('云端读取原音频超时，请重试。')), 18000);
    request.on('close', () => clearTimeout(timer));
    request.on('error', reject);
  });
}

async function convert(cloud, job) {
  const started = Date.now();
  const deadline = started + 53000;
  const directory = await mkdtemp(join(tmpdir(), 'audio-transcode-'));
  const source = join(directory, 'source.audio');
  const result = join(directory, 'result.mp3');
  try {
    const response = await cloud.getTempFileURL({ fileList: [job.sourceID] });
    const url = response.fileList[0]?.tempFileURL;
    if (!url || job.size > maxBytes) throw new AudioError('找不到已上传的音频，请重新选择文件。');
    await download(url, source, job.size);
    const stream = await readAudioInfo(source, job);
    const { duration } = stream;
    if (!Number.isFinite(duration) || duration <= 0) throw new AudioError('未找到可以剪辑的音频。');
    if (duration > 3600.05) throw new AudioError('请选择 60 分钟以内的音频。');
    const kept = duration - job.head - job.tail;
    if (kept < 0.25 - 1e-9) throw new AudioError('剪得太多了，请至少保留 0.25 秒。');
    const channels = stream.channels === 1 ? 1 : 2;
    const sourceRate = Number(stream.sample_rate);
    const sampleRate = supportedMp3Rates.includes(sourceRate) ? sourceRate : 44100;
    const bitrate = channels === 2 ? '128k' : sampleRate <= 24000 ? '64k' : '96k';
    const ffmpeg = await mediaBinary('ffmpeg', process.env.AUDIO_FFMPEG_PATH, '@ffmpeg-installer/linux-x64/ffmpeg');
    const timeout = Math.max(1000, deadline - Date.now());
    const compression = kept > 1800 ? '9' : '6';
    await run(ffmpeg, [
      '-nostdin', '-v', 'error', ...formats, '-ss', String(job.head), '-i', source,
      '-t', kept.toFixed(6), '-map', '0:a:0', '-map_metadata', '-1',
      '-c:a', 'libmp3lame', '-compression_level', compression, '-ar', String(sampleRate),
      '-ac', String(channels), '-b:a', bitrate, result
    ], { timeout, maxBuffer: 65536 }).catch((error) => {
      if (error.killed) {
        console.warn('encodeDeadline', { inputBytes: job.size, seconds: kept, encodeBudgetMs: timeout });
        throw new AudioError('云端转码超时，请缩短保留片段后重试。');
      }
      throw error;
    });
    if (!(await stat(result)).size) throw new AudioError('剪辑结果为空，请调整保留时长。');
    const uploaded = await cloud.uploadFile({ cloudPath: job.outputPath, fileContent: createReadStream(result) });
    if (!uploaded.fileID) throw new AudioError('未能保存转码结果，请重试。');
    return { fileID: uploaded.fileID, name: job.name, duration: kept };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

module.exports = { AudioError, convert, maxBytes };
