import test from 'node:test';
import assert from 'node:assert/strict';
import { ChunkedFileReader } from '../src/io/chunked-reader.js';
import { Mp4Demuxer } from '../src/demuxer/mp4-demuxer.js';

function concat(...arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function u32(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function u64(v) {
  const b = new Uint8Array(8);
  const hi = Math.floor(v / 4294967296);
  const lo = v % 4294967296;
  const dv = new DataView(b.buffer);
  dv.setUint32(0, hi >>> 0, false);
  dv.setUint32(4, lo >>> 0, false);
  return b;
}

function fourcc(s) {
  return new TextEncoder().encode(s);
}

function box(type, payload) {
  return concat(u32(8 + payload.length), fourcc(type), payload);
}

function fullBox(type, version, flags, payload) {
  const vf = new Uint8Array([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
  return box(type, concat(vf, payload));
}

function buildHvcC() {
  const b = new Uint8Array(23);
  b[0] = 1;
  b[1] = 0x01;
  b[2] = 0x60;
  b[6] = 0xb0;
  b[12] = 123;
  b[16] = 0xf8;
  b[17] = 0xf8;
  b[21] = 0xff;
  return b;
}

function createSparseBlob(totalSize, segments) {
  return {
    size: totalSize,
    slice(start, end) {
      const s = Math.max(0, start);
      const e = Math.min(totalSize, end);
      const len = Math.max(0, e - s);
      return {
        async arrayBuffer() {
          const out = new Uint8Array(len);
          for (const seg of segments) {
            const segEnd = seg.offset + seg.data.length;
            const ovStart = Math.max(s, seg.offset);
            const ovEnd = Math.min(e, segEnd);
            if (ovEnd > ovStart) {
              out.set(seg.data.subarray(ovStart - seg.offset, ovEnd - seg.offset), ovStart - s);
            }
          }
          return out.buffer;
        },
      };
    },
  };
}

test('Mp4Demuxer handles >8 GB mdat largesize, co64 offsets, HEVC + AAC, and keyframe seek', async () => {
  const ftyp = box('ftyp', concat(fourcc('isom'), u32(0x200), fourcc('isom'), fourcc('iso2')));

  const NINE_GB = 9 * 1024 * 1024 * 1024;
  const mdatHeaderOffset = ftyp.length;
  const mdatHeader = concat(u32(1), fourcc('mdat'), u64(NINE_GB));
  const mdatEnd = mdatHeaderOffset + NINE_GB;

  // Place two video samples + two audio samples inside mdat:
  // v0 at mdatHeaderOffset + 16, v1 (keyframe at 2.0s) at mdatHeaderOffset + 8.5 GB!
  const v0Offset = mdatHeaderOffset + 16;
  const a0Offset = mdatHeaderOffset + 64;
  const v1Offset = mdatHeaderOffset + 8 * 1024 * 1024 * 1024 + 1024;
  const a1Offset = v1Offset + 64;

  const v0Data = new Uint8Array([0, 0, 0, 4, 0x26, 0x01, 0x11, 0x22]);
  const a0Data = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  const v1Data = new Uint8Array([0, 0, 0, 4, 0x26, 0x01, 0x33, 0x44]);
  const a1Data = new Uint8Array([0xca, 0xfe, 0xba, 0xbe]);

  // Build moov placed AFTER the 9 GB mdat!
  const mvhd = fullBox('mvhd', 0, 0, (() => {
    const p = new Uint8Array(96);
    const dv = new DataView(p.buffer);
    dv.setUint32(8, 1000, false); // timescale = 1000
    dv.setUint32(12, 4000, false); // duration = 4.0s
    return p;
  })());

  // Video track
  const tkhdV = fullBox('tkhd', 0, 3, (() => {
    const p = new Uint8Array(80);
    const dv = new DataView(p.buffer);
    dv.setUint32(8, 1, false); // track_ID = 1
    dv.setUint32(72, 1920 * 65536, false);
    dv.setUint32(76, 1080 * 65536, false);
    return p;
  })());

  const mdhdV = fullBox('mdhd', 0, 0, (() => {
    const p = new Uint8Array(20);
    const dv = new DataView(p.buffer);
    dv.setUint32(8, 1000, false);
    dv.setUint32(12, 4000, false);
    return p;
  })());

  const hdlrV = fullBox('hdlr', 0, 0, concat(u32(0), fourcc('vide'), new Uint8Array(12)));

  const hvc1Entry = (() => {
    const header = new Uint8Array(78);
    const dv = new DataView(header.buffer);
    dv.setUint16(24, 1920, false);
    dv.setUint16(26, 1080, false);
    return box('hvc1', concat(header, box('hvcC', buildHvcC())));
  })();

  const stsdV = fullBox('stsd', 0, 0, concat(u32(1), hvc1Entry));
  const sttsV = fullBox('stts', 0, 0, concat(u32(1), u32(2), u32(2000))); // 2 samples * 2000ms
  const stscV = fullBox('stsc', 0, 0, concat(u32(1), u32(1), u32(1), u32(1)));
  const stszV = fullBox('stsz', 0, 0, concat(u32(8), u32(2))); // constant 8 bytes, 2 samples
  const co64V = fullBox('co64', 0, 0, concat(u32(2), u64(v0Offset), u64(v1Offset)));
  const stssV = fullBox('stss', 0, 0, concat(u32(2), u32(1), u32(2)));

  const trakV = box('trak', concat(
    tkhdV,
    box('mdia', concat(mdhdV, hdlrV, box('minf', box('stbl', concat(stsdV, sttsV, stscV, stszV, co64V, stssV)))))
  ));

  // Audio track
  const tkhdA = fullBox('tkhd', 0, 3, (() => {
    const p = new Uint8Array(80);
    new DataView(p.buffer).setUint32(8, 2, false);
    return p;
  })());
  const mdhdA = fullBox('mdhd', 0, 0, (() => {
    const p = new Uint8Array(20);
    const dv = new DataView(p.buffer);
    dv.setUint32(8, 48000, false);
    dv.setUint32(12, 192000, false);
    return p;
  })());
  const hdlrA = fullBox('hdlr', 0, 0, concat(u32(0), fourcc('soun'), new Uint8Array(12)));

  const mp4aEntry = (() => {
    const header = new Uint8Array(28);
    const dv = new DataView(header.buffer);
    dv.setUint16(16, 2, false); // channels
    dv.setUint16(18, 16, false); // sampleSize
    dv.setUint32(24, 48000 * 65536, false);
    const esds = fullBox('esds', 0, 0, new Uint8Array([
      0x03, 0x19, 0x00, 0x02, 0x00,
      0x04, 0x11, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x05, 0x02, 0x11, 0x90,
    ]));
    return box('mp4a', concat(header, esds));
  })();

  const stsdA = fullBox('stsd', 0, 0, concat(u32(1), mp4aEntry));
  const sttsA = fullBox('stts', 0, 0, concat(u32(1), u32(2), u32(96000))); // 2s each
  const stscA = fullBox('stsc', 0, 0, concat(u32(1), u32(1), u32(1), u32(1)));
  const stszA = fullBox('stsz', 0, 0, concat(u32(4), u32(2)));
  const co64A = fullBox('co64', 0, 0, concat(u32(2), u64(a0Offset), u64(a1Offset)));

  const trakA = box('trak', concat(
    tkhdA,
    box('mdia', concat(mdhdA, hdlrA, box('minf', box('stbl', concat(stsdA, sttsA, stscA, stszA, co64A)))))
  ));

  const moov = box('moov', concat(mvhd, trakV, trakA));
  const totalSize = mdatEnd + moov.length;

  const sparseBlob = createSparseBlob(totalSize, [
    { offset: 0, data: concat(ftyp, mdatHeader) },
    { offset: v0Offset, data: v0Data },
    { offset: a0Offset, data: a0Data },
    { offset: v1Offset, data: v1Data },
    { offset: a1Offset, data: a1Data },
    { offset: mdatEnd, data: moov },
  ]);

  const reader = new ChunkedFileReader(sparseBlob);
  const demuxer = new Mp4Demuxer(reader);
  const meta = await demuxer.open();

  assert.equal(meta.fileSize, totalSize);
  assert.equal(meta.durationSec, 4);
  assert.equal(meta.videoTrack.codec, 'hvc1.1.6.L123.B0');
  assert.equal(meta.videoTrack.width, 1920);
  assert.equal(meta.audioTracks[0].codec, 'mp4a.40.2');
  assert.deepEqual([...meta.audioTracks[0].description], [0x11, 0x90]);

  const p0 = await demuxer.nextPacket();
  assert.equal(p0.type, 'video');
  assert.deepEqual([...p0.data], [...v0Data]);

  const p1 = await demuxer.nextPacket();
  assert.equal(p1.type, 'audio');
  assert.deepEqual([...p1.data], [...a0Data]);

  // Seek to 2.0s -> jumps to >8 GB v1/a1 offsets
  const seekRes = await demuxer.seek(2.0);
  assert.equal(seekRes.seekTimeSec, 2.0);

  const pv1 = await demuxer.nextPacket();
  assert.equal(pv1.type, 'video');
  assert.equal(pv1.timestampUs, 2000000);
  assert.deepEqual([...pv1.data], [...v1Data]);

  const pa1 = await demuxer.nextPacket();
  assert.equal(pa1.type, 'audio');
  assert.equal(pa1.timestampUs, 2000000);
  assert.deepEqual([...pa1.data], [...a1Data]);
});
