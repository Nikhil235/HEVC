import test from 'node:test';
import assert from 'node:assert/strict';
import { ChunkedFileReader } from '../src/io/chunked-reader.js';

function createMemoryBlob(bytes) {
  return {
    size: bytes.length,
    slice(start, end) {
      const s = Math.max(0, start);
      const e = Math.min(bytes.length, end);
      return {
        async arrayBuffer() {
          return bytes.slice(s, e).buffer;
        },
      };
    },
  };
}

function createSparseVirtualBlob(totalSize, segments) {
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
              out.set(
                seg.data.subarray(ovStart - seg.offset, ovEnd - seg.offset),
                ovStart - s
              );
            }
          }
          return out.buffer;
        },
      };
    },
  };
}

test('ChunkedFileReader reads across chunk boundaries and integers accurately', async () => {
  const buf = new Uint8Array(100);
  for (let i = 0; i < buf.length; i++) buf[i] = i;

  // Write big-endian test integers at specific offsets
  const dv = new DataView(buf.buffer);
  dv.setUint16(10, 0xabcd, false);
  dv.setInt16(12, -1234, false);
  dv.setUint32(14, 0xdeadbeef, false);
  dv.setBigUint64(18, 0x0102030405060708n, false);
  dv.setFloat64(26, 12345.625, false);

  // Use tiny 4096-byte minimum chunk or small slice check
  const reader = new ChunkedFileReader(createMemoryBlob(buf), 16);
  assert.equal(reader.size, 100);
  assert.equal(reader.position, 0);

  const head = await reader.readBytes(5);
  assert.deepEqual([...head], [0, 1, 2, 3, 4]);
  assert.equal(reader.position, 5);

  const peeked = await reader.peekBytes(3);
  assert.deepEqual([...peeked], [5, 6, 7]);
  assert.equal(reader.position, 5);

  reader.seek(10);
  assert.equal(await reader.readUint16BE(), 0xabcd);
  assert.equal(await reader.readInt16BE(), -1234);
  assert.equal(await reader.readUint32BE(), 0xdeadbeef);
  assert.equal(await reader.readUint64BE(), Number(0x0102030405060708n));
  assert.equal(await reader.readFloat64BE(), 12345.625);

  const rand = await reader.readBytesAt(95, 10);
  assert.deepEqual([...rand], [95, 96, 97, 98, 99]);
});

test('ChunkedFileReader supports >10 GB offsets without 32-bit overflow', async () => {
  const TWELVE_GB = 12 * 1024 * 1024 * 1024;
  const TEN_GB_PLUS = 10 * 1024 * 1024 * 1024 + 12345;
  const marker = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0xca, 0xfe, 0xba, 0xbe]);

  const virtualBlob = createSparseVirtualBlob(TWELVE_GB, [
    { offset: TEN_GB_PLUS, data: marker },
  ]);

  const reader = new ChunkedFileReader(virtualBlob);
  assert.equal(reader.size, TWELVE_GB);

  reader.seek(TEN_GB_PLUS);
  assert.equal(reader.position, TEN_GB_PLUS);
  assert.equal(await reader.readUint32BE(), 0x1f43b675);
  assert.equal(await reader.readUint32BE(), 0xcafebabe);

  const atTenGb = await reader.readBytesAt(TEN_GB_PLUS, 8);
  assert.deepEqual([...atTenGb], [...marker]);
});

test('ChunkedFileReader.readBytesAt populates cache for small reads and avoids redundant slices', async () => {
  const buf = new Uint8Array(8192);
  for (let i = 0; i < buf.length; i++) buf[i] = i & 0xff;
  let sliceCalls = 0;
  const countedBlob = {
    size: buf.length,
    slice(start, end) {
      sliceCalls += 1;
      const s = Math.max(0, start);
      const e = Math.min(buf.length, end);
      return {
        async arrayBuffer() {
          return buf.slice(s, e).buffer;
        },
      };
    },
  };

  const reader = new ChunkedFileReader(countedBlob, 4096);
  const a = await reader.readBytesAt(100, 16);
  const b = await reader.readBytesAt(200, 16);
  const c = await reader.readBytesAt(300, 16);
  assert.equal(sliceCalls, 1);
  assert.equal(a[0], 100);
  assert.equal(b[0], 200 & 0xff);
  assert.equal(c[0], 300 & 0xff);
});
