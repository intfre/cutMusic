const { cloudEnv } = require('../config');

async function requestJob(action, values = {}) {
  let response;
  try {
    response = await wx.cloud.callFunction({
      name: 'audioTranscode',
      config: { env: cloudEnv },
      data: { action, ...values }
    });
  } catch {
    throw new Error('云端服务暂不可用，请检查网络后再试。');
  }
  if (!response.result?.ok) {
    const error = new Error(response.result?.error || '云端服务暂不可用，请稍后再试。');
    error.expired = !!response.result?.expired;
    throw error;
  }
  return response.result;
}

async function uploadAudio(cloudPath, filePath, onProgress) {
  try {
    const upload = await new Promise((resolve, reject) => {
      const task = wx.cloud.uploadFile({ cloudPath, filePath, success: resolve, fail: reject });
      task?.onProgressUpdate?.(({ progress }) => onProgress(progress));
    });
    if (!upload.fileID) throw new Error('missing cloud file');
    return upload.fileID;
  } catch {
    throw new Error('上传原音频失败，请检查网络后再试。');
  }
}

async function downloadAudio(file) {
  try {
    const download = await wx.cloud.downloadFile({ fileID: file.fileID });
    if (!download.tempFilePath) throw new Error('missing local file');
    return { name: file.name, duration: file.duration, localPath: download.tempFilePath };
  } catch {
    throw new Error('下载剪辑文件失败，请稍后再试。');
  }
}

module.exports = { requestJob, uploadAudio, downloadAudio };
