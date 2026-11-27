const assert = require('node:assert/strict');
const test = require('node:test');
const { trimMp3Frames, UnsupportedMp3Error } = require('../miniprogram/lib/mp3-frames');

// MPEG-1 Layer III at 48 kHz, 24 ms per audio frame.
function frame(bitrateIndex, size, payloadByte) {
  const bytes = Buffer.alloc(size, payloadByte);
  bytes.fill(0, 0, 36);
  bytes.set([0xff, 0xfb, (bitrateIndex << 4) | 0x04, 0x64]);
  return bytes;
}

async function exportFrames(source, head, tail, options = {}) {
  const packets = [];
  const result = await trimMp3Frames({
    size: source.length,
    read: async (offset, length) => source.subarray(offset, offset + length),
    append: async (bytes) => packets.push(Buffer.from(bytes)),
    head,
    tail,
    ...options
  });
  return { result, packets };
}

test('copies variable-rate frames and rounds cuts to the nearest frame', async () => {
  const frames = Array.from({ length: 64 }, (_, i) => i % 2 ? frame(7, 288, i) : frame(5, 192, i));
  const id3 = Buffer.from('49443304000000000000', 'hex');
  const id3v1 = Buffer.alloc(128);
  id3v1.write('TAG');
  const original = Buffer.concat([id3, ...frames, id3v1]);
  const { result, packets: [tag, primer, audio] } = await exportFrames(original, 0.244, 0.237);
  assert.equal(result.duration, 44 * 0.024);
  assert.equal(tag.toString('ascii', 36, 40), 'Xing');
  assert.equal(tag.readUInt32BE(44), 47); // 44 audible, two guard frames and one primer.
  assert.equal(tag.readUInt32BE(48), tag.length + primer.length + audio.length);
  assert.equal(tag.readUIntBE(177, 3), (2304 << 12) | 1152);
  assert.deepEqual(primer.subarray(-156), frames[8].subarray(36));
  assert.deepEqual(audio, Buffer.concat(frames.slice(9, 55)));

  const exported = Buffer.concat([tag, primer, audio]);
  assert.equal((await exportFrames(exported, 0, 0)).result.duration, result.duration);
});

test('rejects damaged streams, and cancellation stops writing', async () => {
  const frames = Array.from({ length: 20 }, (_, i) => frame(5, 192, i));
  const original = Buffer.concat(frames);
  const damaged = Buffer.from(original);
  damaged[10 * 192] = 0;
  await assert.rejects(exportFrames(damaged, 0, 0), UnsupportedMp3Error);
  await assert.rejects(exportFrames(original, 0.25, 0.25), /剪掉的时间太长/);
  let aborted = false;
  const { result } = await exportFrames(original, 0, 0, {
    isAborted: () => aborted,
    append: async () => { aborted = true; }
  });
  assert.equal(result, null);
});
