import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAacAudioSpecificConfig,
  isHevcKeyframeHvcc,
  parseAvcCodecConfig,
  parseHevcCodecConfig,
  reverseBits32,
} from '../src/codec/codec-utils.js';

test('reverseBits32 reverses bits accurately', () => {
  // 0x60000000 (bits 1 and 2 set from MSB) -> bits 30 and 29 from LSB -> 0x06
  assert.equal(reverseBits32(0x60000000), 6);
  // 0x20000000 -> 4
  assert.equal(reverseBits32(0x20000000), 4);
  assert.equal(reverseBits32(0x80000000), 1);
});

test('parseHevcCodecConfig parses Main 8-bit and Main 10 10-bit hvcC records', () => {
  // Main profile (1), Tier L (0), compat 0x60000000 -> rev 6, constraint B0 00..., level 123, nalLen 4
  const hvcC8 = new Uint8Array(23);
  hvcC8[0] = 1; // configurationVersion
  hvcC8[1] = 0x01; // profile_space=0, tier=L, profile_idc=1 (Main)
  hvcC8[2] = 0x60; // compat flags 0x60000000
  hvcC8[6] = 0xb0; // constraint indicator flags
  hvcC8[12] = 123; // level_idc = 123 (Level 4.1)
  hvcC8[16] = 0xf8; // bitDepthLumaMinus8 = 0 -> 8-bit
  hvcC8[17] = 0xf8; // bitDepthChromaMinus8 = 0 -> 8-bit
  hvcC8[21] = 0xff; // lengthSizeMinusOne = 3 -> 4 bytes

  const res8 = parseHevcCodecConfig(hvcC8);
  assert.equal(res8.codec, 'hvc1.1.6.L123.B0');
  assert.equal(res8.altCodec, 'hev1.1.6.L123.B0');
  assert.equal(res8.nalLengthSize, 4);
  assert.equal(res8.bitDepthLuma, 8);

  // Main 10 profile (2), Tier H, compat 0x20000000 -> rev 4, constraint 90, level 150
  const hvcC10 = new Uint8Array(23);
  hvcC10[0] = 1;
  hvcC10[1] = 0x22; // tier=H (0x20), profile_idc=2 (Main 10)
  hvcC10[2] = 0x20; // compat 0x20000000
  hvcC10[6] = 0x90;
  hvcC10[12] = 150; // Level 5.0
  hvcC10[16] = 0xfa; // bitDepthLumaMinus8 = 2 -> 10-bit
  hvcC10[17] = 0xfa;
  hvcC10[21] = 0xff;

  const res10 = parseHevcCodecConfig(hvcC10);
  assert.equal(res10.codec, 'hvc1.2.4.H150.90');
  assert.equal(res10.bitDepthLuma, 10);
  assert.equal(res10.tier, 'H');
});

test('isHevcKeyframeHvcc detects IRAP NAL types (16..21) and skips non-IRAP', () => {
  // Sample with non-IRAP TRAIL_R (type 1 -> byte0 = 0x02), followed by IDR_W_RADL (type 19 -> byte0 = 0x26)
  const keySample = new Uint8Array([
    0, 0, 0, 3, 0x02, 0x01, 0xaa,
    0, 0, 0, 3, 0x26, 0x01, 0xbb,
  ]);
  assert.equal(isHevcKeyframeHvcc(keySample, 4), true);

  const deltaSample = new Uint8Array([
    0, 0, 0, 4, 0x02, 0x01, 0x11, 0x22,
  ]);
  assert.equal(isHevcKeyframeHvcc(deltaSample, 4), false);
});

test('parseAvcCodecConfig and buildAacAudioSpecificConfig produce expected results', () => {
  const avcC = new Uint8Array([1, 0x64, 0x00, 0x28, 0xff]);
  const avc = parseAvcCodecConfig(avcC);
  assert.equal(avc.codec, 'avc1.640028');
  assert.equal(avc.nalLengthSize, 4);

  // AAC-LC (2), 48000 Hz (index 3), 2 channels -> 0x11 0x90
  const asc = buildAacAudioSpecificConfig(2, 48000, 2);
  assert.deepEqual([...asc], [0x11, 0x90]);
});
