import {
  buildAacAudioSpecificConfig,
  isHevcKeyframeHvcc,
  parseAv1CodecConfig,
  parseAvcCodecConfig,
  parseHevcCodecConfig,
} from '../codec/codec-utils.js';

// EBML / Matroska Element IDs
const ID_EBML = 0x1a45dfa3;
const ID_DOCTYPE = 0x4282;
const ID_SEGMENT = 0x18538067;

const ID_SEEK_HEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEK_ID = 0x53ab;
const ID_SEEK_POSITION = 0x53ac;

const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;

const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_FLAG_DEFAULT = 0x88;
const ID_DEFAULT_DURATION = 0x23e383;
const ID_NAME = 0x536e;
const ID_LANGUAGE = 0x22b59c;
const ID_LANGUAGE_BCP47 = 0x22b59d;
const ID_CODEC_ID = 0x86;
const ID_CODEC_PRIVATE = 0x63a2;

const ID_VIDEO = 0xe0;
const ID_PIXEL_WIDTH = 0xb0;
const ID_PIXEL_HEIGHT = 0xba;
const ID_DISPLAY_WIDTH = 0x54b0;
const ID_DISPLAY_HEIGHT = 0x54ba;

const ID_AUDIO = 0xe1;
const ID_SAMPLING_FREQ = 0xb5;
const ID_OUTPUT_SAMPLING_FREQ = 0x78b5;
const ID_CHANNELS = 0x9f;
const ID_BIT_DEPTH = 0x6264;

const ID_CONTENT_ENCODINGS = 0x6d80;
const ID_CONTENT_ENCODING = 0x6240;
const ID_CONTENT_ENCODING_TYPE = 0x5033;
const ID_CONTENT_COMPRESSION = 0x5034;
const ID_CONTENT_COMP_ALGO = 0x4254;
const ID_CONTENT_COMP_SETTINGS = 0x4255;

const ID_CLUSTER = 0x1f43b675;
const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_CLUSTER_SILENT_TRACKS = 0x5854;
const ID_CLUSTER_POSITION = 0xa7;
const ID_CLUSTER_PREV_SIZE = 0xab;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_BLOCK_DURATION = 0x9b;
const ID_REFERENCE_BLOCK = 0xfb;

const ID_CUES = 0x1c53bb6b;
const ID_CUE_POINT = 0xbb;
const ID_CUE_TIME = 0xb3;
const ID_CUE_TRACK_POSITIONS = 0xb7;
const ID_CUE_TRACK = 0xf7;
const ID_CUE_CLUSTER_POSITION = 0xf1;
const ID_CUE_RELATIVE_POSITION = 0xf0;

const TRACK_TYPE_VIDEO = 1;
const TRACK_TYPE_AUDIO = 2;

function vintWidth(firstByte) {
  if (firstByte === 0) return 0;
  for (let i = 0; i < 8; i++) {
    if (firstByte & (0x80 >> i)) {
      return i + 1;
    }
  }
  return 0;
}

function readSyncVint(bytes, offset) {
  if (offset >= bytes.length) return { value: 0, length: 0 };
  const b0 = bytes[offset];
  const width = vintWidth(b0);
  if (width === 0 || offset + width > bytes.length) {
    return { value: 0, length: 0 };
  }
  const mask = (1 << (8 - width)) - 1;
  let value = b0 & mask;
  for (let i = 1; i < width; i++) {
    value = value * 256 + bytes[offset + i];
  }
  return { value, length: width };
}

function readSyncSignedVint(bytes, offset) {
  const { value, length } = readSyncVint(bytes, offset);
  if (length === 0) return { value: 0, length: 0 };
  const bias = Math.pow(2, 7 * length - 1) - 1;
  return { value: value - bias, length };
}

function bytesToUintBE(bytes) {
  let val = 0;
  for (let i = 0; i < bytes.length; i++) {
    val = val * 256 + bytes[i];
  }
  return val;
}

function bytesToFloatBE(bytes) {
  if (bytes.length === 4) {
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getFloat32(0, false);
  }
  if (bytes.length === 8) {
    return new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, false);
  }
  return 0;
}

function stripNulls(str) {
  return str.replace(/\0+$/g, '');
}

/**
 * Pure-JS streaming Matroska / WebM demuxer built on ChunkedFileReader.
 * Supports multi-GB / TB files via 64-bit safe offsets and bounded memory.
 */
export class MkvDemuxer {
  constructor(reader) {
    this.reader = reader;
    this.container = 'mkv';
    this.docType = 'matroska';
    this.segmentDataOffset = 0;
    this.segmentEndOffset = reader.size;
    this.firstClusterOffset = 0;
    this.timestampScale = 1000000; // ns per tick (default 1ms)
    this.durationSec = 0;

    this.tracksByNumber = new Map();
    this.videoTracks = [];
    this.audioTracks = [];
    this.selectedVideoTrack = null;
    this.cues = [];

    // Cluster streaming state
    this._inCluster = false;
    this._clusterEndOffset = 0;
    this._clusterTimestamp = 0;
    this._pendingPackets = [];
  }

  async _readElementId() {
    if (this.reader.position >= this.reader.size) return null;
    const b0 = await this.reader.readUint8();
    const width = vintWidth(b0);
    if (width === 0 || width > 4) {
      throw new Error(`Invalid EBML element ID byte 0x${b0.toString(16)} at ${this.reader.position - 1}`);
    }
    let id = b0;
    for (let i = 1; i < width; i++) {
      const b = await this.reader.readUint8();
      id = id * 256 + b;
    }
    return id;
  }

