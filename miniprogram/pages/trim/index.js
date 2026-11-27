const { cloudEnv, maxFileBytes, maxFileSizeMb, maxDurationMinutes } = require('../../config');
const { detectAudioFormat, readAudioDuration, readLocalAudio, closeAudioContext, trimLocalAudio, extractVideoAudio, encodeLocalAudio, discardLocalFile } = require('../../lib/local-audio');
const { UnsupportedMp3Error } = require('../../lib/mp3-frames');
const { requestJob, uploadAudio, downloadAudio } = require('../../lib/cloud-transcode');
const { createPreviewPlayer } = require('../../lib/preview-player');

const cloudJobKey = 'audio-trim-wechat-cloud-job';

function estimatedMinutes(seconds) {
  const minutes = Math.max(0.1, Math.ceil(seconds / 6) / 10);
  return `${minutes} 分钟`;
}

function clock(milliseconds, decimals = 3) {
  const total = Math.max(0, Math.round(milliseconds));
  const seconds = Math.floor(total / 1000);
  const fraction = String(total % 1000).padStart(3, '0').slice(0, decimals);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.${fraction}`;
}

function callWx(method, options) {
  return new Promise((resolve, reject) => wx[method]({ ...options, success: resolve, fail: reject }));
}

function isCancel(error) {
  return /cancel/i.test(error && error.errMsg || '');
}

function localFileExists(path) {
  if (!path) return false;
  try {
    wx.getFileSystemManager().accessSync(path);
    return true;
  } catch {
    return false;
  }
}

Page({
  data: {
    source: null,
    maxFileSizeMb,
    head: '0',
    tail: '0',
    totalLabel: '—',
    keepStart: '0:00.000',
    keepEnd: '—',
    previewMs: 0,
    previewDurationMs: 0,
    previewElapsed: '0:00.0',
    previewDurationLabel: '—',
    previewSourceTime: '—',
    validation: '',
    error: '',
    busy: '',
    videoProgress: 0,
    exportStatus: '',
    exportProgress: null,
    exportHint: '',
    convertToMp3: true,
    transcodeChoice: null,
    cloudAvailable: false,
    cloudPending: false,
    previewState: '',
    previewSeeking: false,
    result: null
  },

  onLoad() {
    if (!cloudEnv || !wx.cloud) return;
    this.setData({ cloudAvailable: true });
    try {
      const saved = wx.getStorageSync(cloudJobKey);
      if (saved?.env !== cloudEnv || !/^[\da-f-]{36}$/.test(saved.id)) return;
      this.cloudJob = saved;
      this.setData({ cloudPending: true });
      this.resumeCloudExport();
    } catch {
      this.setData({ cloudPending: false });
    }
  },

  onUnload() {
    this.unloaded = true;
    this.stopPreview();
    this.clearResultFile();
    discardLocalFile(this.sourceFile?.ownedPath);
    this.sourceFile = null;
  },

  setSource(file, format, duration, fromVideo = false) {
    const previous = this.sourceFile;
    this.sourceFile = file;
    this.setData({ source: { name: file.name, duration, format, fromVideo }, totalLabel: clock(duration * 1000) });
    this.setCuts('0', '0', true);
    discardLocalFile(previous?.ownedPath);
  },

  async chooseAudio() {
    if (this.data.busy) return;
    this.stopPreview();
    this.setData({ error: '', busy: 'choosing' });
    try {
      const selection = await callWx('chooseMessageFile', {
        count: 1,
        type: 'file',
        extension: ['mp3', 'm4a', 'wav', 'MP3', 'M4A', 'WAV']
      });
      const file = selection.tempFiles && selection.tempFiles[0];
      if (!file) return;
      if (!/\.(mp3|m4a|wav)$/i.test(file.name)) throw new Error('请选择 MP3、M4A 或 WAV 文件。');
      if (file.size > maxFileBytes) throw new Error(`请选择不超过 ${maxFileSizeMb} MB 的音频。`);
      this.setData({ busy: 'reading' });
      const format = await detectAudioFormat(file);
      const duration = await readAudioDuration(file.path);
      if (this.unloaded) return;
      this.setSource(file, format, duration);
    } catch (error) {
      if (!this.unloaded && !isCancel(error)) {
        this.setData({ error: error.message || '无法读取音频，请重新选择文件。' });
      }
    } finally {
      if (!this.unloaded) this.setData({ busy: '' });
    }
  },

  async pickVideoFile(fromChat) {
    if (fromChat) {
      const { tempFiles } = await callWx('chooseMessageFile', { count: 1, type: 'video' });
      const file = tempFiles?.[0];
      if (!file?.path) return null;
      const name = (file.name || '').replace(/\.[^.]+$/, '').trim().slice(0, 90) || '聊天视频';
      return { path: file.path, size: file.size, name: `${name}音频` };
    }
    const { tempFilePath, size, duration } = await callWx('chooseVideo', { sourceType: ['album'], compressed: false });
    return tempFilePath ? { path: tempFilePath, size, duration, name: '相册视频音频' } : null;
  },

  async chooseVideo() {
    if (this.data.busy) return;
    this.stopPreview();
    this.setData({ error: '', busy: 'choosing' });
    let extracted;
    let fromChat = false;
    try {
      const { tapIndex } = await callWx('showActionSheet', { itemList: ['微信聊天', '手机相册'] });
      if (this.unloaded || (tapIndex !== 0 && tapIndex !== 1)) return;
      fromChat = tapIndex === 0;
      const video = await this.pickVideoFile(fromChat);
      if (!video || this.unloaded) return;
      if (video.duration > maxDurationMinutes * 60 + 0.05) {
        throw new Error(`请选择 ${maxDurationMinutes} 分钟以内的视频。`);
      }
      if (!Number.isSafeInteger(video.size) || video.size <= 0) throw new Error('无法读取视频文件大小，请重新选择。');
      this.setData({ busy: 'extracting', videoProgress: 0 });
      extracted = await extractVideoAudio(
        video,
        () => this.unloaded,
        (videoProgress) => {
          if (!this.unloaded && videoProgress !== this.data.videoProgress) this.setData({ videoProgress });
        }
      );
      if (!extracted || this.unloaded) return;
      this.setSource(extracted, 'm4a', extracted.duration, true);
      extracted = null;
    } catch (error) {
      if (!this.unloaded && !isCancel(error)) {
        const fallback = fromChat
          ? '无法打开聊天视频，请在原聊天里确认视频可以播放后重试。'
          : '无法打开相册视频，请重新选择。';
        const permissionError = !fromChat && /privacy|auth deny/i.test(error.errMsg || '');
        this.setData({ error: error.message || (permissionError ? '无法访问相册，请检查微信的相册授权后再试。' : fallback) });
      }
    } finally {
      discardLocalFile(extracted?.ownedPath);
      if (!this.unloaded) this.setData({ busy: '', videoProgress: 0 });
    }
  },

  changeCut(event) {
    if (!this.data.source || this.data.busy) return;
    const field = event.currentTarget.dataset.field;
    const value = event.detail.value.replace(/[，,]/g, '.').match(/^\d{0,4}(?:\.\d{0,3})?/)[0];
    this.updateCut(field, value);
    return value;
  },

  normalizeCut(event) {
    const field = event.currentTarget.dataset.field;
    const value = String(Number(this.data[field]) || 0);
    if (this.data[field] !== value) this.updateCut(field, value);
  },

  presetCut(event) {
    if (!this.data.source || this.data.busy) return;
    const field = event.currentTarget.dataset.field;
    this.updateCut(field, Number(this.data[field]) === 30 ? '0' : '30');
  },

  updateCut(field, value) {
    const { head, tail } = this.data;
    this.setCuts(field === 'head' ? value : head, field === 'tail' ? value : tail);
  },

  restartEdit() {
    if (!this.data.source || this.data.busy) return;
    this.setCuts('0', '0', true);
    wx.pageScrollTo({ scrollTop: 0, duration: 180 });
  },

  setCuts(head, tail, resetEdit = false) {
    const { source } = this.data;
    const headMs = Math.round((Number(head) || 0) * 1000);
    const tailMs = Math.round((Number(tail) || 0) * 1000);
    const remaining = source.duration - (headMs + tailMs) / 1000;
    const durationMs = Math.round(remaining * 1000);
    const validation = remaining + 1e-9 < 0.25 ? '剪得太多了，请减少开头或结尾的秒数。' : '';
    const changed = resetEdit || headMs !== Math.round((Number(this.data.head) || 0) * 1000) ||
      tailMs !== Math.round((Number(this.data.tail) || 0) * 1000);
    if (changed) {
      this.stopPreview();
      this.clearResultFile();
      this.setData({ result: null, error: '' });
    }
    this.setData({
      head, tail, validation,
      keepStart: clock(headMs),
      keepEnd: validation ? '—' : clock(headMs + durationMs),
      previewDurationMs: validation ? 0 : durationMs,
      previewDurationLabel: validation ? '—' : clock(durationMs, 1)
    });
    this.setPlayhead(changed ? 0 : this.data.previewMs);
  },

  setPlayhead(value, updateSlider = true) {
    if (!Number.isFinite(value)) return;
    const ms = Math.min(this.data.previewDurationMs, Math.max(0, Math.round(value)));
    const headMs = Math.round((Number(this.data.head) || 0) * 1000);
    const elapsed = clock(ms, 1);
    const sourceTime = this.data.previewDurationMs ? clock(headMs + ms, 1) : '—';
    if (elapsed === this.data.previewElapsed && sourceTime === this.data.previewSourceTime &&
        (!updateSlider || ms === this.data.previewMs)) return;
    this.setData(updateSlider
      ? { previewElapsed: elapsed, previewSourceTime: sourceTime, previewMs: ms }
      : { previewElapsed: elapsed, previewSourceTime: sourceTime });
  },

  cutStart() {
    return Number(this.data.head) || 0;
  },

  scrubPreview(event) {
    this.scrubbing = true;
    this.setPlayhead(event.detail.value, false);
  },

  cancelScrub() {
    this.scrubbing = false;
    this.setPlayhead(this.data.previewMs);
  },

  seekPreview(event) {
    this.scrubbing = false;
    this.setPlayhead(event.detail.value);
    if (!this.previewPlayer || this.data.previewState !== 'playing') return;
    if (this.data.previewMs >= this.data.previewDurationMs) this.stopPreview();
    else this.previewPlayer.seek(this.cutStart() + this.data.previewMs / 1000);
  },

  clearResultFile() {
    discardLocalFile(this.resultFile?.ownedPath);
    this.resultFile = null;
  },

  changeConversion(event) {
    if (this.data.busy) return;
    const convertToMp3 = event.detail.value.includes('mp3');
    if (this.data.convertToMp3 === convertToMp3) return;
    this.clearResultFile();
    this.setData({ convertToMp3, result: null, error: '' });
  },

  exportAudio() {
    if (!this.data.source || this.data.validation || this.data.busy || this.data.transcodeChoice) return;
    this.stopPreview();
    if (this.data.source.format === 'mp3' || !this.data.convertToMp3) {
      return this.runExport('original');
    }
    const duration = this.data.previewDurationMs / 1000;
    const inputBytes = this.sourceFile.size;
    // 本地参考长音频的实测级别；云端估算含 8 Mbps 上传和 16 Mbps 下载。
    const localSeconds = 5 + inputBytes / (20 * 1024 * 1024) + duration * 0.75;
    const cloudSeconds = 18 + inputBytes / 1e6 + duration * 0.02 + (duration * 16000) / 2e6;
    this.setData({
      error: '',
      transcodeChoice: { local: estimatedMinutes(localSeconds), cloud: estimatedMinutes(cloudSeconds) }
    });
  },

  closeTranscodeChoice() {
    this.setData({ transcodeChoice: null });
  },

  keepTranscodeChoiceOpen() {},

  chooseTranscode(event) {
    const mode = event.currentTarget.dataset.mode;
    if (!this.data.transcodeChoice || this.data.busy || (mode !== 'local' && mode !== 'cloud')) return;
    if (mode === 'cloud' && (!this.data.cloudAvailable || this.cloudJob)) return;
    this.closeTranscodeChoice();
    return this.runExport(mode);
  },

  rememberCloudJob(job) {
    this.cloudJob = job ? { id: job.id, fileID: job.fileID, env: cloudEnv } : null;
    try {
      if (this.cloudJob) wx.setStorageSync(cloudJobKey, this.cloudJob);
      else wx.removeStorageSync(cloudJobKey);
    } catch {
      // 存储空间不可用时，本次仍能查询结果。
    }
    if (!this.unloaded) this.setData({ cloudPending: !!this.cloudJob });
  },

  updateExportStatus(exportStatus, exportProgress = null, exportHint = '') {
    if (this.unloaded) return;
    if (this.data.exportStatus !== exportStatus ||
        this.data.exportProgress !== exportProgress || this.data.exportHint !== exportHint) {
      this.setData({ exportStatus, exportProgress, exportHint });
    }
  },

  async getLocalMp3(head, tail) {
    this.updateExportStatus('正在解码音频');
    const local = await readLocalAudio(this.sourceFile);
    try {
      if (this.unloaded) return null;
      return await encodeLocalAudio(local, head, local.duration - tail, () => this.unloaded,
        (percent) => this.updateExportStatus('本地转码中', percent));
    } finally {
      closeAudioContext(local.context);
    }
  },

  async getResult(mode) {
    const head = this.cutStart();
    const tail = Number(this.data.tail) || 0;
    if (mode === 'local') return this.getLocalMp3(head, tail);
    if (mode === 'cloud') return this.submitCloudJob(head, tail);
    const { format } = this.data.source;
    try {
      return await trimLocalAudio(this.sourceFile, format, head, tail, () => this.unloaded,
        (percent) => this.updateExportStatus('正在剪辑', percent));
    } catch (error) {
      if (!(error instanceof UnsupportedMp3Error) || this.unloaded) throw error;
      const { confirm } = await callWx('showModal', {
        title: '这份 MP3 需要重新编码',
        content: `可以继续在本地剪辑，预计 ${estimatedMinutes(5 + this.data.previewDurationMs * 0.00075)}。`,
        confirmText: '继续剪辑'
      });
      if (confirm && !this.unloaded) return this.getLocalMp3(head, tail);
      return null;
    }
  },

  async submitCloudJob(head, tail) {
    const { path, size, name } = this.sourceFile;
    const { id, uploadPath } = await requestJob('prepare', {
      name, size, format: this.data.source.format, head, tail
    });
    let fileID;
    try {
      if (this.unloaded) return null;
      this.updateExportStatus('正在上传原音频');
      fileID = await uploadAudio(uploadPath, path, (progress) => {
        this.updateExportStatus('正在上传原音频', progress);
      });
    } finally {
      if (!fileID) await requestJob('cancel', { id }).catch(() => {});
    }
    this.rememberCloudJob({ id, fileID });
    return this.waitForCloudJob();
  },

  async waitForCloudJob() {
    const job = this.cloudJob;
    if (!job) return null;
    try {
      if (job.fileID) {
        this.updateExportStatus('正在提交云端任务');
        await requestJob('enqueue', { id: job.id, fileID: job.fileID });
        this.rememberCloudJob({ id: job.id });
      }
      this.updateExportStatus('正在云端转码', null, '可以稍后回来查看');
      while (!this.unloaded) {
        const status = await requestJob('status', { id: job.id });
        if (status.status === 'failed') {
          this.rememberCloudJob(null);
          throw new Error(status.error || '云端转码失败，请重试。');
        }
        if (status.status === 'completed') {
          if (this.unloaded) return null;
          this.updateExportStatus('正在下载 MP3');
          const file = await downloadAudio(status.file);
          if (!this.unloaded) this.rememberCloudJob(null);
          return file;
        }
        if (!['queued', 'processing'].includes(status.status)) throw new Error('云端任务状态异常，请稍后再试。');
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    } catch (error) {
      if (error.expired) this.rememberCloudJob(null);
      throw error;
    }
    return null;
  },

  resumeCloudExport() {
    if (this.cloudJob && !this.data.busy) return this.runExport('resume');
  },

  async runExport(mode) {
    if (this.data.busy) return;
    this.stopPreview();
    this.setData({ error: '', busy: 'exporting', exportStatus: '正在准备导出', exportProgress: null, exportHint: '' });
    try {
      const file = await (mode === 'resume' ? this.waitForCloudJob() : this.getResult(mode));
      if (this.unloaded || !file) {
        discardLocalFile(file?.ownedPath);
        return;
      }
      this.clearResultFile();
      this.resultFile = file;
      this.setData({ result: { name: file.name, duration: clock(file.duration * 1000) } });
    } catch (error) {
      if (!this.unloaded) {
        this.setData({ error: error.message || '处理音频失败，请重新选择文件后重试。' });
      }
    } finally {
      if (!this.unloaded) this.setData({ busy: '', exportStatus: '', exportProgress: null, exportHint: '' });
    }
  },

  async preview() {
    if (!this.data.source || this.data.validation || this.data.busy) return;
    if (this.data.previewState) {
      this.stopPreview();
      return;
    }
    this.setData({ error: '', busy: 'previewing' });
    try {
      if (typeof wx.setInnerAudioOption === 'function') {
        await callWx('setInnerAudioOption', { obeyMuteSwitch: false }).catch(() => {});
      }
      if (!this.unloaded) this.playPreview();
    } catch {
      if (!this.unloaded) {
        this.stopPreview();
        this.setData({ error: '试听未能开始，请再点一次「试听」。' });
      }
    } finally {
      if (!this.unloaded) this.setData({ busy: '' });
    }
  },

  playPreview() {
    if (this.data.previewMs >= this.data.previewDurationMs) this.setPlayhead(0);
    const first = this.cutStart();
    const last = first + this.data.previewDurationMs / 1000;
    this.setData({ previewState: 'loading' });
    this.previewPlayer = createPreviewPlayer(wx.createInnerAudioContext(), {
      first,
      last,
      position: first + this.data.previewMs / 1000,
      onPlaying: () => this.setData({ previewState: 'playing' }),
      onSeeking: (previewSeeking) => this.setData({ previewSeeking }),
      onPosition: (position) => {
        if (this.scrubbing) return;
        // 保留拖动落点的小数精度，连续播放时只向前更新到十分之一秒。
        const ms = Math.floor(Math.max(0, position - first) * 10) * 100;
        if (ms > this.data.previewMs) this.setPlayhead(ms);
      },
      onEnd: () => {
        if (!this.scrubbing) this.setPlayhead(this.data.previewDurationMs);
        this.stopPreview();
      },
      onPause: () => this.stopPreview(),
      onError: () => {
        const wasSeeking = this.data.previewSeeking && this.data.previewState === 'playing';
        this.stopPreview();
        this.setData({ error: wasSeeking ? '试听未能跳转，请点「试听」重试。' : '试听未能开始，请再点一次「试听」。' });
      }
    });
    this.previewPlayer.open(this.sourceFile.path);
  },

  stopPreview() {
    this.scrubbing = false;
    if (this.previewPlayer) {
      this.previewPlayer.close();
      this.previewPlayer = null;
    }
    if (!this.unloaded && (this.data.previewState || this.data.previewSeeking)) {
      this.setData({ previewState: '', previewSeeking: false });
    }
  },

  shareResult() {
    if (!this.data.result || !this.resultFile) return;
    const { localPath, name } = this.resultFile;
    if (!localFileExists(localPath)) {
      this.setData({ error: '本地文件已清理，请重新剪辑并导出。', result: null });
      return;
    }
    if (typeof wx.shareFileMessage !== 'function') {
      this.setData({ error: '请更新微信后重新转发文件。' });
      return;
    }
    this.stopPreview();
    wx.shareFileMessage({ filePath: localPath, fileName: name, fail: (error) => {
      if (!isCancel(error)) {
        this.setData({ error: '发到微信失败，请再试一次。' });
      }
    } });
  }
});
