import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import mp3Frames from '../miniprogram/lib/mp3-frames.js';

const run = promisify(execFile);
const { trimMp3Frames, UnsupportedMp3Error } = mp3Frames;
const port = Number(process.env.AUDIO_TRIM_PORT || 8791);
const host = process.env.AUDIO_TRIM_HOST || '127.0.0.1';
const maxFileSizeMb = 100;
const maxDurationMinutes = 60;
const limitBytes = maxFileSizeMb * 1024 * 1024;
const limitDuration = maxDurationMinutes * 60;
const fileSizeError = `请选择不超过 ${maxFileSizeMb} MB 的音频。`;
const lifetime = 30 * 60 * 1000;
const maxStoredFiles = 48;
const maxActiveJobs = 3;
const root = await mkdtemp(join(tmpdir(), 'wechat-audio-trim-'));
const sources = new Map();
const results = new Map();
const jobs = new Map();
const runningJobs = new Set();
const formatOptions = ['-protocol_whitelist', 'file', '-format_whitelist', 'mp3,wav,mov'];
let activeJobs = 0;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readBody(req, limit) {
  let overflow = Number(req.headers['content-length']) > limit;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (!overflow && size <= limit) {
      chunks.push(chunk);
    } else {
      overflow = true;
    }
  }
  if (overflow) throw new RequestError(413, fileSizeError);
  return Buffer.concat(chunks);
}