  async _readElementSize() {
    if (this.reader.position >= this.reader.size) return null;
    const b0 = await this.reader.readUint8();
    const width = vintWidth(b0);
    if (width === 0) {
      throw new Error(`Invalid EBML element size byte 0x${b0.toString(16)} at ${this.reader.position - 1}`);
    }
    const firstMask = (1 << (8 - width)) - 1;
    let val = b0 & firstMask;
    let allOnes = val === firstMask;

    for (let i = 1; i < width; i++) {
      const b = await this.reader.readUint8();
      if (b !== 0xff) allOnes = false;
      val = val * 256 + b;
    }
    return allOnes ? -1 : val;
  }

  async _readElementHeader() {
    const startOffset = this.reader.position;
    if (startOffset >= this.reader.size) return null;
    const id = await this._readElementId();
    if (id === null) return null;
    const size = await this._readElementSize();
    if (size === null) return null;
    return {
      id,
      size,
      startOffset,
      dataOffset: this.reader.position,
    };
  }

  async open() {
    this.reader.seek(0);

    // 1. Validate EBML Header
    const ebmlHdr = await this._readElementHeader();
    if (!ebmlHdr || ebmlHdr.id !== ID_EBML || ebmlHdr.size < 0) {
      throw new Error('Not a valid EBML / Matroska file');
    }
    const ebmlEnd = ebmlHdr.dataOffset + ebmlHdr.size;
    while (this.reader.position < ebmlEnd) {
      const el = await this._readElementHeader();
      if (!el || el.size < 0) break;
      if (el.id === ID_DOCTYPE) {
        const doc = stripNulls(await this.reader.readString(el.size));
        this.docType = doc || 'matroska';
        this.container = this.docType === 'webm' ? 'webm' : 'mkv';
      } else {
        this.reader.seek(el.dataOffset + el.size);
      }
    }
    this.reader.seek(ebmlEnd);

    // 2. Locate Segment
    let segmentHdr = null;
    while (this.reader.position < this.reader.size) {
      const el = await this._readElementHeader();
      if (!el) break;
      if (el.id === ID_SEGMENT) {
        segmentHdr = el;
        break;
      }
      if (el.size < 0) break;
      this.reader.seek(el.dataOffset + el.size);
    }

    if (!segmentHdr) {
      throw new Error('Matroska Segment element not found');
    }

    this.segmentDataOffset = segmentHdr.dataOffset;
    this.segmentEndOffset = segmentHdr.size < 0
      ? this.reader.size
      : Math.min(this.reader.size, segmentHdr.dataOffset + segmentHdr.size);

    // 3. Walk top-level Segment elements up to the first Cluster (O(1) on multi-GB files)
    const seekLocations = {
      info: [],
      tracks: [],
      cues: [],
      seekHeads: [],
    };
    const visitedSeekHeads = new Set();
    let parsedInfo = false;
    let parsedTracks = false;
    let parsedCues = false;

    this.reader.seek(this.segmentDataOffset);
    while (this.reader.position < this.segmentEndOffset) {
      const el = await this._readElementHeader();
      if (!el) break;

      if (el.id === ID_CLUSTER) {
        this.firstClusterOffset = el.startOffset;
        break;
      }

      if (el.size < 0) break;
      const elEnd = Math.min(this.segmentEndOffset, el.dataOffset + el.size);

      if (el.id === ID_SEEK_HEAD) {
        visitedSeekHeads.add(el.startOffset - this.segmentDataOffset);
        await this._parseSeekHead(elEnd, seekLocations);
      } else if (el.id === ID_INFO) {
        await this._parseInfo(elEnd);
        parsedInfo = true;
      } else if (el.id === ID_TRACKS) {
        await this._parseTracks(elEnd);
        parsedTracks = true;
      } else if (el.id === ID_CUES) {
        await this._parseCues(elEnd);
        parsedCues = true;
      }

      this.reader.seek(elEnd);
    }

    // 4. Follow chained SeekHeads if any
    while (seekLocations.seekHeads.length > 0) {
      const relPos = seekLocations.seekHeads.shift();
      if (visitedSeekHeads.has(relPos)) continue;
      visitedSeekHeads.add(relPos);
      const absPos = this.segmentDataOffset + relPos;
      if (absPos < this.segmentDataOffset || absPos >= this.segmentEndOffset) continue;
      this.reader.seek(absPos);
      const el = await this._readElementHeader();
      if (el && el.id === ID_SEEK_HEAD && el.size > 0) {
        await this._parseSeekHead(Math.min(this.segmentEndOffset, el.dataOffset + el.size), seekLocations);
      }
    }

    // 5. Jump directly to Info / Tracks / Cues discovered via SeekHead (even at end of 50 GB file)
    if (!parsedInfo && seekLocations.info.length > 0) {
      const absPos = this.segmentDataOffset + seekLocations.info[0];
      if (absPos < this.segmentEndOffset) {
        this.reader.seek(absPos);
        const el = await this._readElementHeader();
        if (el && el.id === ID_INFO && el.size > 0) {
          await this._parseInfo(Math.min(this.segmentEndOffset, el.dataOffset + el.size));
          parsedInfo = true;
        }
      }
    }

    if (!parsedTracks && seekLocations.tracks.length > 0) {
      const absPos = this.segmentDataOffset + seekLocations.tracks[0];
      if (absPos < this.segmentEndOffset) {
        this.reader.seek(absPos);
        const el = await this._readElementHeader();
        if (el && el.id === ID_TRACKS && el.size > 0) {
          await this._parseTracks(Math.min(this.segmentEndOffset, el.dataOffset + el.size));
          parsedTracks = true;
        }
      }
    }

    if (!parsedCues && seekLocations.cues.length > 0) {
      const absPos = this.segmentDataOffset + seekLocations.cues[0];
      if (absPos < this.segmentEndOffset) {
        this.reader.seek(absPos);
        const el = await this._readElementHeader();
        if (el && el.id === ID_CUES && el.size > 0) {
          await this._parseCues(Math.min(this.segmentEndOffset, el.dataOffset + el.size));
          parsedCues = true;
        }
      }
    }

    if (!parsedTracks || (this.videoTracks.length === 0 && this.audioTracks.length === 0)) {
      throw new Error('No playable video or audio tracks found in Matroska file');
    }

    this._finalizeTracksAndCues();

    // Position reader at the first Cluster for streaming playback
    if (this.firstClusterOffset > 0) {
      this.reader.seek(this.firstClusterOffset);
    } else if (this.cues.length > 0) {
      this.firstClusterOffset = this.cues[0].clusterOffset;
      this.reader.seek(this.firstClusterOffset);
    } else {
      this.firstClusterOffset = this.segmentDataOffset;
      this.reader.seek(this.segmentDataOffset);
    }

    return this.getMetadata();
  }

