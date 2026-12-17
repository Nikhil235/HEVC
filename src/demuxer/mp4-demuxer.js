import {
  buildAacAudioSpecificConfig,
  parseAv1CodecConfig,
  parseAvcCodecConfig,
  parseHevcCodecConfig,
} from '../codec/codec-utils.js';

const TWO_POW_32 = 4294967296;

function readUint32BE(buf, off) {
  return ((buf[off] * 256 + buf[off + 1]) * 256 + buf[off + 2]) * 256 + buf[off + 3];
}

function readInt32BE(buf, off) {
  const u = readUint32BE(buf, off);
  return u >= 0x80000000 ? u - 0x100000000 : u;
}

function readUint16BE(buf, off) {
  return buf[off] * 256 + buf[off + 1];
}

function readUint64BE(buf, off) {
  const hi = readUint32BE(buf, off);
  const lo = readUint32BE(buf, off + 4);
  return hi * TWO_POW_32 + lo;
}

function readFourCC(buf, off) {
  return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
}

function parseDescriptorLength(buf, pos) {
  let len = 0;
  let bytesRead = 0;
  while (pos + bytesRead < buf.length && bytesRead < 4) {
    const b = buf[pos + bytesRead];
    bytesRead += 1;
    len = (len << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) break;
  }
  return { length: len, bytesRead };
}

function extractEsdsAudioSpecificConfig(esdsPayload) {
  // esds full box: 4 bytes version/flags, then ES_Descriptor (tag 0x03)
  let pos = 4;
  while (pos < esdsPayload.length) {
    const tag = esdsPayload[pos++];
    const { length, bytesRead } = parseDescriptorLength(esdsPayload, pos);
    pos += bytesRead;
    if (tag === 0x03) {
      // ES_ID (2) + flags (1)
      if (pos + 3 > esdsPayload.length) break;
      const flags = esdsPayload[pos + 2];
      pos += 3;
      if (flags & 0x80) pos += 2; // streamDependenceFlag
      if (flags & 0x40) pos += 1 + esdsPayload[pos]; // URL_Flag
      if (flags & 0x20) pos += 2; // OCRstreamFlag
    } else if (tag === 0x04) {
      // DecoderConfigDescriptor: objectTypeIndication(1) + streamType(1) + bufferSizeDB(3) + maxBitrate(4) + avgBitrate(4) = 13 bytes
      pos += 13;
    } else if (tag === 0x05) {
      // DecoderSpecificInfo = AudioSpecificConfig
      return esdsPayload.slice(pos, Math.min(esdsPayload.length, pos + length));
    } else {
      pos += length;
    }
  }
  return null;
}

class Mp4TrackCursor {
  constructor(track) {
    this.track = track;
    this.sampleIndex = 0;
    this.totalSamples = track.sampleCount;

    // Position in stsc/stco
    this.stscIdx = 0;
    this.chunkIdx = 0;
    this.sampleInChunk = 0;
    this.samplesInCurrentChunk = 0;
    this.byteOffset = 0;

    // Position in stts
    this.sttsIdx = 0;
    this.sttsRemain = 0;
    this.dtsTicks = 0;

    // Position in ctts
    this.cttsIdx = 0;
    this.cttsRemain = 0;

    // Position in stss
    this.stssPtr = 0;

    this.seekToSample(0);
  }

  get hasMore() {
    return this.sampleIndex < this.totalSamples;
  }

  _getSamplesPerChunk(chunkZeroIdx) {
    const { stsc } = this.track;
    let idx = 0;
    while (idx + 1 < stsc.firstChunks.length && stsc.firstChunks[idx + 1] <= chunkZeroIdx + 1) {
      idx++;
    }
    return { stscIdx: idx, count: stsc.samplesPerChunk[idx] || 1 };
  }