async function upload(req) {
  const type = req.headers['content-type'] || '';
  if (!type.startsWith('multipart/form-data')) throw new RequestError(400, '请上传一个音频文件。');
  const body = await readBody(req, limitBytes + 65536);
  let form;
  try {
    form = await new Response(body, { headers: { 'Content-Type': type } }).formData();
  } catch {
    throw new RequestError(400, '读取上传文件失败，请重新选择音频。');
  }
  const files = form.getAll('file');
  const file = files[0];
  if (files.length !== 1 || !(file instanceof File) || !file.size) {
    throw new RequestError(400, '请上传一个非空音频文件。');
  }
  if (file.size > limitBytes) throw new RequestError(413, fileSizeError);

  const id = randomUUID();
  const path = join(root, `${id}.audio`);
  try {
    await writeFile(path, Buffer.from(await file.arrayBuffer()), { mode: 0o600 });
    const { stdout } = await run('ffprobe', [
      '-v', 'error', ...formatOptions, '-select_streams', 'a:0',
      '-show_entries', 'format=duration:stream=duration,codec_type,codec_name', '-of', 'json', path
    ], { timeout: 10000, maxBuffer: 65536 }).catch((error) => {
      if (error.code === 'ENOENT') throw error;
      throw new RequestError(415, '无法读取该音频，请选择能正常播放的 MP3、M4A 或 WAV 文件。');
    });
    const metadata = JSON.parse(stdout);
    const stream = metadata.streams?.[0];
    const duration = Number(stream?.duration) || Number(metadata.format?.duration);
    if (!stream || !Number.isFinite(duration) || duration <= 0) {
      throw new RequestError(415, '文件中没有可剪辑的音频。');
    }
    if (duration > limitDuration) throw new RequestError(422, `请选择 ${maxDurationMinutes} 分钟以内的音频。`);
    const name = String(form.get('filename') || file.name)
      .replace(/[\x00-\x1f\x7f/\\]/g, '_').trim().slice(0, 150) || '音频';
    sources.set(id, { id, path, name, duration, codec: stream.codec_name, size: file.size, expiresAt: Date.now() + lifetime, running: 0 });
    return { id, name, duration };
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}

async function copyMp3(source, path, head, tail) {
  const input = await open(source.path, 'r');
  try {
    const output = await open(path, 'wx', 0o600);
    try {
      return await trimMp3Frames({
        size: source.size,
        head,
        tail,
        async read(position, length) {
          const bytes = Buffer.allocUnsafe(length);
          let read = 0;
          while (read < length) {
            const { bytesRead } = await input.read(bytes, read, length - read, position + read);
            if (!bytesRead) throw new Error('unexpected end of source');
            read += bytesRead;
          }
          return bytes;
        },
        append: (bytes) => output.writeFile(bytes)
      });
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

async function readTrimRequest(req, source) {
  if (!source || source.expiresAt <= Date.now()) {
    throw new RequestError(404, '音频已过期，请重新选择音频。');
  }
  let request;
  try {
    request = JSON.parse(await readBody(req, 1024));
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, '请输入要剪掉的秒数。');
  }
  const { head, tail, mode = 'precise' } = request || {};
  if (mode !== 'fast' && mode !== 'precise') throw new RequestError(400, '导出模式无效。');
  if (mode === 'fast' && source.codec !== 'mp3') throw new RequestError(422, '快速导出仅适用于 MP3。');
  if (![head, tail].every((value) => {
    if (typeof value !== 'number' || value < 0) return false;
    const ms = Math.round(value * 1000);
    return Number.isSafeInteger(ms) && value === ms / 1000;
  })) {
    throw new RequestError(400, '剪辑秒数须为非负数，最多输入三位小数。');
  }
  const duration = source.duration - (head + tail);
  if (duration + 1e-9 < 0.25) throw new RequestError(422, '剪掉的时间太长，请保留一段音频。');
  if (source.expiresAt <= Date.now()) throw new RequestError(404, '音频已过期，请重新选择音频。');
  return { head, tail, duration, mode };
}

async function trim(source, { head, tail, duration, mode }, timeout = 60000) {
  source.running += 1;
  try {
    const id = randomUUID();
    const path = join(root, `${id}.mp3`);
    try {
      if (mode === 'fast') {
        ({ duration } = await copyMp3(source, path, head, tail));
      } else {
        await run('ffmpeg', [
          '-nostdin', '-v', 'error', ...formatOptions, '-ss', String(head), '-i', source.path,
          '-t', duration.toFixed(6), '-map', '0:a:0', '-map_metadata', '-1',
          '-c:a', 'libmp3lame', '-ar', '44100', '-ac', '2', '-b:a', '128k', path
        ], { timeout, maxBuffer: 65536 });
      }
      const file = await stat(path);
      const name = `${source.name.replace(/\.[^.]+$/, '').slice(0, 100) || '音频'}（剪辑版）.mp3`;
      const expiresAt = Date.now() + lifetime;
      results.set(id, { path, size: file.size, name, expiresAt });
      source.expiresAt = expiresAt;
      return { id, name, duration, expiresAt, downloadPath: `/api/results/${id}/download` };
    } catch (error) {
      await rm(path, { force: true });
      if (error instanceof UnsupportedMp3Error) throw new RequestError(422, error.message);
      if (error.code === 'ENOENT' || error.code === 'ENOSPC') throw error;
      throw new RequestError(422, '生成 MP3 失败，请检查原音频能否完整播放。');
    }
  } finally {
    source.running -= 1;
  }
}

async function finishJob(job, source, request) {
  try {
    job.file = await trim(source, request, 120000);
    job.status = 'completed';
    job.expiresAt = job.file.expiresAt;
  } catch (error) {
    job.status = 'failed';
    job.error = error instanceof RequestError ? error.message : '云端转码失败，请重试。';
    if (!(error instanceof RequestError)) console.error(error.code || error.name);
  } finally {
    activeJobs -= 1;
  }
}

async function download(req, res, file) {
  if (!file || file.expiresAt <= Date.now()) {
    throw new RequestError(404, '下载链接已过期，请回小程序重新生成 MP3。');
  }
  const name = encodeURIComponent(file.name.toWellFormed()).replace(/['()]/g, (ch) => `%${ch.charCodeAt(0).toString(16)}`);
  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Content-Disposition': `attachment; filename="audio-trim.mp3"; filename*=UTF-8''${name}`,
    'Content-Length': file.size,
    'Cache-Control': 'private, no-store'
  });
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(file.path), res);
}

async function handle(req, res) {
  const path = (req.url || '').split('?')[0];
  if (req.method === 'GET' && path === '/health') return sendJson(res, 200, { ok: true });
  const result = path.match(/^\/api\/results\/([\da-f-]{36})\/download$/);
  if (result && ['GET', 'HEAD'].includes(req.method)) return download(req, res, results.get(result[1]));
  const jobPath = path.match(/^\/api\/jobs\/([\da-f-]{36})$/);
  if (jobPath && req.method === 'GET') {
    const job = jobs.get(jobPath[1]);
    if (!job || job.expiresAt <= Date.now()) throw new RequestError(404, '云端任务已过期，请重新剪辑。');
    return sendJson(res, 200, job);
  }
  const sourcePath = path.match(/^\/api\/audio\/([\da-f-]{36})\/(trim|jobs)$/);
  if (req.method !== 'POST' || (path !== '/api/audio' && !sourcePath)) {
    throw new RequestError(404, '找不到该地址。');
  }
  if (activeJobs >= maxActiveJobs || sources.size + results.size + activeJobs >= maxStoredFiles) {
    throw new RequestError(503, '剪辑服务暂时繁忙，请稍后重试。');
  }
  activeJobs += 1;
  let background = false;
  try {
    if (!sourcePath) return sendJson(res, 201, await upload(req));
    const source = sources.get(sourcePath[1]);
    const request = await readTrimRequest(req, source);
    if (sourcePath[2] === 'trim') return sendJson(res, 201, await trim(source, request));
    if (jobs.size >= maxStoredFiles) throw new RequestError(503, '剪辑服务暂时繁忙，请稍后重试。');
    const job = { id: randomUUID(), status: 'processing', expiresAt: Date.now() + lifetime };
    jobs.set(job.id, job);
    background = true;
    const running = finishJob(job, source, request);
    runningJobs.add(running);
    running.finally(() => runningJobs.delete(running));
    sendJson(res, 202, job);
  } finally {
    if (!background) activeJobs -= 1;
  }
}

const server = createServer({ requestTimeout: 180000 }, (req, res) => {
  handle(req, res).catch((error) => {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    if (error instanceof RequestError) return sendJson(res, error.status, { error: error.message });
    console.error(error.code || error.name);
    sendJson(res, 500, { error: '剪辑服务出错，请稍后重试。' });
  });
});

const cleanup = setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.status !== 'processing' && job.expiresAt <= now) jobs.delete(id);
  }
  for (const files of [sources, results]) {
    for (const [id, file] of files) {
      if (file.expiresAt > now || file.running) continue;
      files.delete(id);
      rm(file.path, { force: true }).catch((error) => console.error(error.code));
    }
  }
}, 60000);
cleanup.unref();

server.listen(port, host, () => console.log(`Audio trim service at http://${host}:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    clearInterval(cleanup);
    server.close(async () => {
      await Promise.allSettled(runningJobs);
      await rm(root, { force: true, recursive: true });
    });
  });
}
