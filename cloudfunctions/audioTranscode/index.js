const { randomBytes, randomUUID } = require('node:crypto');
const cloud = require('wx-server-sdk');
const { AudioError, convert, maxBytes } = require('./convert');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const jobs = db.collection('audio_transcode_jobs');
const activePhases = ['uploading', 'queued', 'processing'];
const jobLifetime = 60 * 60 * 1000;
const idPattern = /^[0-9a-f-]{36}$/;

function describe(job) {
  return { id: job._id, status: job.phase, expiresAt: job.expiresAt, file: job.file, error: job.error };
}

async function schedule(env, job, action, delayTime) {
  const response = await cloud.openapi.cloudbase.addDelayedFunctionTask({
    env,
    functionName: 'audioTranscode',
    data: JSON.stringify({ action, id: job._id, token: job.token }),
    delayTime
  });
  if (response.errCode !== 0) throw new Error('无法安排云端后台任务。');
}

async function prepare(event, user) {
  const { size, format, head, tail } = event;
  const isCut = (seconds) => typeof seconds === 'number' && seconds >= 0 && seconds <= 3600 &&
    Math.round(seconds * 1000) / 1000 === seconds;
  if (!['wav', 'm4a'].includes(format) || !Number.isInteger(size) || size <= 0 || size > maxBytes ||
      !isCut(head) || !isCut(tail) || head + tail + 0.25 > 3600.05) {
    throw new AudioError('请选择 100 MB、60 分钟以内的 WAV 或 M4A，并检查剪辑时间。');
  }
  const { total } = await jobs.where({
    owner: user.OPENID,
    phase: db.command.in(activePhases),
    expiresAt: db.command.gt(Date.now())
  }).count();
  if (total >= 3) throw new AudioError('已有云端任务在处理，请稍等片刻再试。');
  const id = randomUUID();
  const base = `audio-transcode/${user.OPENID}/${id}`;
  const name = String(event.name || '').replace(/\.[^.]+$/, '').replace(/[\x00-\x1f\x7f/\\]/g, '_').trim().slice(0, 100) || '音频';
  const job = {
    _id: id, owner: user.OPENID, token: randomBytes(24).toString('hex'),
    phase: 'uploading', expiresAt: Date.now() + jobLifetime,
    head, tail, size, name: `${name}（剪辑版）.mp3`,
    inputPath: `${base}/source.${format}`,
    outputPath: `${base}/result.mp3`
  };
  await jobs.add({ data: job });
  await schedule(user.ENV, job, 'cleanup', 2 * 60 * 60).catch((error) => {
    console.error('scheduleCleanup', error.errCode || error.code || error.name);
  });
  return { ...describe(job), uploadPath: job.inputPath };
}

async function findJob(id) {
  if (typeof id !== 'string' || !idPattern.test(id)) return null;
  const result = await jobs.where({ _id: id }).limit(1).get();
  return result.data[0] || null;
}

async function enqueue(job, fileID, env) {
  if (job.phase !== 'uploading') return describe(job);
  const prefix = `cloud://${env}.`;
  const parts = typeof fileID === 'string' && fileID.startsWith(prefix) ? fileID.slice(prefix.length) : '';
  const slash = parts.indexOf('/');
  if (slash <= 0 || parts.slice(slash + 1) !== job.inputPath) {
    throw new AudioError('音频上传记录无效，请重新选择文件。');
  }
  const claim = await jobs.where({ _id: job._id, phase: 'uploading' }).update({
    data: { phase: 'queued', sourceID: fileID, queuedAt: Date.now() }
  });
  if (!claim.stats.updated) return describe(await findJob(job._id));
  try {
    await schedule(env, job, 'run', 6);
  } catch (error) {
    await jobs.where({ _id: job._id, phase: 'queued' }).update({ data: { phase: 'uploading' } });
    console.error('schedule', error.errCode || error.code || error.name);
    throw new AudioError('暂时无法提交云端任务，请稍后再试。');
  }
  return describe({ ...job, phase: 'queued' });
}

async function deleteFiles(ids) {
  const fileList = ids.filter(Boolean);
  if (fileList.length) {
    await cloud.deleteFile({ fileList }).catch((error) => console.error('deleteFiles', error.errCode || error.code || error.name));
  }
}

async function run(job) {
  const claim = await jobs.where({ _id: job._id, phase: 'queued' }).update({
    data: { phase: 'processing', processingAt: Date.now() }
  });
  if (!claim.stats.updated) return;
  let file;
  try {
    file = await convert(cloud, job);
    await jobs.doc(job._id).update({
      data: { phase: 'completed', file, expiresAt: Date.now() + jobLifetime }
    });
  } catch (error) {
    console.error('convert', error.errCode || error.code || error.name);
    if (file) await deleteFiles([file.fileID]);
    const message = error instanceof AudioError ? error.message : '云端转码失败，请重试。';
    await jobs.doc(job._id).update({ data: { phase: 'failed', error: message } });
  } finally {
    await deleteFiles([job.sourceID]);
  }
}

exports.main = async (event) => {
  const user = cloud.getWXContext();
  const { action } = event;
  try {
    if (action === 'run' || action === 'cleanup') {
      const job = await findJob(event.id);
      if (!job || !job.token || job.token !== event.token) return { ok: false };
      if (action === 'run' && job.phase === 'queued' && job.expiresAt > Date.now()) await run(job);
      if (action === 'cleanup' && job.expiresAt <= Date.now()) {
        await deleteFiles([job.sourceID, job.file?.fileID]);
        await jobs.doc(job._id).remove();
      }
      return { ok: true };
    }
    if (user.APPID !== 'wx84195e811555f801' || !user.OPENID || !user.ENV) {
      return { ok: false, error: '请在微信小程序内使用云端转码。' };
    }
    if (action === 'prepare') return { ok: true, ...await prepare(event, user) };
    const job = await findJob(event.id);
    if (!job || job.owner !== user.OPENID || job.expiresAt <= Date.now()) {
      return { ok: false, expired: true, error: '云端任务已过期，请重新剪辑。' };
    }
    if (action === 'enqueue') return { ok: true, ...await enqueue(job, event.fileID, user.ENV) };
    if (action === 'status') {
      const queuedTooLong = job.phase === 'queued' && Date.now() - job.queuedAt > 75 * 1000;
      const processedTooLong = job.phase === 'processing' && Date.now() - job.processingAt > 75 * 1000;
      if (queuedTooLong || processedTooLong) {
        const error = '云端转码超时，请重新剪辑。';
        const timedOut = await jobs.where({ _id: job._id, phase: job.phase }).update({ data: { phase: 'failed', error } });
        if (timedOut.stats.updated) {
          await deleteFiles([job.sourceID]);
          return { ok: true, status: 'failed', error };
        }
        return { ok: true, ...describe(await findJob(job._id)) };
      }
      return { ok: true, ...describe(job) };
    }
    if (action === 'cancel' && job.phase === 'uploading') {
      await deleteFiles([job.sourceID]);
      await jobs.doc(job._id).remove();
      return { ok: true };
    }
    return { ok: false, error: '云端请求无效。' };
  } catch (error) {
    console.error('audioTranscode', action, error.errCode || error.code || error.name);
    return { ok: false, error: error instanceof AudioError ? error.message : '云端服务暂不可用，请稍后再试。' };
  }
};
