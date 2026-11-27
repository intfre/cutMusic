const blockSize = 512 * 1024;

function unsupported() {
  return new Error('这份 M4A 无法在本地保留格式剪辑。可以勾选「转换为 MP3 格式」后再试。');
}

function findBox(bytes, start, end, type) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = start; offset + 8 <= end;) {
    const size = view.getUint32(offset);
    if (size < 8 || offset + size > end) return null;
    const name = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (name === type) return { offset, end: offset + size };
    offset += size;
  }
  return null;
}

async function readDecoderConfig(entry, read, size) {
  let esd = (entry?.esds || entry?.wave?.esds)?.esd;
  if (!esd && entry?.type === 'mp4a' && entry.size >= 36 && entry.size <= 65536 &&
      entry.start >= 0 && entry.start + entry.size <= size) {
    // QuickTime 的 version 1/2 描述会添加长度字段，旧版 MP4Box 不会读取内嵌的 wave.esds。
    const bytes = await read(entry.start, entry.size);
    const version = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(16);
    const childrenStart = [36, 52, 72][version] ?? bytes.length;
    const wave = findBox(bytes, childrenStart, bytes.length, 'wave');
    const box = findBox(bytes, childrenStart, bytes.length, 'esds') ||
      (wave && findBox(bytes, wave.offset + 8, wave.end, 'esds'));
    if (box) {
      const buffer = bytes.slice(box.offset, box.end).buffer;
      buffer.fileStart = 0;
      const container = require('../vendor/mp4box').createFile(false);
      container.appendBuffer(buffer);
      esd = container.boxes[0]?.esd;
    }
  }
  const decoder = esd?.descs.find((entry) => entry.tag === 4);
  return decoder?.oti === 0x40 ? decoder.descs.find((entry) => entry.tag === 5)?.data : undefined;
}

async function readAudioTrack({ size, read, isAborted, fail, noAudio }) {
  const { createFile } = require('../vendor/mp4box');
  const movie = createFile(false);
  let info;
  movie.onReady = (parsed) => { info = parsed; };
  movie.onError = () => { throw fail(); };
  for (let offset = 0; offset < size && !info;) {
    if (isAborted()) return null;
    const bytes = await read(offset, Math.min(blockSize, size - offset));
    const buffer = bytes.buffer;
    buffer.fileStart = offset;
    const next = movie.appendBuffer(buffer);
    offset = Math.max(offset + bytes.byteLength, next || 0);
  }
  if (!info) throw fail();
  const track = info.audioTracks[0];
  if (!track) throw noAudio();
  if (info.isFragmented || (track.codec !== 'mp4a' && !track.codec?.startsWith('mp4a.40.')) || !track.timescale) throw fail();
  const samples = movie.getTrackSamplesInfo(track.id);
  if (!samples?.length) throw noAudio();
  return { track, samples };
}

async function trimM4a({ size, read, append, head, tail, isAborted, onProgress, canWriteAt, fromVideo, validateDuration }) {
  const fail = fromVideo
    ? () => new Error('无法提取这段视频的音频。请选择带 AAC 声音的 MP4 或 MOV 视频。')
    : unsupported;
  const noAudio = fromVideo
    ? () => new Error('这段视频没有音轨。录屏时请开启系统声音，先录一小段回放确认。')
    : unsupported;
  if (!canWriteAt) throw fail();
  const { Muxer, StreamTarget } = require('../vendor/mp4-muxer');
  const input = await readAudioTrack({ size, read, isAborted, fail, noAudio });
  if (!input) return null;
  const { track, samples } = input;
  const { timescale, audio, edits } = track;
  // 相机和录屏文件可能用一条空编辑记录表示音轨在画面之后才开始。
  const audioEdits = fromVideo && edits?.[0]?.media_time === -1 ? edits.slice(1) : edits;
  if (audioEdits?.length > 1) throw fail();
  const edit = audioEdits?.[0];
  if (edit && (edit.media_time < 0 || edit.media_rate_integer !== 1 || edit.media_rate_fraction)) throw fail();
  const sourceStart = edit?.media_time || 0;
  const sourceEnd = edit
    ? Math.min(track.duration, sourceStart + edit.segment_duration * timescale / track.movie_timescale)
    : track.duration;
  const start = sourceStart + head * timescale;
  const end = sourceEnd - tail * timescale;
  validateDuration?.((sourceEnd - sourceStart) / timescale);
  const begin = samples.findIndex((sample) => sample.dts >= start - 0.5);
  if (begin < 0 || end <= start) throw new Error('剪掉的时间太长，请保留一段音频。');
  const first = samples[begin];
  const description = await readDecoderConfig(first.description, read, size);
  if (!description?.byteLength || !audio?.sample_rate || !audio.channel_count) throw fail();
  const writes = [];
  const muxer = new Muxer({
    target: new StreamTarget({ onData: (bytes, position) => writes.push({ bytes, position }), chunked: true, chunkSize: blockSize }),
    audio: { codec: 'aac', numberOfChannels: audio.channel_count, sampleRate: audio.sample_rate },
    fastStart: false
  });
  const flushWrites = async () => {
    for (const { bytes, position } of writes) await append(bytes, position);
    writes.length = 0;
  };
  let windowStart = 0;
  let window = new Uint8Array(0);
  let nextDts = first.dts;
  for (let i = begin; i < samples.length; i += 1) {
    const sample = samples[i];
    const sampleEnd = sample.dts + sample.duration;
    if (sampleEnd > end + 0.5) break;
    if (isAborted()) return null;
    if (sample.dts !== nextDts || sample.cts !== sample.dts || sample.description_index !== first.description_index ||
        !sample.size || !sample.duration || sample.offset < 0 || sample.offset + sample.size > size) throw fail();
    if (sample.offset < windowStart || sample.offset + sample.size > windowStart + window.length) {
      windowStart = sample.offset;
      window = await read(sample.offset, Math.min(Math.max(blockSize, sample.size), size - sample.offset));
      onProgress(Math.floor(100 * (nextDts - first.dts) / (end - first.dts)));
    }
    const offset = sample.offset - windowStart;
    const timestamp = Math.round((sample.dts - first.dts) * 1e6 / timescale);
    const nextTimestamp = Math.round((sampleEnd - first.dts) * 1e6 / timescale);
    muxer.addAudioChunkRaw(window.subarray(offset, offset + sample.size), 'key', timestamp, nextTimestamp - timestamp,
      i === begin ? { decoderConfig: { description } } : undefined);
    nextDts = sampleEnd;
    if (writes.length) await flushWrites();
  }
  if (nextDts === first.dts) throw new Error('剪掉的时间太长，请保留一段音频。');
  muxer.finalize();
  await flushWrites();
  onProgress(100);
  return { duration: (nextDts - first.dts) / timescale };
}

module.exports = { trimM4a };
