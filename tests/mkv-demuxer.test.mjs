import test from 'node:test';
import assert from 'node:assert/strict';
import { ChunkedFileReader } from '../src/io/chunked-reader.js';
import { MkvDemuxer } from '../src/demuxer/mkv-demuxer.js';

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

function encodeId(id) {
  const bytes = [];
  let v = id;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return new Uint8Array(bytes);
}

function encodeVint(val, forceLen = 0) {
  let len = forceLen;
  if (!len) {
    len = 1;
    while (len < 8 && val >= Math.pow(2, 7 * len) - 1) {
      len++;
    }
  }
  const out = new Uint8Array(len);
  let rem = val;
  for (let i = len - 1; i >= 0; i--) {
    out[i] = rem % 256;
    rem = Math.floor(rem / 256);
  }
  out[0] |= 1 << (8 - len);
  return out;
}

function ebmlEl(id, payload, sizeLen = 0) {
  return concat(encodeId(id), encodeVint(payload.length, sizeLen), payload);
}

function uintBytes(val) {
  if (val === 0) return new Uint8Array([0]);
  const out = [];
  let v = val;
  while (v > 0) {
    out.unshift(v % 256);
    v = Math.floor(v / 256);
  }
  return new Uint8Array(out);
}

function float64Bytes(val) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, val, false);
  return b;
}

function asciiBytes(str) {
  return new TextEncoder().encode(str);
}

function makeSimpleBlock(trackNum, relTs, flags, payload) {
  const hdr = new Uint8Array(4);
  hdr[0] = 0x80 | trackNum;
  hdr[1] = (relTs >> 8) & 0xff;
  hdr[2] = relTs & 0xff;
  hdr[3] = flags;
  return concat(hdr, payload);
}