  async _parseSeekHead(endOffset, seekLocations) {
    while (this.reader.position < endOffset) {
      const el = await this._readElementHeader();
      if (!el || el.size < 0) break;
      const elEnd = Math.min(endOffset, el.dataOffset + el.size);

      if (el.id === ID_SEEK) {
        let targetId = 0;
        let targetPos = -1;
        while (this.reader.position < elEnd) {
          const sub = await this._readElementHeader();
          if (!sub || sub.size < 0) break;
          const subEnd = Math.min(elEnd, sub.dataOffset + sub.size);
          if (sub.id === ID_SEEK_ID) {
            targetId = await this.reader.readUintBE(sub.size);
          } else if (sub.id === ID_SEEK_POSITION) {
            targetPos = await this.reader.readUintBE(sub.size);
          }
          this.reader.seek(subEnd);
        }
        if (targetPos >= 0) {
          if (targetId === ID_INFO) seekLocations.info.push(targetPos);
          else if (targetId === ID_TRACKS) seekLocations.tracks.push(targetPos);
          else if (targetId === ID_CUES) seekLocations.cues.push(targetPos);
          else if (targetId === ID_SEEK_HEAD) seekLocations.seekHeads.push(targetPos);
        }
      }

      this.reader.seek(elEnd);
    }
  }

  async _parseInfo(endOffset) {
    let rawDuration = 0;
    while (this.reader.position < endOffset) {
      const el = await this._readElementHeader();
      if (!el || el.size < 0) break;
      const elEnd = Math.min(endOffset, el.dataOffset + el.size);

      if (el.id === ID_TIMECODE_SCALE) {
        const scale = await this.reader.readUintBE(el.size);
        if (scale > 0) this.timestampScale = scale;
      } else if (el.id === ID_DURATION) {
        const bytes = await this.reader.readBytes(el.size);
        rawDuration = bytesToFloatBE(bytes);
      }

      this.reader.seek(elEnd);
    }
    if (rawDuration > 0) {
      this.durationSec = (rawDuration * this.timestampScale) / 1e9;
    }
  }

  async _parseTracks(endOffset) {
    while (this.reader.position < endOffset) {
      const el = await this._readElementHeader();
      if (!el || el.size < 0) break;
      const elEnd = Math.min(endOffset, el.dataOffset + el.size);

      if (el.id === ID_TRACK_ENTRY) {
        const track = await this._parseTrackEntry(elEnd);
        if (track && track.trackNumber > 0) {
          this.tracksByNumber.set(track.trackNumber, track);
          if (track.trackType === TRACK_TYPE_VIDEO) {
            this.videoTracks.push(track);
          } else if (track.trackType === TRACK_TYPE_AUDIO) {
            this.audioTracks.push(track);
          }
        }
      }

      this.reader.seek(elEnd);
    }
  }

  async _parseTrackEntry(endOffset) {
    const track = {
      trackNumber: 0,
      trackType: 0,
      flagDefault: true,
      codecId: '',
      codecPrivate: null,
      defaultDurationNs: 0,
      language: 'und',
      name: '',
      width: 0,
      height: 0,
      displayWidth: 0,
      displayHeight: 0,
      sampleRate: 48000,
      channels: 2,
      bitDepth: 16,
      headerStripBytes: null,
    };

    while (this.reader.position < endOffset) {
      const el = await this._readElementHeader();
      if (!el || el.size < 0) break;
      const elEnd = Math.min(endOffset, el.dataOffset + el.size);

      switch (el.id) {
        case ID_TRACK_NUMBER:
          track.trackNumber = await this.reader.readUintBE(el.size);
          break;
        case ID_TRACK_TYPE:
          track.trackType = await this.reader.readUintBE(el.size);
          break;
        case ID_FLAG_DEFAULT:
          track.flagDefault = (await this.reader.readUintBE(el.size)) !== 0;
          break;
        case ID_DEFAULT_DURATION:
          track.defaultDurationNs = await this.reader.readUintBE(el.size);
          break;
        case ID_CODEC_ID:
          track.codecId = stripNulls(await this.reader.readString(el.size));
          break;
        case ID_CODEC_PRIVATE:
          track.codecPrivate = await this.reader.readBytes(el.size);
          break;
        case ID_LANGUAGE_BCP47:
        case ID_LANGUAGE:
          track.language = stripNulls(await this.reader.readString(el.size)) || 'und';
          break;
        case ID_NAME:
          track.name = stripNulls(await this.reader.readString(el.size));
          break;
        case ID_VIDEO:
          await this._parseVideoSettings(elEnd, track);
          break;
        case ID_AUDIO:
          await this._parseAudioSettings(elEnd, track);
          break;
        case ID_CONTENT_ENCODINGS:
          await this._parseContentEncodings(elEnd, track);
          break;
        default:
          break;
      }

      this.reader.seek(elEnd);
    }

    return track;
  }

