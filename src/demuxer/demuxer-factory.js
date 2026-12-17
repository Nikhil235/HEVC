import { MkvDemuxer } from './mkv-demuxer.js';
import { Mp4Demuxer } from './mp4-demuxer.js';
import { HevcRawDemuxer } from './hevc-raw-demuxer.js';

const MP4_BOX_TYPES = new Set(['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip', 'pnot']);

/**
 * Sniffs the container format from the first few bytes of a ChunkedFileReader
 * (plus filename extension hint) and returns the matching demuxer instance.
 */
export async function detectContainer(reader, filename = '') {
  const header = await reader.readBytesAt(0, 16);
  const ext = (filename.split('.').pop() || '').toLowerCase();

  // Matroska / WebM EBML magic: 1A 45 DF A3
  if (
    header.length >= 4 &&
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3
  ) {
    return ext === 'webm' ? 'webm' : 'mkv';
  }

  // ISO-BMFF (MP4 / MOV / M4V): 4-byte box size followed by FourCC
  if (header.length >= 8) {
    const fourcc = String.fromCharCode(header[4], header[5], header[6], header[7]);
    if (MP4_BOX_TYPES.has(fourcc)) {
      return ext === 'mov' ? 'mov' : 'mp4';
    }
  }

  // Annex-B raw HEVC bitstream start code
  if (
    header.length >= 4 &&
    header[0] === 0x00 &&
    header[1] === 0x00 &&
    (header[2] === 0x01 || (header[2] === 0x00 && header[3] === 0x01))
  ) {
    return 'hevc';
  }

  if (ext === 'mkv' || ext === 'webm') return ext;
  if (ext === 'mp4' || ext === 'mov' || ext === 'm4v') return ext;
  if (ext === 'hevc' || ext === 'h265' || ext === '265') return 'hevc';

  throw new Error(`Unsupported or unrecognized media container${filename ? `: ${filename}` : ''}`);
}

export async function createDemuxer(reader, filename = '') {
  const format = await detectContainer(reader, filename);
  if (format === 'mkv' || format === 'webm') {
    return new MkvDemuxer(reader);
  }
  if (format === 'mp4' || format === 'mov' || format === 'm4v') {
    return new Mp4Demuxer(reader);
  }
  if (format === 'hevc') {
    return new HevcRawDemuxer(reader);
  }
  throw new Error(`No demuxer available for format: ${format}`);
}