function buildHvcC() {
  const b = new Uint8Array(23);
  b[0] = 1;
  b[1] = 0x01;
  b[2] = 0x60;
  b[6] = 0xb0;
  b[12] = 120;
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

test('MkvDemuxer parses HEVC + AAC with lacing, header stripping, BlockGroup, and Cues seek', async () => {
  const ebmlHeader = ebmlEl(0x1a45dfa3, ebmlEl(0x4282, asciiBytes('matroska')));

  const info = ebmlEl(0x1549a966, concat(
    ebmlEl(0x2ad7b1, uintBytes(1000000)), // 1ms scale
    ebmlEl(0x4489, float64Bytes(10000))   // 10.0 sec
  ));

  // Track 1: HEVC video with header stripping of [0x00, 0x00, 0x00]
  const videoTrack = ebmlEl(0xae, concat(
    ebmlEl(0xd7, uintBytes(1)),
    ebmlEl(0x83, uintBytes(1)),
    ebmlEl(0x86, asciiBytes('V_MPEGH/ISO/HEVC')),
    ebmlEl(0x63a2, buildHvcC()),
    ebmlEl(0x23e383, uintBytes(40000000)), // 40ms
    ebmlEl(0xe0, concat(
      ebmlEl(0xb0, uintBytes(1920)),
      ebmlEl(0xba, uintBytes(1080))
    )),
    ebmlEl(0x6d80, ebmlEl(0x6240, concat(
      ebmlEl(0x5033, uintBytes(0)),
      ebmlEl(0x5034, concat(
        ebmlEl(0x4254, uintBytes(3)), // header stripping
        ebmlEl(0x4255, new Uint8Array([0x00, 0x00, 0x00]))
      ))
    )))
  ));

  // Track 2: AAC audio
  const audioTrack = ebmlEl(0xae, concat(
    ebmlEl(0xd7, uintBytes(2)),
    ebmlEl(0x83, uintBytes(2)),
    ebmlEl(0x86, asciiBytes('A_AAC')),
    ebmlEl(0x23e383, uintBytes(21333000)),
    ebmlEl(0xe1, concat(
      ebmlEl(0xb5, float64Bytes(48000)),
      ebmlEl(0x9f, uintBytes(2))
    ))
  ));

  const tracks = ebmlEl(0x1654ae6b, concat(videoTrack, audioTrack));

  // Cluster 1 at ts=0ms: Video SimpleBlock (keyframe, stripped 3 zero bytes -> remaining [0x04, 0x26, 0x01, 0xAA])
  // + Audio EBML lacing with 3 frames (sizes 3, 5, 2 -> first=3, delta=+2, last=remaining 2)
  const ebmlLacedAudio = concat(
    new Uint8Array([2]), // 3 frames (numFrames - 1)
    encodeVint(3),       // first frame size = 3
    encodeVint(2 + 63),  // signed vint +2 (1-byte bias = 63) -> second frame size = 5
    new Uint8Array([0xaa, 0xbb, 0xcc]),
    new Uint8Array([1, 2, 3, 4, 5]),
    new Uint8Array([0xee, 0xff])
  );

  // Also test BlockGroup with negative relTs (-10ms) and ReferenceBlock (delta frame)
  const blockGroup = ebmlEl(0xa0, concat(
    ebmlEl(0xa1, makeSimpleBlock(1, -10 & 0xffff, 0x00, new Uint8Array([0x03, 0x02, 0x01, 0x99]))),
    ebmlEl(0xfb, uintBytes(1))
  ));

  const cluster1 = ebmlEl(0x1f43b675, concat(
    ebmlEl(0xe7, uintBytes(100)), // ts = 100ms
    ebmlEl(0xa3, makeSimpleBlock(1, 0, 0x80, new Uint8Array([0x04, 0x26, 0x01, 0xaa, 0xbb]))),
    ebmlEl(0xa3, makeSimpleBlock(2, 0, 0x06, ebmlLacedAudio)), // lacing=3 (EBML)
    blockGroup
  ));

  // Cluster 2 at ts=5000ms
  const cluster2 = ebmlEl(0x1f43b675, concat(
    ebmlEl(0xe7, uintBytes(5000)),
    ebmlEl(0xa3, makeSimpleBlock(1, 0, 0x80, new Uint8Array([0x04, 0x26, 0x01, 0xcc, 0xdd])))
  ));

  // Reserve space for SeekHead (fixed 8-byte sizes inside SeekPosition so offsets stay predictable)
  const makeSeekHead = (infoPos, tracksPos, cuesPos) => {
    const entry = (id, pos) => ebmlEl(0x4dbb, concat(
      ebmlEl(0x53ab, encodeId(id)),
      ebmlEl(0x53ac, (() => {
        const b = new Uint8Array(8);
        const hi = Math.floor(pos / 4294967296);
        const lo = pos % 4294967296;
        new DataView(b.buffer).setUint32(0, hi, false);
        new DataView(b.buffer).setUint32(4, lo, false);
        return b;
      })())
    ));
    return ebmlEl(0x114d9b74, concat(
      entry(0x1549a966, infoPos),
      entry(0x1654ae6b, tracksPos),
      entry(0x1c53bb6b, cuesPos)
    ));
  };

  // Compute relative segment offsets
  const dummySeekHead = makeSeekHead(0, 0, 0);
  const infoRel = dummySeekHead.length;
  const tracksRel = infoRel + info.length;
  const cluster1Rel = tracksRel + tracks.length;
  const cluster2Rel = cluster1Rel + cluster1.length;
  const cuesRel = cluster2Rel + cluster2.length;

  const cues = ebmlEl(0x1c53bb6b, concat(
    ebmlEl(0xbb, concat(
      ebmlEl(0xb3, uintBytes(100)),
      ebmlEl(0xb7, concat(ebmlEl(0xf7, uintBytes(1)), ebmlEl(0xf1, uintBytes(cluster1Rel))))
    )),
    ebmlEl(0xbb, concat(
      ebmlEl(0xb3, uintBytes(5000)),
      ebmlEl(0xb7, concat(ebmlEl(0xf7, uintBytes(1)), ebmlEl(0xf1, uintBytes(cluster2Rel))))
    ))
  ));

  const seekHead = makeSeekHead(infoRel, tracksRel, cuesRel);
  assert.equal(seekHead.length, dummySeekHead.length);

  const segmentPayload = concat(seekHead, info, tracks, cluster1, cluster2, cues);
  const segment = ebmlEl(0x18538067, segmentPayload);
  const fullMkv = concat(ebmlHeader, segment);

  const reader = new ChunkedFileReader(createSparseBlob(fullMkv.length, [{ offset: 0, data: fullMkv }]));
  const demuxer = new MkvDemuxer(reader);
  const meta = await demuxer.open();

  assert.equal(meta.container, 'mkv');
  assert.equal(meta.durationSec, 10);
  assert.equal(meta.videoTrack.codec, 'hvc1.1.6.L120.B0');
  assert.equal(meta.videoTrack.width, 1920);
  assert.equal(meta.audioTracks[0].codec, 'mp4a.40.2');
  assert.equal(meta.hasCues, true);

  // Packet 1: Video keyframe with restored [0x00, 0x00, 0x00] prefix
  const p1 = await demuxer.nextPacket();
  assert.equal(p1.type, 'video');
  assert.equal(p1.isKeyframe, true);
  assert.equal(p1.timestampUs, 100000);
  assert.deepEqual([...p1.data], [0x00, 0x00, 0x00, 0x04, 0x26, 0x01, 0xaa, 0xbb]);

  // Packet 2, 3, 4: Unpacked EBML laced audio frames (sizes 3, 5, 2)
  const p2 = await demuxer.nextPacket();
  assert.equal(p2.type, 'audio');
  assert.deepEqual([...p2.data], [0xaa, 0xbb, 0xcc]);

  const p3 = await demuxer.nextPacket();
  assert.equal(p3.type, 'audio');
  assert.deepEqual([...p3.data], [1, 2, 3, 4, 5]);

  const p3b = await demuxer.nextPacket();
  assert.equal(p3b.type, 'audio');
  assert.deepEqual([...p3b.data], [0xee, 0xff]);

  // Packet 5: BlockGroup with relTs=-10ms (100 - 10 = 90ms) and ReferenceBlock (not keyframe)
  const p4 = await demuxer.nextPacket();
  assert.equal(p4.type, 'video');
  assert.equal(p4.isKeyframe, false);
  assert.equal(p4.timestampUs, 90000);

  // Seek to 5.0s via Cues -> jumps directly to Cluster 2
  const seekRes = await demuxer.seek(5.0);
  assert.equal(seekRes.seekTimeSec, 5.0);
  const p5 = await demuxer.nextPacket();
  assert.equal(p5.type, 'video');
  assert.equal(p5.timestampUs, 5000000);
  assert.deepEqual([...p5.data], [0x00, 0x00, 0x00, 0x04, 0x26, 0x01, 0xcc, 0xdd]);
});

test('MkvDemuxer handles virtual 10 GB MKV with Cluster 2 and Cues above 8 GB', async () => {
  const ebmlHeader = ebmlEl(0x1a45dfa3, ebmlEl(0x4282, asciiBytes('matroska')));
  const info = ebmlEl(0x1549a966, concat(
    ebmlEl(0x2ad7b1, uintBytes(1000000)),
    ebmlEl(0x4489, float64Bytes(3600000)) // 1 hour
  ));
  const tracks = ebmlEl(0x1654ae6b, ebmlEl(0xae, concat(
    ebmlEl(0xd7, uintBytes(1)),
    ebmlEl(0x83, uintBytes(1)),
    ebmlEl(0x86, asciiBytes('V_MPEGH/ISO/HEVC')),
    ebmlEl(0x63a2, buildHvcC()),
    ebmlEl(0xe0, concat(ebmlEl(0xb0, uintBytes(3840)), ebmlEl(0xba, uintBytes(2160))))
  )));

  const cluster1 = ebmlEl(0x1f43b675, concat(
    ebmlEl(0xe7, uintBytes(0)),
    ebmlEl(0xa3, makeSimpleBlock(1, 0, 0x80, new Uint8Array([0, 0, 0, 2, 0x26, 0x01])))
  ));

  const cluster2 = ebmlEl(0x1f43b675, concat(
    ebmlEl(0xe7, uintBytes(1800000)), // 1800s (30 min)
    ebmlEl(0xa3, makeSimpleBlock(1, 0, 0x80, new Uint8Array([0, 0, 0, 2, 0x26, 0xfe])))
  ));

  const EIGHT_GB = 8 * 1024 * 1024 * 1024;
  const TEN_GB = 10 * 1024 * 1024 * 1024;

  const makeSeekHead = (cuesRelPos) => ebmlEl(0x114d9b74, ebmlEl(0x4dbb, concat(
    ebmlEl(0x53ab, encodeId(0x1c53bb6b)),
    ebmlEl(0x53ac, uintBytes(cuesRelPos))
  )));

  const dummySeek = makeSeekHead(TEN_GB);
  const segHeaderSize = encodeId(0x18538067).length + 8; // 8-byte Segment size VINT
  const segDataStart = ebmlHeader.length + segHeaderSize;

  const cluster1Rel = dummySeek.length + info.length + tracks.length;
  const cluster2Rel = EIGHT_GB + 4096;
  const cuesRel = cluster2Rel + cluster2.length;

  const seekHead = makeSeekHead(cuesRel);
  assert.equal(seekHead.length, dummySeek.length);

  const cues = ebmlEl(0x1c53bb6b, concat(
    ebmlEl(0xbb, concat(
      ebmlEl(0xb3, uintBytes(0)),
      ebmlEl(0xb7, concat(ebmlEl(0xf7, uintBytes(1)), ebmlEl(0xf1, uintBytes(cluster1Rel))))
    )),
    ebmlEl(0xbb, concat(
      ebmlEl(0xb3, uintBytes(1800000)),
      ebmlEl(0xb7, concat(ebmlEl(0xf7, uintBytes(1)), ebmlEl(0xf1, uintBytes(cluster2Rel))))
    ))
  ));

  const totalSize = segDataStart + cuesRel + cues.length;
  const segHeader = concat(encodeId(0x18538067), encodeVint(totalSize - segDataStart, 8));

  const headPrefix = concat(ebmlHeader, segHeader, seekHead, info, tracks, cluster1);
  const sparseBlob = createSparseBlob(totalSize, [
    { offset: 0, data: headPrefix },
    { offset: segDataStart + cluster2Rel, data: cluster2 },
    { offset: segDataStart + cuesRel, data: cues },
  ]);

  const reader = new ChunkedFileReader(sparseBlob);
  const demuxer = new MkvDemuxer(reader);
  const meta = await demuxer.open();

  assert.equal(meta.fileSize, totalSize);
  assert.equal(meta.videoTrack.width, 3840);
  assert.equal(meta.hasCues, true);

  // Seek to 30:00 (1800s) -> jumps directly past 8 GB to Cluster 2!
  const seekRes = await demuxer.seek(1800);
  assert.equal(seekRes.seekTimeSec, 1800);

  const pkt = await demuxer.nextPacket();
  assert.equal(pkt.type, 'video');
  assert.equal(pkt.timestampUs, 1800000000);
  assert.deepEqual([...pkt.data], [0, 0, 0, 2, 0x26, 0xfe]);
});

test('MkvDemuxer supports CueRelativePosition direct jump, audio enrichment variants, laced AAC fallback durations, and PrevSize-first Cluster scan', async () => {
  const ebmlHeader = ebmlEl(0x1a45dfa3, ebmlEl(0x4282, asciiBytes('matroska')));
  const info = ebmlEl(0x1549a966, concat(
    ebmlEl(0x2ad7b1, uintBytes(1000000)),
    ebmlEl(0x4489, float64Bytes(20000)) // 20s
  ));

  // Track 1: HEVC video
  const videoTrack = ebmlEl(0xae, concat(
    ebmlEl(0xd7, uintBytes(1)),
    ebmlEl(0x83, uintBytes(1)),
    ebmlEl(0x86, asciiBytes('V_MPEGH/ISO/HEVC')),
    ebmlEl(0x63a2, buildHvcC()),
    ebmlEl(0xe0, concat(ebmlEl(0xb0, uintBytes(1280)), ebmlEl(0xba, uintBytes(720))))
  ));

  // Track 2: AAC-HE SBR via CodecPrivate (AOT=5 -> mp4a.40.5) without DefaultDuration
  const aacTrack = ebmlEl(0xae, concat(
    ebmlEl(0xd7, uintBytes(2)),
    ebmlEl(0x83, uintBytes(2)),
    ebmlEl(0x86, asciiBytes('A_AAC')),
    ebmlEl(0x63a2, new Uint8Array([0x2b, 0x90])), // AOT=5
    ebmlEl(0xe1, concat(ebmlEl(0xb5, float64Bytes(48000)), ebmlEl(0x9f, uintBytes(2))))
  ));

  // Track 3: Opus at 44100 in header (must normalize to 48000)
  const opusTrack = ebmlEl(0xae, concat(
    ebmlEl(0xd7, uintBytes(3)),
    ebmlEl(0x83, uintBytes(2)),
    ebmlEl(0x86, asciiBytes('A_OPUS')),
    ebmlEl(0xe1, concat(ebmlEl(0xb5, float64Bytes(44100)), ebmlEl(0x9f, uintBytes(2))))
  ));

  // Track 4: MP3 with bogus CodecPrivate (must clear description)
  const mp3Track = ebmlEl(0xae, concat(
    ebmlEl(0xd7, uintBytes(4)),
    ebmlEl(0x83, uintBytes(2)),
    ebmlEl(0x86, asciiBytes('A_MPEG/L3')),
    ebmlEl(0x63a2, new Uint8Array([1, 2, 3, 4])),
    ebmlEl(0xe1, concat(ebmlEl(0xb5, float64Bytes(44100)), ebmlEl(0x9f, uintBytes(2))))
  ));

  const tracks = ebmlEl(0x1654ae6b, concat(videoTrack, aacTrack, opusTrack, mp3Track));

  // Cluster with PrevSize (0xAB) BEFORE Timestamp (0xE7), plus skipped delta block + target SimpleBlock
  const prevSizeEl = ebmlEl(0xab, uintBytes(123));
  const tsEl = ebmlEl(0xe7, uintBytes(8000));
  const deltaBlock = ebmlEl(0xa3, makeSimpleBlock(1, 0, 0x00, new Uint8Array([0, 0, 0, 2, 0x02, 0x01])));
  const lacedAacBlock = ebmlEl(0xa3, makeSimpleBlock(2, 0, 0x04, concat( // fixed lacing (2)
    new Uint8Array([1]), // 2 frames
    new Uint8Array([0x11, 0x22, 0x33, 0x44])
  )));
  const targetKeyBlock = ebmlEl(0xa3, makeSimpleBlock(1, 200, 0x80, new Uint8Array([0, 0, 0, 2, 0x26, 0x77])));

  const clusterInner = concat(prevSizeEl, tsEl, deltaBlock, lacedAacBlock, targetKeyBlock);
  const cluster = ebmlEl(0x1f43b675, clusterInner);

  const clusterRelPos = info.length + tracks.length;
  const targetRelInCluster = prevSizeEl.length + tsEl.length + deltaBlock.length + lacedAacBlock.length;

  const cues = ebmlEl(0x1c53bb6b, ebmlEl(0xbb, concat(
    ebmlEl(0xb3, uintBytes(8200)),
    ebmlEl(0xb7, concat(
      ebmlEl(0xf7, uintBytes(1)),
      ebmlEl(0xf1, uintBytes(clusterRelPos)),
      ebmlEl(0xf0, uintBytes(targetRelInCluster))
    ))
  )));

  const seg = ebmlEl(0x18538067, concat(info, tracks, cluster, cues));
  const full = concat(ebmlHeader, seg);

  // Use a SeekHead? No SeekHead needed if Cues is ignored, wait: Cues is AFTER cluster, so add SeekHead!
  const makeSeekHead = (cuesPos) => ebmlEl(0x114d9b74, ebmlEl(0x4dbb, concat(
    ebmlEl(0x53ab, encodeId(0x1c53bb6b)),
    ebmlEl(0x53ac, (() => {
      const b = new Uint8Array(8);
      const dv = new DataView(b.buffer);
      dv.setUint32(0, Math.floor(cuesPos / 4294967296), false);
      dv.setUint32(4, cuesPos % 4294967296, false);
      return b;
    })())
  )));
  const dummySh = makeSeekHead(99999999);
  const sh = makeSeekHead(dummySh.length + info.length + tracks.length + cluster.length);
  assert.equal(sh.length, dummySh.length);

  const cuesWithSh = ebmlEl(0x1c53bb6b, ebmlEl(0xbb, concat(
    ebmlEl(0xb3, uintBytes(8200)),
    ebmlEl(0xb7, concat(
      ebmlEl(0xf7, uintBytes(1)),
      ebmlEl(0xf1, uintBytes(dummySh.length + clusterRelPos)),
      ebmlEl(0xf0, uintBytes(targetRelInCluster))
    ))
  )));

  const fullWithSh = concat(ebmlHeader, ebmlEl(0x18538067, concat(sh, info, tracks, cluster, cuesWithSh)));

  const reader = new ChunkedFileReader(createSparseBlob(fullWithSh.length, [{ offset: 0, data: fullWithSh }]));
  const demuxer = new MkvDemuxer(reader);
  const meta = await demuxer.open();

  assert.equal(meta.audioTracks[0].codec, 'mp4a.40.5');
  assert.equal(meta.audioTracks[1].codec, 'opus');
  assert.equal(meta.audioTracks[1].sampleRate, 48000);
  assert.equal(meta.audioTracks[2].codec, 'mp3');
  assert.equal(meta.audioTracks[2].description, undefined);

  // Check laced AAC fallback durations when DefaultDuration is absent
  await demuxer.nextPacket(); // skip delta video
  const a1 = await demuxer.nextPacket();
  const a2 = await demuxer.nextPacket();
  assert.equal(a1.type, 'audio');
  assert.equal(a2.type, 'audio');
  assert.ok(a2.timestampUs > a1.timestampUs, 'Laced AAC frames must have strictly advancing timestamps');

  // Seek to 8.2s -> CueRelativePosition jumps directly to targetKeyBlock!
  await demuxer.seek(8.2);
  const jumped = await demuxer.nextPacket();
  assert.equal(jumped.type, 'video');
  assert.equal(jumped.isKeyframe, true);
  assert.equal(jumped.timestampUs, 8200000);
  assert.deepEqual([...jumped.data], [0, 0, 0, 2, 0x26, 0x77]);

  // Also test PrevSize-first Cluster scan when cues are cleared
  demuxer.cues = [];
  const scannedTime = await demuxer._peekClusterTimeSec(
    demuxer.segmentDataOffset + dummySh.length + clusterRelPos
  );
  assert.equal(scannedTime, 8.0);
  const foundCluster = await demuxer._scanForNextCluster(demuxer.segmentDataOffset);
  assert.equal(foundCluster, demuxer.segmentDataOffset + dummySh.length + clusterRelPos);
});