  async _parseVideoSettings(endOffset, track) {
    while (this.reader.position < endOffset) {
      const el = await this._readElementHeader();
      if (!el || el.size < 0) break;
      const elEnd = Math.min(endOffset, el.dataOffset + el.size);
      if (el.id === ID_PIXEL_WIDTH) track.width = await this.reader.readUintBE(el.size);
      else if (el.id === ID_PIXEL_HEIGHT) track.height = await this.reader.readUintBE(el.size);
      else if (el.id === ID_DISPLAY_WIDTH) track.displayWidth = await this.reader.readUintBE(el.size);
      else if (el.id === ID_DISPLAY_HEIGHT) track.displayHeight = await this.reader.readUintBE(el.size);
      this.reader.seek(elEnd);
    }
  }

  async _parseAudioSettings(endOffset, track) {
    let outputFreq = 0;
    while (this.reader.position < endOffset) {
      const el = await this._readElementHeader();
      if (!el || el.size < 0) break;
      const elEnd = Math.min(endOffset, el.dataOffset + el.size);
      if (el.id === ID_SAMPLING_FREQ) {
        const bytes = await this.reader.readBytes(el.size);
        const f = bytesToFloatBE(bytes);
        if (f > 0) track.sampleRate = Math.round(f);
      } else if (el.id === ID_OUTPUT_SAMPLING_FREQ) {
        const bytes = await this.reader.readBytes(el.size);
        const f = bytesToFloatBE(bytes);
        if (f > 0) outputFreq = Math.round(f);
      } else if (el.id === ID_CHANNELS) {
        track.channels = await this.reader.readUintBE(el.size);
      } else if (el.id === ID_BIT_DEPTH) {
        track.bitDepth = await this.reader.readUintBE(el.size);
      }
      this.reader.seek(elEnd);
    }
    if (outputFreq > 0) track.sampleRate = outputFreq;
  }

  async _parseContentEncodings(endOffset, track) {
    while (this.reader.position < endOffset) {
      const el = await this._readElementHeader();
      if (!el || el.size < 0) break;
      const elEnd = Math.min(endOffset, el.dataOffset + el.size);
      if (el.id === ID_CONTENT_ENCODING) {
        let encodingType = 0;
        let compAlgo = 0;
        let compSettings = null;
        while (this.reader.position < elEnd) {
          const sub = await this._readElementHeader();
          if (!sub || sub.size < 0) break;
          const subEnd = Math.min(elEnd, sub.dataOffset + sub.size);
          if (sub.id === ID_CONTENT_ENCODING_TYPE) {
            encodingType = await this.reader.readUintBE(sub.size);
          } else if (sub.id === ID_CONTENT_COMPRESSION) {
            while (this.reader.position < subEnd) {
              const c = await this._readElementHeader();
              if (!c || c.size < 0) break;
              const cEnd = Math.min(subEnd, c.dataOffset + c.size);
              if (c.id === ID_CONTENT_COMP_ALGO) {
                compAlgo = await this.reader.readUintBE(c.size);
              } else if (c.id === ID_CONTENT_COMP_SETTINGS) {
                compSettings = await this.reader.readBytes(c.size);
              }
              this.reader.seek(cEnd);
            }
          }
          this.reader.seek(subEnd);
        }
        // Algo 3 = header stripping compression
        if (encodingType === 0 && compAlgo === 3 && compSettings && compSettings.length > 0) {
          track.headerStripBytes = compSettings;
        }
      }
      this.reader.seek(elEnd);
    }
  }

  async _parseCues(endOffset) {
    while (this.reader.position < endOffset) {
      const el = await this._readElementHeader();
      if (!el || el.size < 0) break;
      const elEnd = Math.min(endOffset, el.dataOffset + el.size);

      if (el.id === ID_CUE_POINT) {
        let cueTime = 0;
        const positions = [];
        while (this.reader.position < elEnd) {
          const sub = await this._readElementHeader();
          if (!sub || sub.size < 0) break;
          const subEnd = Math.min(elEnd, sub.dataOffset + sub.size);
          if (sub.id === ID_CUE_TIME) {
            cueTime = await this.reader.readUintBE(sub.size);
          } else if (sub.id === ID_CUE_TRACK_POSITIONS) {
            let cueTrack = 0;
            let clusterPos = -1;
            let relativePos = -1;
            while (this.reader.position < subEnd) {
              const posEl = await this._readElementHeader();
              if (!posEl || posEl.size < 0) break;
              const posElEnd = Math.min(subEnd, posEl.dataOffset + posEl.size);
              if (posEl.id === ID_CUE_TRACK) {
                cueTrack = await this.reader.readUintBE(posEl.size);
              } else if (posEl.id === ID_CUE_CLUSTER_POSITION) {
                clusterPos = await this.reader.readUintBE(posEl.size);
              } else if (posEl.id === ID_CUE_RELATIVE_POSITION) {
                relativePos = await this.reader.readUintBE(posEl.size);
              }
              this.reader.seek(posElEnd);
            }
            if (clusterPos >= 0) {
              positions.push({ cueTrack, clusterPos, relativePos });
            }
          }
          this.reader.seek(subEnd);
        }

        const timeSec = (cueTime * this.timestampScale) / 1e9;
        for (const p of positions) {
          this.cues.push({
            timeSec,
            cueTrack: p.cueTrack,
            clusterOffset: this.segmentDataOffset + p.clusterPos,
            relativePosition: p.relativePos,
          });
        }
      }

      this.reader.seek(elEnd);
    }
  }

