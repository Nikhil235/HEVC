const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000,
  22050, 16000, 12000, 11025, 8000, 7350,
];

/**
 * Bit-reverses a 32-bit unsigned integer (required by ISO/IEC 14496-15 Annex E.3
 * for general_profile_compatibility_flags in hvc1/hev1 codec strings).
 */
export function reverseBits32(n) {
  let x = n >>> 0;
  let rev = 0;
  for (let i = 0; i < 32; i++) {
    rev = (rev * 2) + (x & 1);
    x >>>= 1;
  }
  return rev >>> 0;
}

/**
 * Parses an ISO/IEC 14496-15 HEVCDecoderConfigurationRecord (hvcC) payload
 * into WebCodecs codec strings and bitstream parameters.
 */
export function parseHevcCodecConfig(hvcCBytes) {
  if (!hvcCBytes || hvcCBytes.length < 22) {
    return {
      codec: 'hvc1.1.6.L120.90',
      altCodec: 'hev1.1.6.L120.90',
      profileIdc: 1,
      levelIdc: 120,
      tier: 'L',
      nalLengthSize: 4,
      bitDepthLuma: 8,
      bitDepthChroma: 8,
    };
  }

  const b1 = hvcCBytes[1];
  const profileSpaceIdx = (b1 >> 6) & 0x03;
  const profileSpace = ['', 'A', 'B', 'C'][profileSpaceIdx];
  const tier = (b1 & 0x20) ? 'H' : 'L';
  const profileIdc = b1 & 0x1f;

  const rawCompat = (
    ((hvcCBytes[2] * 256 + hvcCBytes[3]) * 256 + hvcCBytes[4]) * 256 + hvcCBytes[5]
  ) >>> 0;
  const reversedCompat = reverseBits32(rawCompat);
  const compatHex = reversedCompat.toString(16).toUpperCase();

  const levelIdc = hvcCBytes[12];

  // general_constraint_indicator_flags: bytes 6..11 (6 bytes), omit trailing 0x00 bytes
  const constraintBytes = [];
  let lastNonZero = -1;
  for (let i = 0; i < 6; i++) {
    if (hvcCBytes[6 + i] !== 0) lastNonZero = i;
  }
  if (lastNonZero >= 0) {
    for (let i = 0; i <= lastNonZero; i++) {
      constraintBytes.push(hvcCBytes[6 + i].toString(16).toUpperCase());
    }
  } else {
    constraintBytes.push('00');
  }

  const bitDepthLuma = (hvcCBytes[16] & 0x07) + 8;
  const bitDepthChroma = (hvcCBytes[17] & 0x07) + 8;
  const nalLengthSize = (hvcCBytes[21] & 0x03) + 1;

  const suffix = `${profileSpace}${profileIdc}.${compatHex}.${tier}${levelIdc}.${constraintBytes.join('.')}`;

  return {
    codec: `hvc1.${suffix}`,
    altCodec: `hev1.${suffix}`,
    profileIdc,
    levelIdc,
    tier,
    nalLengthSize,
    bitDepthLuma,
    bitDepthChroma,
  };
}

/**
 * Checks whether an HVCC length-prefixed HEVC sample contains an IRAP keyframe
 * (BLA/IDR/CRA NAL unit types 16..21).
 */
export function isHevcKeyframeHvcc(sampleBytes, nalLengthSize = 4) {
  if (!sampleBytes || sampleBytes.length <= nalLengthSize) return false;
  let offset = 0;
  const len = sampleBytes.length;
  while (offset + nalLengthSize < len) {
    let nalLen = 0;
    for (let i = 0; i < nalLengthSize; i++) {
      nalLen = nalLen * 256 + sampleBytes[offset + i];
    }
    offset += nalLengthSize;
    if (nalLen <= 0 || offset + nalLen > len) break;
    const nalType = (sampleBytes[offset] >> 1) & 0x3f;
    if (nalType >= 16 && nalType <= 21) {
      return true;
    }
    offset += nalLen;
  }
  return false;
}

/**
 * Checks whether an Annex-B HEVC access unit contains an IRAP keyframe (NAL types 16..21).
 */
export function isHevcKeyframeAnnexB(sampleBytes) {
  if (!sampleBytes || sampleBytes.length < 5) return false;
  for (let i = 0; i < sampleBytes.length - 4; i++) {
    if (sampleBytes[i] === 0 && sampleBytes[i + 1] === 0) {
      let headerOffset = -1;
      if (sampleBytes[i + 2] === 1) {
        headerOffset = i + 3;
      } else if (sampleBytes[i + 2] === 0 && sampleBytes[i + 3] === 1) {
        headerOffset = i + 4;
      }
      if (headerOffset >= 0 && headerOffset < sampleBytes.length) {
        const nalType = (sampleBytes[headerOffset] >> 1) & 0x3f;
        if (nalType >= 16 && nalType <= 21) return true;
        i = headerOffset;
      }
    }
  }
  return false;
}

/**
 * Parses an ISO/IEC 14496-15 AVCDecoderConfigurationRecord (avcC).
 */
