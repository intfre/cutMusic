const blockSize = 512 * 1024;

function tag(bytes, offset = 0) {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function trimWav({ size, read, append, head, tail, isAborted, onProgress }) {
  const unsupported = () => new Error('这份 WAV 无法保留格式剪辑。可以勾选「转换为 MP3 格式」后再试。');
  const header = await read(0, 12);
  const limit = view(header).getUint32(4, true) + 8;
  if (tag(header) !== 'RIFF' || tag(header, 8) !== 'WAVE' || limit > size) throw unsupported();
  let format;
  let data;
  for (let offset = 12; offset + 8 <= limit && !(format && data);) {
    if (isAborted()) return null;
    const chunk = await read(offset, 8);
    const length = view(chunk).getUint32(4, true);
    const start = offset + 8;
    if (start + length > limit) throw unsupported();
    if (tag(chunk) === 'fmt ' && length >= 16 && length <= 256) format = await read(start, length);
    if (tag(chunk) === 'data') data = { start, length };
    offset = start + length + (length % 2);
  }
  if (!format || !data) throw unsupported();
  const fmt = view(format);
  let codec = fmt.getUint16(0, true);
  if (codec === 0xfffe && format.length >= 40) codec = fmt.getUint32(24, true);
  const sampleRate = fmt.getUint32(4, true);
  const frameBytes = fmt.getUint16(12, true);
  if (![1, 3].includes(codec) || !sampleRate || !frameBytes) throw unsupported();

  const first = Math.round(head * sampleRate) * frameBytes;
  const last = Math.floor(data.length / frameBytes) * frameBytes - Math.round(tail * sampleRate) * frameBytes;
  if (last <= first) throw new Error('剪掉的时间太长，请保留一段音频。');
  const length = last - first;
  const formatSize = format.length + (format.length % 2);
  const output = new Uint8Array(28 + formatSize);
  output.set(header);
  output.set([102, 109, 116, 32], 12); // fmt
  output.set(format, 20);
  output.set([100, 97, 116, 97], 20 + formatSize); // data
  const out = view(output);
  out.setUint32(4, output.length + length + (length % 2) - 8, true);
  out.setUint32(16, format.length, true);
  out.setUint32(24 + formatSize, length, true);
  await append(output);
  for (let offset = 0; offset < length;) {
    if (isAborted()) return null;
    const count = Math.min(blockSize, length - offset);
    await append(await read(data.start + first + offset, count));
    offset += count;
    onProgress(Math.floor(100 * offset / length));
  }
  if (length % 2) await append(new Uint8Array(1));
  return { duration: length / frameBytes / sampleRate };
}

module.exports = { trimWav };