  seekToSample(targetSample) {
    const t = this.track;
    if (t.sampleCount === 0 || targetSample >= t.sampleCount) {
      this.sampleIndex = t.sampleCount;
      return;
    }
    this.sampleIndex = Math.max(0, targetSample);

    // 1. Locate chunk + byte offset using stsc runs
    let remaining = this.sampleIndex;
    let chunkIdx = 0;
    let stscIdx = 0;
    const { firstChunks, samplesPerChunk } = t.stsc;

    for (let i = 0; i < firstChunks.length; i++) {
      stscIdx = i;
      const startChunk = firstChunks[i] - 1;
      const nextChunk = i + 1 < firstChunks.length ? firstChunks[i + 1] - 1 : t.chunkOffsets.length;
      const numChunks = Math.max(0, nextChunk - startChunk);
      const spc = samplesPerChunk[i] || 1;
      const samplesInRun = numChunks * spc;

      if (remaining < samplesInRun || i === firstChunks.length - 1) {
        const chunkOffsetInRun = Math.floor(remaining / spc);
        chunkIdx = startChunk + chunkOffsetInRun;
        this.sampleInChunk = remaining - chunkOffsetInRun * spc;
        this.samplesInCurrentChunk = spc;
        break;
      }
      remaining -= samplesInRun;
    }

    this.stscIdx = stscIdx;
    this.chunkIdx = chunkIdx;

    let offset = chunkIdx < t.chunkOffsets.length ? t.chunkOffsets[chunkIdx] : 0;
    const firstSampleOfChunk = this.sampleIndex - this.sampleInChunk;
    for (let s = firstSampleOfChunk; s < this.sampleIndex; s++) {
      offset += t.getSampleSize(s);
    }
    this.byteOffset = offset;

    // 2. Locate DTS in stts
    let dtsRem = this.sampleIndex;
    let dtsTicks = 0;
    let sttsIdx = 0;
    while (sttsIdx < t.stts.counts.length) {
      const cnt = t.stts.counts[sttsIdx];
      const delta = t.stts.deltas[sttsIdx];
      if (dtsRem < cnt) {
        dtsTicks += dtsRem * delta;
        this.sttsIdx = sttsIdx;
        this.sttsRemain = cnt - dtsRem;
        break;
      }
      dtsTicks += cnt * delta;
      dtsRem -= cnt;
      sttsIdx++;
    }
    if (sttsIdx >= t.stts.counts.length) {
      this.sttsIdx = Math.max(0, t.stts.counts.length - 1);
      this.sttsRemain = 0;
    }
    this.dtsTicks = dtsTicks;

    // 3. Locate CTS offset in ctts
    if (t.ctts && t.ctts.counts.length > 0) {
      let ctsRem = this.sampleIndex;
      let cttsIdx = 0;
      while (cttsIdx < t.ctts.counts.length) {
        const cnt = t.ctts.counts[cttsIdx];
        if (ctsRem < cnt) {
          this.cttsIdx = cttsIdx;
          this.cttsRemain = cnt - ctsRem;
          break;
        }
        ctsRem -= cnt;
        cttsIdx++;
      }
      if (cttsIdx >= t.ctts.counts.length) {
        this.cttsIdx = t.ctts.counts.length - 1;
        this.cttsRemain = 0;
      }
    }

    // 4. Advance stssPtr
    if (t.stss) {
      let lo = 0;
      let hi = t.stss.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (t.stss[mid] < this.sampleIndex) lo = mid + 1;
        else hi = mid;
      }
      this.stssPtr = lo;
    }
  }

  peekSampleInfo() {
    if (!this.hasMore) return null;
    const t = this.track;
    const size = t.getSampleSize(this.sampleIndex);
    const delta = t.stts.deltas[this.sttsIdx] || 0;
    const ctsOffset = t.ctts && t.ctts.offsets.length > 0 ? t.ctts.offsets[this.cttsIdx] : 0;
    const ptsTicks = this.dtsTicks + ctsOffset;
    const timescale = t.timescale || 1000;
    const timestampUs = Math.max(0, Math.round((ptsTicks * 1e6) / timescale));
    const durationUs = Math.max(0, Math.round((delta * 1e6) / timescale));

    let isKeyframe = true;
    if (t.type === 'video' && t.stss) {
      while (this.stssPtr < t.stss.length && t.stss[this.stssPtr] < this.sampleIndex) {
        this.stssPtr++;
      }
      isKeyframe = this.stssPtr < t.stss.length && t.stss[this.stssPtr] === this.sampleIndex;
    }

    return {
      sampleIndex: this.sampleIndex,
      byteOffset: this.byteOffset,
      size,
      timestampUs,
      durationUs,
      isKeyframe,
    };
  }

  advance() {
    if (!this.hasMore) return;
    const t = this.track;
    const size = t.getSampleSize(this.sampleIndex);
    this.sampleIndex += 1;
    if (this.sampleIndex >= this.totalSamples) return;

    // Advance chunk/offset
    this.sampleInChunk += 1;
    if (this.sampleInChunk < this.samplesInCurrentChunk) {
      this.byteOffset += size;
    } else {
      this.chunkIdx += 1;
      this.sampleInChunk = 0;
      const { stscIdx, count } = this._getSamplesPerChunk(this.chunkIdx);
      this.stscIdx = stscIdx;
      this.samplesInCurrentChunk = count;
      this.byteOffset = this.chunkIdx < t.chunkOffsets.length ? t.chunkOffsets[this.chunkIdx] : 0;
    }

    // Advance stts
    const delta = t.stts.deltas[this.sttsIdx] || 0;
    this.dtsTicks += delta;
    this.sttsRemain -= 1;
    if (this.sttsRemain <= 0 && this.sttsIdx + 1 < t.stts.counts.length) {
      this.sttsIdx += 1;
      this.sttsRemain = t.stts.counts[this.sttsIdx];
    }

    // Advance ctts
    if (t.ctts && t.ctts.counts.length > 0) {
      this.cttsRemain -= 1;
      if (this.cttsRemain <= 0 && this.cttsIdx + 1 < t.ctts.counts.length) {
        this.cttsIdx += 1;
        this.cttsRemain = t.ctts.counts[this.cttsIdx];
      }
    }
  }
}

