const blockSize = 512 * 1024;

function unsupported() {
  return new Error('这份 M4A 无法在本地保留格式剪辑。可以勾选「转换为 MP3 格式」后再试。');
}

async function readAudioTrack({ size, read, isAborted }) {
  const { createFile } = require('../vendor/mp4box');
  const movie = createFile(false);
  let info;
  movie.onReady = (parsed) => { info = parsed; };
  movie.onError = () => { throw unsupported(); };
  for (let offset = 0; offset < size && !info;) {
    if (isAborted()) return null;
    const bytes = await read(offset, Math.min(blockSize, size - offset));
    const buffer = bytes.buffer;
    buffer.fileStart = offset;
    const next = movie.appendBuffer(buffer);
    offset = Math.max(offset + bytes.byteLength, next || 0);
  }
  const track = info?.audioTracks[0];
  if (!track || info.isFragmented || !track.codec.startsWith('mp4a.40.') || !track.timescale) throw unsupported();
  const samples = movie.getTrackSamplesInfo(track.id);
  if (!samples?.length) throw unsupported();
  return { track, samples };
}

async function trimM4a({ size, read, append, head, tail, isAborted, onProgress, canWriteAt }) {
  if (!canWriteAt) throw unsupported();
  const { Muxer, StreamTarget } = require('../vendor/mp4-muxer');
  const input = await readAudioTrack({ size, read, isAborted });
  if (!input) return null;
  const { track, samples } = input;
  const { timescale, audio, edits } = track;
  if (edits?.length > 1) throw unsupported();
  const edit = edits?.[0];
  if (edit && (edit.media_time < 0 || edit.media_rate_integer !== 1 || edit.media_rate_fraction)) throw unsupported();
  const sourceStart = edit?.media_time || 0;
  const sourceEnd = edit
    ? Math.min(track.duration, sourceStart + edit.segment_duration * timescale / track.movie_timescale)
    : track.duration;
  const start = sourceStart + head * timescale;
  const end = sourceEnd - tail * timescale;
  const begin = samples.findIndex((sample) => sample.dts >= start - 0.5);
  if (begin < 0 || end <= start) throw new Error('剪掉的时间太长，请保留一段音频。');
  const first = samples[begin];
  const esd = first.description?.esds?.esd;
  const description = esd?.descs.find((entry) => entry.tag === 4)?.descs.find((entry) => entry.tag === 5)?.data;
  if (!description?.byteLength || !audio?.sample_rate || !audio.channel_count) throw unsupported();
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
        !sample.size || !sample.duration || sample.offset < 0 || sample.offset + sample.size > size) throw unsupported();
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
