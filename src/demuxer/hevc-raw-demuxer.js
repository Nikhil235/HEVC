import { isHevcKeyframeAnnexB } from '../codec/codec-utils.js';

function findStartCode(buf, from) {
  for (let i = from; i <= buf.length - 4; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) return { index: i, length: 3 };
      if (buf[i + 2] === 0 && buf[i + 3] === 1) return { index: i, length: 4 };
    }
  }
  return null;
}

/**
 * Streaming Annex-B raw .hevc / .h265 bitstream demuxer over ChunkedFileReader.
 * Groups NAL units into access units (frames) and yields them sequentially.
 */
export class HevcRawDemuxer {
  constructor(reader, defaultFps = 30) {
    this.reader = reader;
    this.container = 'hevc';
    this.fps = defaultFps;
    this.frameDurationUs = Math.round(1e6 / defaultFps);
    this.durationSec = 0;
    this._frameIndex = 0;
    this._buffer = new Uint8Array(0);
    this._bufferFileOffset = 0;
    this._eofReached = false;
  }

  async open() {
    this.reader.seek(0);
    this._frameIndex = 0;
    this._buffer = new Uint8Array(0);
    this._bufferFileOffset = 0;
    this._eofReached = false;

    return this.getMetadata();
  }

  getMetadata() {
    return {
      container: 'hevc',
      fileSize: this.reader.size,
      durationSec: this.durationSec,
      hasCues: false,
      videoTrack: {
        trackNumber: 1,
        codecId: 'V_MPEGH/ISO/HEVC',
        codec: 'hev1.1.6.L120.90',
        codecCandidates: [
          'hev1.1.6.L120.90',
          'hvc1.1.6.L120.90',
          'hev1.2.4.L150.B0',
          'hvc1.2.4.L150.B0',
        ],
        description: undefined,
        nalLengthSize: 4,
        width: 1920,
        height: 1080,
        displayWidth: 1920,
        displayHeight: 1080,
        defaultDurationUs: this.frameDurationUs,
      },
      audioTracks: [],
    };
  }

  async _fillBuffer() {
    if (this._eofReached) return false;
    const chunk = await this.reader.readBytes(512 * 1024);
    if (chunk.length === 0) {
      this._eofReached = true;
      return false;
    }
    const merged = new Uint8Array(this._buffer.length + chunk.length);
    merged.set(this._buffer, 0);
    merged.set(chunk, this._buffer.length);
    this._buffer = merged;
    return true;
  }

  async nextPacket() {
    while (true) {
      const first = findStartCode(this._buffer, 0);
      if (!first) {
        if (await this._fillBuffer()) continue;
        return null;
      }

      // Discard leading garbage before first start code
      if (first.index > 0) {
        this._bufferFileOffset += first.index;
        this._buffer = this._buffer.subarray(first.index);
      }

      // Find access-unit boundary by scanning subsequent NALUs until a new VCL AU starts
      let searchPos = first.length;
      let seenVcl = false;
      let splitAt = -1;

      while (true) {
        const next = findStartCode(this._buffer, searchPos);
        if (!next) {
          if (await this._fillBuffer()) continue;
          if (this._buffer.length > 0) {
            splitAt = this._buffer.length;
          }
          break;
        }

        const nalHdrPos = searchPos;
        if (nalHdrPos < this._buffer.length) {
          const nalType = (this._buffer[nalHdrPos] >> 1) & 0x3f;
          const isVcl = nalType <= 31;
          const isAud = nalType === 35;
          const isParamSet = nalType >= 32 && nalType <= 34;

          if (seenVcl && (isAud || isParamSet)) {
            splitAt = next.index;
            break;
          }

          if (isVcl) {
            if (seenVcl && nalHdrPos + 2 < this._buffer.length) {
              // Check first_slice_segment_in_pic_flag (MSB of byte after 2-byte NAL header)
              const firstSlice = (this._buffer[nalHdrPos + 2] & 0x80) !== 0;
              if (firstSlice) {
                splitAt = next.index;
                break;
              }
            }
            seenVcl = true;
          }
        }

        searchPos = next.index + next.length;
      }

      if (splitAt <= 0) return null;

      const au = new Uint8Array(this._buffer.subarray(0, splitAt));
      const byteOffset = this._bufferFileOffset;
      this._bufferFileOffset += splitAt;
      this._buffer = this._buffer.subarray(splitAt);

      const timestampUs = this._frameIndex * this.frameDurationUs;
      this._frameIndex += 1;

      return {
        type: 'video',
        trackNumber: 1,
        data: au,
        timestampUs,
        durationUs: this.frameDurationUs,
        isKeyframe: isHevcKeyframeAnnexB(au),
        byteOffset,
      };
    }
  }

  async seek(timeSec) {
    if (timeSec <= 0.1) {
      this.reader.seek(0);
      this._frameIndex = 0;
      this._buffer = new Uint8Array(0);
      this._bufferFileOffset = 0;
      this._eofReached = false;
      return { seekTimeSec: 0 };
    }
    return { seekTimeSec: this._frameIndex * (this.frameDurationUs / 1e6) };
  }
}