/**
 * Pure-JS streaming ISO-BMFF (MP4/MOV/M4V) demuxer over ChunkedFileReader.
 * Handles >4 GB mdat boxes (size===1 largesize) and 64-bit co64 chunk offsets.
 */
export class Mp4Demuxer {
  constructor(reader) {
    this.reader = reader;
    this.container = 'mp4';
    this.durationSec = 0;
    this.movieTimescale = 1000;
    this.videoTracks = [];
    this.audioTracks = [];
    this.selectedVideoTrack = null;
    this.selectedAudioTrack = null;
    this._videoCursor = null;
    this._audioCursor = null;
  }

  async _readBoxHeader(limit) {
    const start = this.reader.position;
    if (start + 8 > limit) return null;
    const hdr = await this.reader.readBytes(8);
    if (hdr.length < 8) return null;
    let size = readUint32BE(hdr, 0);
    const type = readFourCC(hdr, 4);
    let headerSize = 8;

    if (size === 1) {
      if (start + 16 > limit) return null;
      size = await this.reader.readUint64BE();
      headerSize = 16;
    } else if (size === 0) {
      size = limit - start;
    }

    const end = Math.min(limit, start + size);
    return {
      type,
      start,
      dataStart: start + headerSize,
      end,
      size: end - start,
    };
  }

  async open() {
    this.reader.seek(0);
    let foundMoov = false;

    while (this.reader.position < this.reader.size) {
      const box = await this._readBoxHeader(this.reader.size);
      if (!box || box.size < 8) break;

      if (box.type === 'ftyp') {
        const len = Math.min(16, box.end - box.dataStart);
        if (len >= 4) {
          const buf = await this.reader.readBytes(len);
          const brand = readFourCC(buf, 0).trim();
          if (brand === 'qt') this.container = 'mov';
        }
      } else if (box.type === 'moov') {
        const moovLen = box.end - box.dataStart;
        const moovBuf = await this.reader.readBytes(moovLen);
        this._parseMoov(moovBuf, 0, moovBuf.length);
        foundMoov = true;
      }
      // Skip mdat and other top-level boxes in O(1) without reading media bytes
      this.reader.seek(box.end);
    }

    if (!foundMoov || (this.videoTracks.length === 0 && this.audioTracks.length === 0)) {
      throw new Error('No playable tracks found in MP4/MOV file (moov atom missing or empty)');
    }

    this.selectedVideoTrack =
      this.videoTracks.find((t) => t.codecId === 'hvc1' || t.codecId === 'hev1') ||
      this.videoTracks[0] ||
      null;
    this.selectedAudioTrack = this.audioTracks[0] || null;

    this._videoCursor = this.selectedVideoTrack ? new Mp4TrackCursor(this.selectedVideoTrack) : null;
    this._audioCursor = this.selectedAudioTrack ? new Mp4TrackCursor(this.selectedAudioTrack) : null;

    return this.getMetadata();
  }