  _finalizeTracksAndCues() {
    for (const vt of this.videoTracks) {
      this._enrichVideoTrack(vt);
    }
    for (const at of this.audioTracks) {
      this._enrichAudioTrack(at);
    }

    if (this.videoTracks.length > 0) {
      // Prefer default HEVC/AVC/VP9/AV1 track
      this.selectedVideoTrack =
        this.videoTracks.find((t) => t.flagDefault && t.codecId === 'V_MPEGH/ISO/HEVC') ||
        this.videoTracks.find((t) => t.codecId === 'V_MPEGH/ISO/HEVC') ||
        this.videoTracks.find((t) => t.flagDefault) ||
        this.videoTracks[0];
    }

    if (this.cues.length > 0) {
      if (this.selectedVideoTrack) {
        const videoCues = this.cues.filter((c) => c.cueTrack === this.selectedVideoTrack.trackNumber);
        if (videoCues.length > 0) {
          this.cues = videoCues;
        }
      }
      this.cues.sort((a, b) => a.timeSec - b.timeSec);
      if (this.durationSec <= 0) {
        this.durationSec = this.cues[this.cues.length - 1].timeSec;
      }
    }
  }

  _enrichVideoTrack(track) {
    track.nalLengthSize = 4;
    track.codecCandidates = [];
    track.description = track.codecPrivate || undefined;

    switch (track.codecId) {
      case 'V_MPEGH/ISO/HEVC': {
        const cfg = parseHevcCodecConfig(track.codecPrivate);
        track.codec = cfg.codec;
        track.nalLengthSize = cfg.nalLengthSize;
        track.bitDepthLuma = cfg.bitDepthLuma;
        track.codecCandidates = [
          cfg.codec,
          cfg.altCodec,
          'hvc1.1.6.L120.90',
          'hev1.1.6.L120.90',
          'hvc1.2.4.L150.B0',
        ];
        break;
      }
      case 'V_MPEG4/ISO/AVC': {
        const cfg = parseAvcCodecConfig(track.codecPrivate);
        track.codec = cfg.codec;
        track.nalLengthSize = cfg.nalLengthSize;
        track.codecCandidates = [cfg.codec, 'avc1.640028', 'avc1.4D401F'];
        break;
      }
      case 'V_VP9':
        track.codec = 'vp09.00.10.08';
        track.codecCandidates = ['vp09.00.10.08', 'vp09.00.41.08', 'vp9'];
        break;
      case 'V_VP8':
        track.codec = 'vp8';
        track.codecCandidates = ['vp8'];
        break;
      case 'V_AV1': {
        const cfg = parseAv1CodecConfig(track.codecPrivate);
        track.codec = cfg.codec;
        track.codecCandidates = [cfg.codec, 'av01.0.04M.08', 'av01.0.08M.08'];
        break;
      }
      default:
        track.codec = track.codecId;
        track.codecCandidates = [track.codecId];
        break;
    }
  }

  _enrichAudioTrack(track) {
    track.isRawPcm = false;
    track.pcmBigEndian = false;
    track.description = track.codecPrivate || undefined;
    track.codecCandidates = [];

    if (track.codecId.startsWith('A_AAC')) {
      let aot = track.codecId.includes('SBR') ? 5 : 2;
      if (track.codecPrivate && track.codecPrivate.length >= 2) {
        const rawAot = (track.codecPrivate[0] >> 3) & 0x1f;
        if (rawAot === 31 && track.codecPrivate.length >= 3) {
          aot = 32 + (((track.codecPrivate[0] & 0x07) << 3) | ((track.codecPrivate[1] >> 5) & 0x07));
        } else if (rawAot > 0) {
          aot = rawAot;
        }
      } else {
        track.description = buildAacAudioSpecificConfig(aot, track.sampleRate, track.channels);
      }
      track.codec = `mp4a.40.${aot}`;
      track.codecCandidates = [track.codec, 'mp4a.40.2', 'mp4a.40.5'];
    } else if (track.codecId === 'A_OPUS') {
      track.codec = 'opus';
      // WebCodecs Opus requires 48000 Hz sampleRate in config
      track.sampleRate = 48000;
      track.codecCandidates = ['opus'];
    } else if (track.codecId === 'A_VORBIS') {
      track.codec = 'vorbis';
      track.codecCandidates = ['vorbis'];
    } else if (track.codecId === 'A_FLAC') {
      track.codec = 'flac';
      track.codecCandidates = ['flac'];
    } else if (track.codecId === 'A_MPEG/L3' || track.codecId === 'A_MPEG/L2') {
      track.codec = 'mp3';
      // Chrome AudioDecoder rejects non-empty description for MP3
      track.description = undefined;
      track.codecCandidates = ['mp3'];
    } else if (track.codecId === 'A_AC3') {
      track.codec = 'ac-3';
      track.codecCandidates = ['ac-3'];
    } else if (track.codecId === 'A_EAC3') {
      track.codec = 'ec-3';
      track.codecCandidates = ['ec-3'];
    } else if (track.codecId.startsWith('A_DTS')) {
      track.codec = 'dts';
      track.codecCandidates = ['dts'];
    } else if (track.codecId === 'A_PCM/INT/LIT' || track.codecId === 'A_PCM/FLOAT/IEEE') {
      track.codec = track.codecId === 'A_PCM/FLOAT/IEEE' ? 'pcm-f32le' : `pcm-s${track.bitDepth || 16}le`;
      track.isRawPcm = true;
    } else if (track.codecId === 'A_PCM/INT/BIG') {
      track.codec = `pcm-s${track.bitDepth || 16}be`;
      track.isRawPcm = true;
      track.pcmBigEndian = true;
    } else {
      track.codec = track.codecId;
      track.codecCandidates = [track.codecId];
    }
  }