export function parseAvcCodecConfig(avcCBytes) {
  if (!avcCBytes || avcCBytes.length < 5) {
    return { codec: 'avc1.640028', nalLengthSize: 4 };
  }
  const profile = avcCBytes[1].toString(16).padStart(2, '0').toUpperCase();
  const compat = avcCBytes[2].toString(16).padStart(2, '0').toUpperCase();
  const level = avcCBytes[3].toString(16).padStart(2, '0').toUpperCase();
  const nalLengthSize = (avcCBytes[4] & 0x03) + 1;
  return {
    codec: `avc1.${profile}${compat}${level}`,
    nalLengthSize,
  };
}

/**
 * Parses an AV1CodecConfigurationRecord (av1C).
 */
export function parseAv1CodecConfig(av1CBytes) {
  if (!av1CBytes || av1CBytes.length < 4) {
    return { codec: 'av01.0.04M.08' };
  }
  const seqProfile = (av1CBytes[1] >> 5) & 0x07;
  const seqLevelIdx0 = av1CBytes[1] & 0x1f;
  const seqTier0 = (av1CBytes[2] >> 7) & 0x01;
  const highBitDepth = (av1CBytes[2] >> 6) & 0x01;
  const twelveBit = (av1CBytes[2] >> 5) & 0x01;
  const bitDepth = highBitDepth ? (twelveBit ? 12 : 10) : 8;

  const levelStr = String(seqLevelIdx0).padStart(2, '0');
  const tierChar = seqTier0 ? 'H' : 'M';
  const depthStr = String(bitDepth).padStart(2, '0');
  return {
    codec: `av01.${seqProfile}.${levelStr}${tierChar}.${depthStr}`,
  };
}

/**
 * Builds a 2-byte MPEG-4 AudioSpecificConfig for AAC when CodecPrivate is absent.
 * profile: 1=Main, 2=LC (default), 3=SSR, 4=LTP, 5=SBR
 */
export function buildAacAudioSpecificConfig(profile = 2, sampleRate = 48000, channels = 2) {
  let freqIdx = AAC_SAMPLE_RATES.indexOf(sampleRate);
  if (freqIdx === -1) {
    // Pick closest standard AAC sample rate
    let bestIdx = 3; // 48000
    let bestDiff = Infinity;
    for (let i = 0; i < AAC_SAMPLE_RATES.length; i++) {
      const diff = Math.abs(AAC_SAMPLE_RATES[i] - sampleRate);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    freqIdx = bestIdx;
  }

  const audioObjectType = Math.max(1, Math.min(31, profile));
  const channelConfig = Math.max(1, Math.min(7, channels));

  const byte0 = ((audioObjectType & 0x1f) << 3) | ((freqIdx >> 1) & 0x07);
  const byte1 = ((freqIdx & 0x01) << 7) | ((channelConfig & 0x0f) << 3);
  return new Uint8Array([byte0, byte1]);
}

/**
 * Tests candidate video codec strings and hardwareAcceleration modes against VideoDecoder.
 */
export async function findSupportedVideoConfig(candidates, baseConfig = {}) {
  if (typeof VideoDecoder === 'undefined' || typeof VideoDecoder.isConfigSupported !== 'function') {
    return null;
  }

  const accelModes = ['prefer-hardware', 'no-preference', 'prefer-software'];
  const seen = new Set();

  for (const codec of candidates) {
    if (!codec || seen.has(codec)) continue;
    seen.add(codec);

    for (const hardwareAcceleration of accelModes) {
      const cfg = {
        ...baseConfig,
        codec,
        hardwareAcceleration,
      };
      // If description is empty, omit it so WebCodecs doesn't reject zero-length ArrayBuffer
      if (cfg.description && cfg.description.byteLength === 0) {
        delete cfg.description;
      }
      try {
        const res = await VideoDecoder.isConfigSupported(cfg);
        if (res && res.supported) {
          return res.config || cfg;
        }
      } catch {
        // Continue trying fallback candidates/modes
      }
    }
  }

  return null;
}

/**
 * Probes browser WebCodecs HEVC support (8-bit Main and 10-bit Main 10).
 */
export async function probeHevcSupport() {
  if (typeof VideoDecoder === 'undefined' || typeof VideoDecoder.isConfigSupported !== 'function') {
    return {
      webcodecsAvailable: false,
      supported8Bit: false,
      supported10Bit: false,
      hardware8Bit: false,
      hardware10Bit: false,
    };
  }

  const check = async (codecs, hardwareAcceleration) => {
    for (const codec of codecs) {
      try {
        const res = await VideoDecoder.isConfigSupported({
          codec,
          codedWidth: 1920,
          codedHeight: 1080,
          hardwareAcceleration,
        });
        if (res && res.supported) return true;
      } catch {
        // ignore
      }
    }
    return false;
  };

  const codecs8 = ['hvc1.1.6.L123.B0', 'hev1.1.6.L123.B0'];
  const codecs10 = ['hvc1.2.4.L150.B0', 'hev1.2.4.L150.B0'];

  const [hardware8Bit, hardware10Bit, any8Bit, any10Bit] = await Promise.all([
    check(codecs8, 'prefer-hardware'),
    check(codecs10, 'prefer-hardware'),
    check(codecs8, 'no-preference'),
    check(codecs10, 'no-preference'),
  ]);

  return {
    webcodecsAvailable: true,
    supported8Bit: hardware8Bit || any8Bit,
    supported10Bit: hardware10Bit || any10Bit,
    hardware8Bit,
    hardware10Bit,
  };
}