  _iterSubBoxes(buf, start, end, callback) {
    let pos = start;
    while (pos + 8 <= end) {
      let size = readUint32BE(buf, pos);
      const type = readFourCC(buf, pos + 4);
      let hdrLen = 8;
      if (size === 1 && pos + 16 <= end) {
        size = readUint64BE(buf, pos + 8);
        hdrLen = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < hdrLen) break;
      const boxEnd = Math.min(end, pos + size);
      callback(type, pos + hdrLen, boxEnd);
      pos = boxEnd;
    }
  }

  _parseMoov(buf, start, end) {
    this._iterSubBoxes(buf, start, end, (type, s, e) => {
      if (type === 'mvhd') {
        const version = buf[s];
        if (version === 1 && s + 32 <= e) {
          this.movieTimescale = readUint32BE(buf, s + 20) || 1000;
          const dur = readUint64BE(buf, s + 24);
          this.durationSec = dur / this.movieTimescale;
        } else if (s + 20 <= e) {
          this.movieTimescale = readUint32BE(buf, s + 12) || 1000;
          const dur = readUint32BE(buf, s + 16);
          this.durationSec = dur / this.movieTimescale;
        }
      } else if (type === 'trak') {
        const track = this._parseTrak(buf, s, e);
        if (track && track.sampleCount > 0) {
          if (track.type === 'video') this.videoTracks.push(track);
          else if (track.type === 'audio') this.audioTracks.push(track);
        }
      }
    });
  }

  _parseTrak(buf, start, end) {
    const track = {
      trackNumber: 0,
      type: 'other',
      timescale: 1000,
      durationTicks: 0,
      codecId: '',
      codec: '',
      codecCandidates: [],
      description: undefined,
      nalLengthSize: 4,
      width: 0,
      height: 0,
      displayWidth: 0,
      displayHeight: 0,
      sampleRate: 48000,
      channels: 2,
      bitDepth: 16,
      isRawPcm: false,
      language: 'und',
      name: '',
      flagDefault: true,
      stts: { counts: new Uint32Array(0), deltas: new Uint32Array(0) },
      ctts: null,
      stsc: { firstChunks: new Uint32Array(0), samplesPerChunk: new Uint32Array(0) },
      sampleCount: 0,
      defaultSampleSize: 0,
      sampleSizes: null,
      chunkOffsets: new Float64Array(0),
      stss: null,
      getSampleSize(idx) {
        return this.defaultSampleSize > 0 ? this.defaultSampleSize : (this.sampleSizes ? this.sampleSizes[idx] : 0);
      },
      getSampleTimeSec(idx) {
        // Used during seek binary search
        let rem = idx;
        let dts = 0;
        for (let i = 0; i < this.stts.counts.length; i++) {
          const cnt = this.stts.counts[i];
          const delta = this.stts.deltas[i];
          if (rem < cnt) {
            dts += rem * delta;
            break;
          }
          dts += cnt * delta;
          rem -= cnt;
        }
        return dts / (this.timescale || 1000);
      },
    };

    this._iterSubBoxes(buf, start, end, (type, s, e) => {
      if (type === 'tkhd') {
        const version = buf[s];
        if (version === 1 && s + 92 <= e) {
          track.trackNumber = readUint32BE(buf, s + 20);
          track.displayWidth = Math.round(readUint32BE(buf, e - 8) / 65536);
          track.displayHeight = Math.round(readUint32BE(buf, e - 4) / 65536);
        } else if (s + 80 <= e) {
          track.trackNumber = readUint32BE(buf, s + 12);
          track.displayWidth = Math.round(readUint32BE(buf, e - 8) / 65536);
          track.displayHeight = Math.round(readUint32BE(buf, e - 4) / 65536);
        }
      } else if (type === 'mdia') {
        this._parseMdia(buf, s, e, track);
      }
    });

    if (track.durationTicks > 0 && track.timescale > 0 && this.durationSec <= 0) {
      this.durationSec = track.durationTicks / track.timescale;
    }

    return track;
  }

