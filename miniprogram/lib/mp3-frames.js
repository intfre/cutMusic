const blockSize = 512 * 1024;
const baseRates = [44100, 48000, 32000];
const mpeg1Rates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const lowerRates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

class UnsupportedMp3Error extends Error {
  constructor() {
    super('这份 MP3 无法按音频帧直接剪辑。');
  }
}

function matchesText(bytes, at, text) {
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[at + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function parseFrame(bytes, at) {
  const second = bytes[at + 1];
  const third = bytes[at + 2];
  const fourth = bytes[at + 3];
  if (at + 4 > bytes.length || bytes[at] !== 0xff || (second & 0xe6) !== 0xe2) return null;
  const version = (second >> 3) & 3;
  const rateIndex = (third >> 2) & 3;
  const bitrateIndex = third >> 4;
  if (version === 1 || rateIndex === 3 || bitrateIndex === 0 || bitrateIndex === 15) return null;

  const mpeg1 = version === 3;
  const mono = (fourth >> 6) === 3;
  const sampleRate = baseRates[rateIndex] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  const bitrate = (mpeg1 ? mpeg1Rates : lowerRates)[bitrateIndex];
  const size = Math.floor((mpeg1 ? 144000 : 72000) * bitrate / sampleRate) + ((third >> 1) & 1);
  const sideInfo = mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17);
  const payload = 4 + (second & 1 ? 0 : 2) + sideInfo;
  if (size <= payload) return null;
  return { size, payload, sampleRate, mono, mpeg1, samples: mpeg1 ? 1152 : 576 };
}

function compatible(a, b) {
  return b && a.sampleRate === b.sampleRate && a.mono === b.mono && a.mpeg1 === b.mpeg1;
}

async function firstFrameAt(read, size) {
  let at = 0;
  while (at + 10 <= size) {
    const header = await read(at, 10);
    if (!matchesText(header, 0, 'ID3')) break;
    if (header.subarray(6, 10).some((byte) => byte > 127)) throw new UnsupportedMp3Error();
    const tagSize = (header[6] << 21) | (header[7] << 14) | (header[8] << 7) | header[9];
    at += 10 + tagSize + (header[3] === 4 && (header[5] & 0x10) ? 10 : 0);
  }
  if (at + 4 > size) throw new UnsupportedMp3Error();
  const region = await read(at, Math.min(size - at, 65536));
  for (let i = 0; i + 4 <= region.length; i += 1) {
    const frame = parseFrame(region, i);
    if (frame && compatible(frame, parseFrame(region, i + frame.size))) {
      return { offset: at + i, frame };
    }
  }
  throw new UnsupportedMp3Error();
}

function readGapless(first, frame) {
  const offset = frame.payload;
  const view = new DataView(first.buffer, first.byteOffset, first.byteLength);
  if (matchesText(first, offset, 'Info') || matchesText(first, offset, 'Xing')) {
    if (offset + 8 > first.length) throw new UnsupportedMp3Error();
    const flags = view.getUint32(offset + 4);
    const extension = offset + 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) +
      (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
    if (extension + 24 <= first.length && ['LAME', 'Lavf', 'Lavc'].some((tag) => matchesText(first, extension, tag))) {
      const delay = (first[extension + 21] << 4) | (first[extension + 22] >> 4);
      const padding = ((first[extension + 22] & 15) << 8) | first[extension + 23];
      return { skipFrame: true, delay, padding };
    }
    return { skipFrame: true, delay: 0, padding: 0 };
  }
  return { skipFrame: matchesText(first, 36, 'VBRI'), delay: 0, padding: 0 };
}

async function indexFrames(read, size, isAborted, onProgress) {
  const initial = await firstFrameAt(read, size);
  const tag = readGapless(await read(initial.offset, initial.frame.size), initial.frame);
  const offsets = [];
  const payloads = [];
  let at = initial.offset + (tag.skipFrame ? initial.frame.size : 0);
  let blockStart = at;
  let bytes = new Uint8Array(0);
  while (at + 4 <= size) {
    if (isAborted()) return null;
    if (at + Math.min(8, size - at) > blockStart + bytes.length) {
      blockStart = at;
      bytes = await read(at, Math.min(blockSize, size - at));
      onProgress(Math.floor(at / size * 44));
    }
    const position = at - blockStart;
    // ID3v1 和尾部 APE 标签不属于音频帧。
    if ((size - at === 128 && matchesText(bytes, position, 'TAG')) || matchesText(bytes, position, 'APETAGEX')) break;
    const frame = parseFrame(bytes, position);
    if (!compatible(initial.frame, frame) || at + frame.size > size) throw new UnsupportedMp3Error();
    offsets.push(at);
    payloads.push(at + frame.payload);
    at += frame.size;
  }
  offsets.push(at);
  if (!payloads.length) throw new UnsupportedMp3Error();
  return { offsets, payloads, frame: initial.frame, delay: tag.delay, padding: tag.padding };
}

function emptyFrame(template, minimumBytes) {
  const head = Uint8Array.from(template);
  // 新的控制帧不使用 CRC，保留原声道模式和采样率。
  head[1] |= 1;
  for (let i = 1; i < 15; i += 1) {
    head[2] = (head[2] & 0x0d) | (i << 4);
    const frame = parseFrame(head, 0);
    if (frame && frame.size >= frame.payload + minimumBytes) {
      const bytes = new Uint8Array(frame.size);
      bytes.set(head);
      return { bytes, payload: frame.payload };
    }
  }
  throw new UnsupportedMp3Error();
}

async function reservePreviousData(read, index, before, template) {
  if (!before) return new Uint8Array(0);
  const capacity = index.frame.mpeg1 ? 511 : 255;
  const primer = emptyFrame(template, capacity).bytes;
  let remaining = capacity;
  for (let i = before - 1; i >= 0 && remaining > 0; i -= 1) {
    const end = index.offsets[i + 1];
    const available = Math.min(remaining, end - index.payloads[i]);
    const data = await read(end - available, available);
    primer.set(data, primer.length - capacity + remaining - available);
    remaining -= available;
  }
  return primer;
}

function writeText(bytes, at, text) {
  for (let i = 0; i < text.length; i += 1) bytes[at + i] = text.charCodeAt(i);
}

function tagCrc(bytes, end) {
  let crc = 0;
  for (let i = 0; i < end; i += 1) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
}

function makeSeekTag(template, offsets, begin, end, primerLength, delay, padding) {
  if (delay > 4095 || padding > 4095) throw new UnsupportedMp3Error();
  const { bytes, payload } = emptyFrame(template, 156);
  const view = new DataView(bytes.buffer);
  const havePrimer = primerLength ? 1 : 0;
  const frames = end - begin + havePrimer;
  const prefixSize = bytes.length + primerLength;
  const fileSize = prefixSize + offsets[end] - offsets[begin];
  writeText(bytes, payload, 'Xing');
  view.setUint32(payload + 4, 15); // 帧数、字节数、定位表和码率质量字段。
  view.setUint32(payload + 8, frames);
  view.setUint32(payload + 12, fileSize);
  for (let i = 0; i < 100; i += 1) {
    const frame = Math.floor(i * frames / 100) - havePrimer;
    const position = frame < 0 ? bytes.length : prefixSize + offsets[begin + frame] - offsets[begin];
    bytes[payload + 16 + i] = Math.min(255, Math.floor(position * 256 / fileSize));
  }
  writeText(bytes, payload + 120, 'LAME');
  bytes[payload + 141] = delay >> 4;
  bytes[payload + 142] = ((delay & 15) << 4) | (padding >> 8);
  bytes[payload + 143] = padding & 255;
  view.setUint32(payload + 148, fileSize);
  view.setUint16(payload + 154, tagCrc(bytes, payload + 154));
  return bytes;
}

async function trimMp3Frames({ size, read, append, head, tail, isAborted = () => false, onProgress = () => {} }) {
  onProgress(0);
  const index = await indexFrames(read, size, isAborted, onProgress);
  if (!index || isAborted()) return null;
  const { offsets, frame, delay, padding } = index;
  const frames = offsets.length - 1;
  const total = frames * frame.samples;
  const endOfAudio = total - padding;
  const snap = (sample) => Math.round(sample / frame.samples) * frame.samples;
  const first = head ? Math.max(delay, snap(delay + head * frame.sampleRate)) : delay;
  const last = tail ? Math.min(endOfAudio, snap(endOfAudio - tail * frame.sampleRate)) : endOfAudio;
  if (last <= first) throw new Error('剪掉的时间太长，请保留一段音频。');

  // 保留首尾各一帧预滚。首帧前附带原比特储存，Xing 标签会跳过预滚样本。
  const begin = Math.max(0, Math.floor(first / frame.samples) - 1);
  const end = Math.min(frames, Math.ceil(last / frame.samples) + 1);
  const template = await read(offsets[begin], 4);
  const primer = await reservePreviousData(read, index, begin, template);
  const startDelay = first - begin * frame.samples + (primer.length ? frame.samples : 0);
  const endPadding = end * frame.samples - last;
  if (isAborted()) return null;
  await append(makeSeekTag(template, offsets, begin, end, primer.length, startDelay, endPadding));
  if (primer.length) await append(primer);

  const startByte = offsets[begin];
  const endByte = offsets[end];
  for (let at = startByte; at < endByte;) {
    if (isAborted()) return null;
    const bytes = await read(at, Math.min(blockSize, endByte - at));
    await append(bytes);
    at += bytes.length;
    onProgress(45 + Math.floor((at - startByte) / (endByte - startByte) * 54));
  }
  if (isAborted()) return null;
  onProgress(100);
  return { duration: (last - first) / frame.sampleRate };
}

module.exports = { trimMp3Frames, UnsupportedMp3Error, firstFrameAt };