  getMetadata() {
    const vt = this.selectedVideoTrack;
    return {
      container: this.container,
      fileSize: this.reader.size,
      durationSec: this.durationSec,
      hasCues: this.cues.length > 0,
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
            defaultDurationUs: vt.defaultDurationNs ? Math.round(vt.defaultDurationNs / 1000) : 0,
          }
        : null,
      audioTracks: this.audioTracks.map((at) => ({
        trackNumber: at.trackNumber,
        codecId: at.codecId,
        codec: at.codec,
        codecCandidates: at.codecCandidates,
        description: at.description,
        sampleRate: at.sampleRate,
        channels: at.channels,
        bitDepth: at.bitDepth,
        isRawPcm: at.isRawPcm,
        pcmBigEndian: at.pcmBigEndian,
        flagDefault: at.flagDefault,
        language: at.language,
        name: at.name,
      })),
    };
  }

  async nextPacket() {
    if (this._pendingPackets.length > 0) {
      return this._pendingPackets.shift();
    }

    while (this.reader.position < this.segmentEndOffset) {
      if (!this._inCluster || this.reader.position >= this._clusterEndOffset) {
        this._inCluster = false;
        const el = await this._readElementHeader();
        if (!el) return null;

        if (el.id === ID_CLUSTER) {
          this._inCluster = true;
          this._clusterEndOffset =
            el.size < 0
              ? this.segmentEndOffset
              : Math.min(this.segmentEndOffset, el.dataOffset + el.size);
          this._clusterTimestamp = 0;
        } else {
          if (el.size < 0) return null;
          this.reader.seek(Math.min(this.segmentEndOffset, el.dataOffset + el.size));
        }
        continue;
      }

      const el = await this._readElementHeader();
      if (!el) return null;

      if (el.id === ID_CLUSTER) {
        // Encountered next cluster when previous cluster had unknown size
        this._clusterEndOffset =
          el.size < 0
            ? this.segmentEndOffset
            : Math.min(this.segmentEndOffset, el.dataOffset + el.size);
        this._clusterTimestamp = 0;
        continue;
      }

      if (el.size < 0) {
        this._inCluster = false;
        return null;
      }
      const elEnd = Math.min(this._clusterEndOffset, el.dataOffset + el.size);

      if (el.id === ID_CLUSTER_TIMESTAMP) {
        this._clusterTimestamp = await this.reader.readUintBE(el.size);
        this.reader.seek(elEnd);
      } else if (el.id === ID_SIMPLE_BLOCK) {
        const raw = await this.reader.readBytes(el.size);
        this.reader.seek(elEnd);
        this._unpackBlock(raw, null, null, el.startOffset);
        if (this._pendingPackets.length > 0) {
          return this._pendingPackets.shift();
        }
      } else if (el.id === ID_BLOCK_GROUP) {
        let blockRaw = null;
        let blockDurationTicks = null;
        let hasReferenceBlock = false;
        while (this.reader.position < elEnd) {
          const sub = await this._readElementHeader();
          if (!sub || sub.size < 0) break;
          const subEnd = Math.min(elEnd, sub.dataOffset + sub.size);
          if (sub.id === ID_BLOCK) {
            blockRaw = await this.reader.readBytes(sub.size);
          } else if (sub.id === ID_BLOCK_DURATION) {
            blockDurationTicks = await this.reader.readUintBE(sub.size);
          } else if (sub.id === ID_REFERENCE_BLOCK) {
            hasReferenceBlock = true;
          }
          this.reader.seek(subEnd);
        }
        this.reader.seek(elEnd);
        if (blockRaw) {
          this._unpackBlock(blockRaw, !hasReferenceBlock, blockDurationTicks, el.startOffset);
          if (this._pendingPackets.length > 0) {
            return this._pendingPackets.shift();
          }
        }
      } else {
        this.reader.seek(elEnd);
      }
    }

    return null;
  }

  _unpackBlock(raw, groupKeyframeFlag, blockDurationTicks, byteOffset) {
    if (!raw || raw.length < 4) return;
    const { value: trackNumber, length: vintLen } = readSyncVint(raw, 0);
    if (vintLen === 0 || vintLen + 3 > raw.length) return;

    const track = this.tracksByNumber.get(trackNumber);
    if (!track) return;
    if (track.trackType !== TRACK_TYPE_VIDEO && track.trackType !== TRACK_TYPE_AUDIO) return;
    if (this.selectedVideoTrack && track.trackType === TRACK_TYPE_VIDEO && track.trackNumber !== this.selectedVideoTrack.trackNumber) {
      return;
    }

    const relTsU16 = raw[vintLen] * 256 + raw[vintLen + 1];
    const relTs = relTsU16 >= 0x8000 ? relTsU16 - 0x10000 : relTsU16;
    const flags = raw[vintLen + 2];
    const lacing = (flags >> 1) & 0x03;

    let pos = vintLen + 3;
    let frames = [];

    if (lacing === 0) {
      frames = [raw.subarray(pos)];
    } else {
      if (pos >= raw.length) return;
      const numFrames = raw[pos] + 1;
      pos += 1;
      const sizes = new Array(numFrames);

      if (lacing === 1) {
        // Xiph lacing
        let totalSized = 0;
        for (let i = 0; i < numFrames - 1; i++) {
          let sz = 0;
          while (pos < raw.length) {
            const b = raw[pos++];
            sz += b;
            if (b !== 255) break;
          }
          sizes[i] = sz;
          totalSized += sz;
        }
        sizes[numFrames - 1] = Math.max(0, raw.length - pos - totalSized);
      } else if (lacing === 2) {
        // Fixed-size lacing
        const remaining = raw.length - pos;
        const frameSize = Math.floor(remaining / numFrames);
        for (let i = 0; i < numFrames; i++) {
          sizes[i] = frameSize;
        }
      } else if (lacing === 3) {
        // EBML lacing
        const first = readSyncVint(raw, pos);
        if (first.length === 0) return;
        pos += first.length;
        let prevSize = first.value;
        sizes[0] = prevSize;
        let totalSized = prevSize;

        for (let i = 1; i < numFrames - 1; i++) {
          const delta = readSyncSignedVint(raw, pos);
          if (delta.length === 0) return;
          pos += delta.length;
          prevSize += delta.value;
          sizes[i] = Math.max(0, prevSize);
          totalSized += sizes[i];
        }
        sizes[numFrames - 1] = Math.max(0, raw.length - pos - totalSized);
      }

      for (let i = 0; i < numFrames; i++) {
        const end = Math.min(raw.length, pos + sizes[i]);
        frames.push(raw.subarray(pos, end));
        pos = end;
      }
    }

    const baseTicks = this._clusterTimestamp + relTs;
    const baseUs = Math.max(0, Math.round((baseTicks * this.timestampScale) / 1000));
    const defaultDurUs = track.defaultDurationNs ? Math.round(track.defaultDurationNs / 1000) : 0;
    const totalDurUs =
      blockDurationTicks !== null
        ? Math.round((blockDurationTicks * this.timestampScale) / 1000)
        : defaultDurUs * frames.length;
    let perFrameUs =
      frames.length > 0 && totalDurUs > 0
        ? Math.round(totalDurUs / frames.length)
        : defaultDurUs;

    if (perFrameUs === 0 && track.trackType === TRACK_TYPE_AUDIO && frames.length > 1) {
      const sr = track.sampleRate || 48000;
      if (track.codecId.startsWith('A_AAC')) {
        perFrameUs = Math.round((1024 * 1e6) / sr);
      } else if (track.codecId === 'A_OPUS') {
        perFrameUs = 20000;
      } else if (track.codecId === 'A_MPEG/L3' || track.codecId === 'A_MPEG/L2') {
        perFrameUs = Math.round((1152 * 1e6) / sr);
      }
    }

    const headerStrip = track.headerStripBytes;
    const containerKeyframe = groupKeyframeFlag !== null
      ? groupKeyframeFlag
      : (flags & 0x80) !== 0;
    const type = track.trackType === TRACK_TYPE_VIDEO ? 'video' : 'audio';

    for (let i = 0; i < frames.length; i++) {
      let data = frames[i];
      if (headerStrip && headerStrip.length > 0) {
        const merged = new Uint8Array(headerStrip.length + data.length);
        merged.set(headerStrip, 0);
        merged.set(data, headerStrip.length);
        data = merged;
      } else {
        // Copy out of raw buffer so raw can be GC'd cleanly
        data = new Uint8Array(data);
      }

      let isKeyframe = i === 0 ? containerKeyframe : false;
      if (type === 'video' && !isKeyframe && track.codecId === 'V_MPEGH/ISO/HEVC') {
        isKeyframe = isHevcKeyframeHvcc(data, track.nalLengthSize || 4);
      }

      this._pendingPackets.push({
        type,
        trackNumber: track.trackNumber,
        data,
        timestampUs: baseUs + i * perFrameUs,
        durationUs: perFrameUs,
        isKeyframe,
        byteOffset,
      });
    }
  }

  async seek(timeSec) {
    const clampedSec = Math.max(0, timeSec);
    this._pendingPackets = [];
    this._inCluster = false;
    this._clusterEndOffset = 0;

    if (this.cues.length > 0) {
      let lo = 0;
      let hi = this.cues.length - 1;
      let best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (this.cues[mid].timeSec <= clampedSec) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      const cue = this.cues[best];
      this.reader.seek(cue.clusterOffset);

      if (cue.relativePosition > 0) {
        try {
          const clusterHdr = await this._readElementHeader();
          if (clusterHdr && clusterHdr.id === ID_CLUSTER) {
            const clusterEnd =
              clusterHdr.size < 0
                ? this.segmentEndOffset
                : Math.min(this.segmentEndOffset, clusterHdr.dataOffset + clusterHdr.size);
            const targetPos = clusterHdr.dataOffset + cue.relativePosition;

            if (targetPos < clusterEnd) {
              let foundTimestamp = false;
              let clusterTs = 0;
              let safety = 0;
              while (this.reader.position < clusterEnd && safety < 6) {
                safety += 1;
                const el = await this._readElementHeader();
                if (!el || el.size < 0) break;
                if (el.id === ID_CLUSTER_TIMESTAMP) {
                  clusterTs = await this.reader.readUintBE(el.size);
                  foundTimestamp = true;
                  break;
                }
                if (el.id === ID_SIMPLE_BLOCK || el.id === ID_BLOCK_GROUP) {
                  break;
                }
                this.reader.seek(Math.min(clusterEnd, el.dataOffset + el.size));
              }

              if (foundTimestamp) {
                const peek = await this.reader.readBytesAt(targetPos, 1);
                if (peek.length === 1 && (peek[0] === ID_SIMPLE_BLOCK || peek[0] === ID_BLOCK_GROUP)) {
                  this._inCluster = true;
                  this._clusterEndOffset = clusterEnd;
                  this._clusterTimestamp = clusterTs;
                  this.reader.seek(targetPos);
                  return { seekTimeSec: cue.timeSec };
                }
              }
            }
          }
        } catch {
          // Fall back cleanly to cluster start below
        }
        this._inCluster = false;
        this._clusterEndOffset = 0;
        this.reader.seek(cue.clusterOffset);
      }

      return { seekTimeSec: cue.timeSec };
    }

    // Fallback for Cues-less MKV: byte-offset binary search + Cluster sync scan
    if (clampedSec <= 0.1 || this.durationSec <= 0) {
      this.reader.seek(this.firstClusterOffset);
      return { seekTimeSec: 0 };
    }

    let loByte = this.firstClusterOffset;
    let hiByte = this.segmentEndOffset;
    let bestOffset = this.firstClusterOffset;
    let bestTimeSec = 0;

    // Initial linear estimate
    const ratio = Math.min(0.99, clampedSec / this.durationSec);
    let probeByte = Math.max(
      this.firstClusterOffset,
      Math.floor(this.firstClusterOffset + (this.segmentEndOffset - this.firstClusterOffset) * ratio)
    );

    for (let iter = 0; iter < 5; iter++) {
      const clusterOffset = await this._scanForNextCluster(probeByte);
      if (clusterOffset < 0 || clusterOffset >= hiByte) {
        hiByte = probeByte;
        probeByte = Math.floor((loByte + hiByte) / 2);
        continue;
      }

      const peekTimeSec = await this._peekClusterTimeSec(clusterOffset);
      if (peekTimeSec < 0) {
        loByte = clusterOffset + 4;
        probeByte = Math.floor((loByte + hiByte) / 2);
        continue;
      }

      if (peekTimeSec <= clampedSec) {
        bestOffset = clusterOffset;
        bestTimeSec = peekTimeSec;
        if (clampedSec - peekTimeSec <= 3.0) break;
        loByte = clusterOffset + 4;
      } else {
        hiByte = clusterOffset;
      }
      if (hiByte - loByte < 256 * 1024) break;
      probeByte = Math.floor((loByte + hiByte) / 2);
    }

    this.reader.seek(bestOffset);
    return { seekTimeSec: bestTimeSec };
  }

  async _scanForNextCluster(startOffset, maxScanBytes = 32 * 1024 * 1024) {
    const stepSize = 256 * 1024;
    const scanStart = Math.max(this.firstClusterOffset, startOffset);
    const scanLimit = Math.min(this.segmentEndOffset - 8, scanStart + maxScanBytes);
    let pos = scanStart;

    while (pos < scanLimit) {
      const readLen = Math.min(stepSize + 16, this.segmentEndOffset - pos);
      const buf = await this.reader.readBytesAt(pos, readLen);
      if (buf.length < 8) break;

      for (let i = 0; i <= buf.length - 8; i++) {
        if (
          buf[i] === 0x1f &&
          buf[i + 1] === 0x43 &&
          buf[i + 2] === 0xb6 &&
          buf[i + 3] === 0x75
        ) {
          const candidateOffset = pos + i;
          const sizeByte = buf[i + 4];
          const w = vintWidth(sizeByte);
          if (w > 0 && i + 4 + w < buf.length) {
            const nextIdByte = buf[i + 4 + w];
            if (
              nextIdByte === ID_CLUSTER_TIMESTAMP ||
              nextIdByte === ID_CLUSTER_POSITION ||
              nextIdByte === ID_CLUSTER_PREV_SIZE ||
              nextIdByte === ID_SIMPLE_BLOCK ||
              nextIdByte === ID_BLOCK_GROUP ||
              nextIdByte === 0x58
            ) {
              return candidateOffset;
            }
          }
        }
      }

      pos += stepSize;
    }

    return -1;
  }

  async _peekClusterTimeSec(clusterOffset) {
    this.reader.seek(clusterOffset);
    const hdr = await this._readElementHeader();
    if (!hdr || hdr.id !== ID_CLUSTER) return -1;
    const clusterEnd =
      hdr.size < 0
        ? this.segmentEndOffset
        : Math.min(this.segmentEndOffset, hdr.dataOffset + hdr.size);

    for (let i = 0; i < 6 && this.reader.position < clusterEnd; i++) {
      const child = await this._readElementHeader();
      if (!child || child.size < 0) break;
      if (child.id === ID_CLUSTER_TIMESTAMP && child.size > 0 && child.size <= 8) {
        const ticks = await this.reader.readUintBE(child.size);
        return (ticks * this.timestampScale) / 1e9;
      }
      if (child.id === ID_SIMPLE_BLOCK || child.id === ID_BLOCK_GROUP) break;
      this.reader.seek(Math.min(clusterEnd, child.dataOffset + child.size));
    }
    return -1;
  }
}