  _parseMdia(buf, start, end, track) {
    this._iterSubBoxes(buf, start, end, (type, s, e) => {
      if (type === 'mdhd') {
        const version = buf[s];
        if (version === 1 && s + 32 <= e) {
          track.timescale = readUint32BE(buf, s + 20) || 1000;
          track.durationTicks = readUint64BE(buf, s + 24);
        } else if (s + 24 <= e) {
          track.timescale = readUint32BE(buf, s + 12) || 1000;
          track.durationTicks = readUint32BE(buf, s + 16);
        }
      } else if (type === 'hdlr') {
        if (s + 12 <= e) {
          const handler = readFourCC(buf, s + 8);
          if (handler === 'vide') track.type = 'video';
          else if (handler === 'soun') track.type = 'audio';
        }
      } else if (type === 'minf') {
        this._iterSubBoxes(buf, s, e, (mType, ms, me) => {
          if (mType === 'stbl') {
            this._parseStbl(buf, ms, me, track);
          }
        });
      }
    });
  }

  _parseStbl(buf, start, end, track) {
    this._iterSubBoxes(buf, start, end, (type, s, e) => {
      if (type === 'stsd') {
        this._parseStsd(buf, s, e, track);
      } else if (type === 'stts') {
        const count = readUint32BE(buf, s + 4);
        const counts = new Uint32Array(count);
        const deltas = new Uint32Array(count);
        let p = s + 8;
        for (let i = 0; i < count && p + 8 <= e; i++, p += 8) {
          counts[i] = readUint32BE(buf, p);
          deltas[i] = readUint32BE(buf, p + 4);
        }
        track.stts = { counts, deltas };
      } else if (type === 'ctts') {
        const version = buf[s];
        const count = readUint32BE(buf, s + 4);
        const counts = new Uint32Array(count);
        const offsets = new Int32Array(count);
        let p = s + 8;
        for (let i = 0; i < count && p + 8 <= e; i++, p += 8) {
          counts[i] = readUint32BE(buf, p);
          offsets[i] = version === 1 ? readInt32BE(buf, p + 4) : readUint32BE(buf, p + 4);
        }
        track.ctts = { counts, offsets };
      } else if (type === 'stsc') {
        const count = readUint32BE(buf, s + 4);
        const firstChunks = new Uint32Array(count);
        const samplesPerChunk = new Uint32Array(count);
        let p = s + 8;
        for (let i = 0; i < count && p + 12 <= e; i++, p += 12) {
          firstChunks[i] = readUint32BE(buf, p);
          samplesPerChunk[i] = readUint32BE(buf, p + 4);
        }
        track.stsc = { firstChunks, samplesPerChunk };
      } else if (type === 'stsz') {
        const defSize = readUint32BE(buf, s + 4);
        const count = readUint32BE(buf, s + 8);
        track.sampleCount = count;
        track.defaultSampleSize = defSize;
        if (defSize === 0) {
          const sizes = new Uint32Array(count);
          let p = s + 12;
          for (let i = 0; i < count && p + 4 <= e; i++, p += 4) {
            sizes[i] = readUint32BE(buf, p);
          }
          track.sampleSizes = sizes;
        }
      } else if (type === 'stco') {
        const count = readUint32BE(buf, s + 4);
        const offsets = new Float64Array(count);
        let p = s + 8;
        for (let i = 0; i < count && p + 4 <= e; i++, p += 4) {
          offsets[i] = readUint32BE(buf, p);
        }
        track.chunkOffsets = offsets;
      } else if (type === 'co64') {
        const count = readUint32BE(buf, s + 4);
        const offsets = new Float64Array(count);
        let p = s + 8;
        for (let i = 0; i < count && p + 8 <= e; i++, p += 8) {
          offsets[i] = readUint64BE(buf, p);
        }
        track.chunkOffsets = offsets;
      } else if (type === 'stss') {
        const count = readUint32BE(buf, s + 4);
        const sync = new Uint32Array(count);
        let p = s + 8;
        for (let i = 0; i < count && p + 4 <= e; i++, p += 4) {
          sync[i] = Math.max(0, readUint32BE(buf, p) - 1);
        }
        track.stss = sync;
      }
    });
  }

  _parseStsd(buf, start, end, track) {
    if (start + 8 > end) return;
    const entryCount = readUint32BE(buf, start + 4);
    if (entryCount === 0) return;

    // Parse first sample entry
    let pos = start + 8;
    if (pos + 8 > end) return;
    const entrySize = readUint32BE(buf, pos);
    const format = readFourCC(buf, pos + 4);
    const entryEnd = Math.min(end, pos + entrySize);
    track.codecId = format;

    if (track.type === 'video' && pos + 86 <= entryEnd) {
      track.width = readUint16BE(buf, pos + 32);
      track.height = readUint16BE(buf, pos + 34);
      if (!track.displayWidth) track.displayWidth = track.width;
      if (!track.displayHeight) track.displayHeight = track.height;

      this._iterSubBoxes(buf, pos + 86, entryEnd, (subType, ss, se) => {
        if (subType === 'hvcC') {
          const desc = buf.slice(ss, se);
          const cfg = parseHevcCodecConfig(desc);
          track.description = desc;
          track.nalLengthSize = cfg.nalLengthSize;
          track.codec = format === 'hev1' ? cfg.altCodec : cfg.codec;
          track.codecCandidates = [
            track.codec,
            format === 'hev1' ? cfg.codec : cfg.altCodec,
            'hvc1.1.6.L120.90',
            'hev1.1.6.L120.90',
          ];
        } else if (subType === 'avcC') {
          const desc = buf.slice(ss, se);
          const cfg = parseAvcCodecConfig(desc);
          track.description = desc;
          track.nalLengthSize = cfg.nalLengthSize;
          track.codec = cfg.codec;
          track.codecCandidates = [cfg.codec, 'avc1.640028'];
        } else if (subType === 'av1C') {
          const desc = buf.slice(ss, se);
          const cfg = parseAv1CodecConfig(desc);
          track.description = desc;
          track.codec = cfg.codec;
          track.codecCandidates = [cfg.codec, 'av01.0.04M.08'];
        }
      });

      if (!track.codec) {
        if (format === 'vp09') {
          track.codec = 'vp09.00.10.08';
          track.codecCandidates = ['vp09.00.10.08', 'vp9'];
        } else {
          track.codec = format;
          track.codecCandidates = [format];
        }
      }
    } else if (track.type === 'audio' && pos + 36 <= entryEnd) {
      track.channels = readUint16BE(buf, pos + 24) || 2;
      track.bitDepth = readUint16BE(buf, pos + 26) || 16;
      const srFixed = readUint32BE(buf, pos + 32);
      track.sampleRate = Math.round(srFixed / 65536) || 48000;

      // QuickTime Sound Sample Description v1 has 16 extra bytes before child boxes
      const version = readUint16BE(buf, pos + 16);
      const childStart = version === 1 ? pos + 52 : (version === 2 ? pos + 72 : pos + 36);

      if (childStart < entryEnd) {
        this._iterSubBoxes(buf, childStart, entryEnd, (subType, ss, se) => {
          if (subType === 'esds') {
            const asc = extractEsdsAudioSpecificConfig(buf.slice(ss, se));
            if (asc && asc.length >= 2) {
              track.description = asc;
            }
          } else if (subType === 'dOps') {
            track.description = buf.slice(ss, se);
          } else if (subType === 'dfLa') {
            track.description = buf.slice(ss, se);
          }
        });
      }

      if (format === 'mp4a') {
        track.codec = 'mp4a.40.2';
        if (!track.description) {
          track.description = buildAacAudioSpecificConfig(2, track.sampleRate, track.channels);
        }
      } else if (format === 'Opus' || format === 'opus') {
        track.codec = 'opus';
      } else if (format === 'fLaC') {
        track.codec = 'flac';
      } else if (format === 'ac-3') {
        track.codec = 'ac-3';
      } else if (format === 'ec-3') {
        track.codec = 'ec-3';
      } else {
        track.codec = format;
      }
    }
  }

  getMetadata() {
    const vt = this.selectedVideoTrack;
    return {
      container: this.container,
      fileSize: this.reader.size,
      durationSec: this.durationSec,
      hasCues: Boolean(vt && vt.stss && vt.stss.length > 0),
      videoTrack: vt
        ? {
            trackNumber: vt.trackNumber,
            codecId: vt.codecId,
            codec: vt.codec,
            codecCandidates: vt.codecCandidates,
            description: vt.description,
            nalLengthSize: vt.nalLengthSize,
            width: vt.width,
            height: vt.height,
            displayWidth: vt.displayWidth || vt.width,
            displayHeight: vt.displayHeight || vt.height,
            defaultDurationUs: 0,
          }
        : null,
      audioTracks: this.audioTracks.map((at) => ({
        trackNumber: at.trackNumber,
        codecId: at.codecId,
        codec: at.codec,
        description: at.description,
        sampleRate: at.sampleRate,
        channels: at.channels,
        bitDepth: at.bitDepth,
        isRawPcm: at.isRawPcm,
        flagDefault: at.flagDefault,
        language: at.language,
        name: at.name,
      })),
    };
  }

  async nextPacket() {
    const vInfo = this._videoCursor && this._videoCursor.hasMore ? this._videoCursor.peekSampleInfo() : null;
    const aInfo = this._audioCursor && this._audioCursor.hasMore ? this._audioCursor.peekSampleInfo() : null;

    if (!vInfo && !aInfo) return null;

    // Interleave by file byteOffset so reads stay sequential within ChunkedFileReader's 4 MB window
    const pickVideo = Boolean(vInfo && (!aInfo || vInfo.byteOffset <= aInfo.byteOffset));
    const cursor = pickVideo ? this._videoCursor : this._audioCursor;
    const info = pickVideo ? vInfo : aInfo;

    const data = await this.reader.readBytesAt(info.byteOffset, info.size);
    cursor.advance();

    return {
      type: pickVideo ? 'video' : 'audio',
      trackNumber: cursor.track.trackNumber,
      data,
      timestampUs: info.timestampUs,
      durationUs: info.durationUs,
      isKeyframe: info.isKeyframe,
      byteOffset: info.byteOffset,
    };
  }

  async seek(timeSec) {
    const clampedSec = Math.max(0, timeSec);
    let actualSeekSec = 0;

    if (this._videoCursor && this.selectedVideoTrack) {
      const vt = this.selectedVideoTrack;
      let targetSample = 0;

      if (vt.stss && vt.stss.length > 0) {
        // Binary search sync samples (keyframes)
        let lo = 0;
        let hi = vt.stss.length - 1;
        let bestIdx = 0;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const sIdx = vt.stss[mid];
          const t = vt.getSampleTimeSec(sIdx);
          if (t <= clampedSec) {
            bestIdx = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        targetSample = vt.stss[bestIdx];
        actualSeekSec = vt.getSampleTimeSec(targetSample);
      } else {
        // Binary search all samples if no stss box (all sync)
        let lo = 0;
        let hi = Math.max(0, vt.sampleCount - 1);
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (vt.getSampleTimeSec(mid) <= clampedSec) {
            targetSample = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        actualSeekSec = vt.getSampleTimeSec(targetSample);
      }

      this._videoCursor.seekToSample(targetSample);
    } else {
      actualSeekSec = clampedSec;
    }

    if (this._audioCursor && this.selectedAudioTrack) {
      const at = this.selectedAudioTrack;
      let lo = 0;
      let hi = Math.max(0, at.sampleCount - 1);
      let bestAudio = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (at.getSampleTimeSec(mid) <= actualSeekSec) {
          bestAudio = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      this._audioCursor.seekToSample(bestAudio);
    }

    return { seekTimeSec: actualSeekSec };
  }
}
