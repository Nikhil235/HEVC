const textDecoder = new TextDecoder('utf-8');
const TWO_POW_32 = 4294967296;

/**
 * Abstract base implementing 64-bit-safe sequential & random-access binary readers
 * over a sliding chunk cache. Never loads the full file into memory.
 */
class BaseChunkedReader {
  constructor(totalSize, chunkSize = 4 * 1024 * 1024) {
    if (!Number.isFinite(totalSize) || totalSize < 0) {
      throw new RangeError(`Invalid reader size: ${totalSize}`);
    }
    this._size = totalSize;
    this._chunkSize = Math.max(4096, chunkSize);
    this._pos = 0;
    this._buf = null;
    this._bufStart = 0;
    this._bufEnd = 0;
  }

  get size() {
    return this._size;
  }

  get position() {
    return this._pos;
  }

  get eof() {
    return this._pos >= this._size;
  }

  /**
   * Subclasses implement _fetchSlice(start, end) -> Promise<Uint8Array>.
   */
  // eslint-disable-next-line no-unused-vars
  async _fetchSlice(start, end) {
    throw new Error('_fetchSlice must be implemented by subclass');
  }

  seek(offset) {
    if (!Number.isFinite(offset) || offset < 0 || offset > this._size) {
      throw new RangeError(`Seek offset out of bounds: ${offset} (size=${this._size})`);
    }
    this._pos = Math.floor(offset);
  }

  skip(n) {
    this.seek(this._pos + n);
  }

  async _ensureChunkAt(offset) {
    if (
      this._buf &&
      offset >= this._bufStart &&
      offset < this._bufEnd
    ) {
      return;
    }
    const start = Math.floor(offset);
    const end = Math.min(this._size, start + this._chunkSize);
    if (end <= start) {
      this._buf = new Uint8Array(0);
      this._bufStart = start;
      this._bufEnd = start;
      return;
    }
    const slice = await this._fetchSlice(start, end);
    this._buf = slice;
    this._bufStart = start;
    this._bufEnd = start + slice.byteLength;
  }

  async readBytes(length) {
    if (length <= 0) return new Uint8Array(0);
    const available = Math.max(0, this._size - this._pos);
    const toRead = Math.min(length, available);
    if (toRead === 0) return new Uint8Array(0);

    // Fast path: fits inside existing cached chunk
    if (
      this._buf &&
      this._pos >= this._bufStart &&
      this._pos + toRead <= this._bufEnd
    ) {
      const rel = this._pos - this._bufStart;
      const out = this._buf.slice(rel, rel + toRead);
      this._pos += toRead;
      return out;
    }

    // Large read larger than chunkSize: fetch directly in one slice without thrashing small cache
    if (toRead > this._chunkSize) {
      const out = await this._fetchSlice(this._pos, this._pos + toRead);
      this._pos += out.byteLength;
      return out;
    }

    const out = new Uint8Array(toRead);
    let written = 0;
    while (written < toRead) {
      await this._ensureChunkAt(this._pos);
      if (!this._buf || this._bufEnd <= this._pos) break;
      const rel = this._pos - this._bufStart;
      const availInBuf = this._bufEnd - this._pos;
      const take = Math.min(toRead - written, availInBuf);
      out.set(this._buf.subarray(rel, rel + take), written);
      this._pos += take;
      written += take;
    }

    return written === toRead ? out : out.subarray(0, written);
  }

  async readBytesAt(offset, length) {
    if (length <= 0) return new Uint8Array(0);
    if (offset < 0 || offset >= this._size) return new Uint8Array(0);
    const start = Math.floor(offset);
    const toRead = Math.min(length, this._size - start);
    if (toRead <= 0) return new Uint8Array(0);

    if (
      this._buf &&
      start >= this._bufStart &&
      start + toRead <= this._bufEnd
    ) {
      const rel = start - this._bufStart;
      return this._buf.slice(rel, rel + toRead);
    }

    if (toRead <= Math.floor(this._chunkSize / 2)) {
      await this._ensureChunkAt(start);
      if (
        this._buf &&
        start >= this._bufStart &&
        start + toRead <= this._bufEnd
      ) {
        const rel = start - this._bufStart;
        return this._buf.slice(rel, rel + toRead);
      }
    }

    return this._fetchSlice(start, start + toRead);
  }

  async peekBytes(length) {
    const savedPos = this._pos;
    const bytes = await this.readBytes(length);
    this._pos = savedPos;
    return bytes;
  }

  async readUint8() {
    if (this._pos >= this._size) {
      throw new RangeError('Unexpected EOF in readUint8');
    }
    if (this._buf && this._pos >= this._bufStart && this._pos < this._bufEnd) {
      const val = this._buf[this._pos - this._bufStart];
      this._pos += 1;
      return val;
    }
    await this._ensureChunkAt(this._pos);
    if (!this._buf || this._pos >= this._bufEnd) {
      throw new RangeError('Unexpected EOF in readUint8');
    }
    const val = this._buf[this._pos - this._bufStart];
    this._pos += 1;
    return val;
  }

  async readUint16BE() {
    const b = await this.readBytes(2);
    if (b.length < 2) throw new RangeError('Unexpected EOF in readUint16BE');
    return b[0] * 256 + b[1];
  }

  async readInt16BE() {
    const u = await this.readUint16BE();
    return u >= 0x8000 ? u - 0x10000 : u;
  }

  async readUint32BE() {
    const b = await this.readBytes(4);
    if (b.length < 4) throw new RangeError('Unexpected EOF in readUint32BE');
    return ((b[0] * 256 + b[1]) * 256 + b[2]) * 256 + b[3];
  }

  async readUint64BE() {
    const b = await this.readBytes(8);
    if (b.length < 8) throw new RangeError('Unexpected EOF in readUint64BE');
    const hi = ((b[0] * 256 + b[1]) * 256 + b[2]) * 256 + b[3];
    const lo = ((b[4] * 256 + b[5]) * 256 + b[6]) * 256 + b[7];
    return hi * TWO_POW_32 + lo;
  }

  async readUintBE(byteLen) {
    if (byteLen <= 0) return 0;
    if (byteLen > 8) throw new RangeError(`readUintBE supports up to 8 bytes, got ${byteLen}`);
    const b = await this.readBytes(byteLen);
    if (b.length < byteLen) throw new RangeError(`Unexpected EOF in readUintBE(${byteLen})`);
    let val = 0;
    for (let i = 0; i < byteLen; i++) {
      val = val * 256 + b[i];
    }
    return val;
  }

  async readFloat32BE() {
    const b = await this.readBytes(4);
    if (b.length < 4) throw new RangeError('Unexpected EOF in readFloat32BE');
    return new DataView(b.buffer, b.byteOffset, 4).getFloat32(0, false);
  }

  async readFloat64BE() {
    const b = await this.readBytes(8);
    if (b.length < 8) throw new RangeError('Unexpected EOF in readFloat64BE');
    return new DataView(b.buffer, b.byteOffset, 8).getFloat64(0, false);
  }

  async readString(length) {
    const b = await this.readBytes(length);
    return textDecoder.decode(b);
  }
}

/**
 * Chunked streaming reader over a browser File / Blob (or test sliceable object).
 * Supports multi-gigabyte / terabyte files with constant memory footprint.
 */
export class ChunkedFileReader extends BaseChunkedReader {
  constructor(file, chunkSize = 4 * 1024 * 1024) {
    if (!file || typeof file.size !== 'number' || typeof file.slice !== 'function') {
      throw new TypeError('ChunkedFileReader requires a File or Blob-like object with size and slice()');
    }
    super(file.size, chunkSize);
    this._file = file;
  }

  async _fetchSlice(start, end) {
    const blob = this._file.slice(start, end);
    const ab = await blob.arrayBuffer();
    return new Uint8Array(ab);
  }
}

/**
 * Chunked HTTP Range reader for remote URLs (e.g., opened via context menu).
 */
export class RemoteRangeReader extends BaseChunkedReader {
  constructor(url, totalSize, chunkSize = 4 * 1024 * 1024) {
    super(totalSize, chunkSize);
    this._url = url;
  }

  static async open(url, chunkSize = 4 * 1024 * 1024) {
    const probeResp = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
    });

    if (!probeResp.ok && probeResp.status !== 206) {
      throw new Error(`HTTP error ${probeResp.status} opening remote media`);
    }

    let totalSize = 0;
    const contentRange = probeResp.headers.get('content-range');
    if (contentRange) {
      const match = /\/(\d+)\s*$/i.exec(contentRange);
      if (match) {
        totalSize = Number(match[1]);
      }
    }

    if (!totalSize) {
      const contentLen = probeResp.headers.get('content-length');
      if (contentLen && probeResp.status === 200) {
        totalSize = Number(contentLen);
      } else {
        const headResp = await fetch(url, { method: 'HEAD' });
        const headLen = headResp.headers.get('content-length');
        if (headLen) totalSize = Number(headLen);
      }
    }

    // Cancel probe body if open
    if (probeResp.body && typeof probeResp.body.cancel === 'function') {
      probeResp.body.cancel().catch(() => {});
    }

    if (!Number.isFinite(totalSize) || totalSize <= 0) {
      throw new Error('Remote server does not expose Content-Range or Content-Length for Range streaming');
    }

    return new RemoteRangeReader(url, totalSize, chunkSize);
  }

  async _fetchSlice(start, end) {
    const inclusiveEnd = Math.max(start, end - 1);
    const resp = await fetch(this._url, {
      headers: { Range: `bytes=${start}-${inclusiveEnd}` },
    });
    if (!resp.ok && resp.status !== 206) {
      throw new Error(`HTTP Range request failed with status ${resp.status}`);
    }
    const ab = await resp.arrayBuffer();
    const bytes = new Uint8Array(ab);
    if (resp.status === 200 && bytes.byteLength > end - start) {
      // Server ignored Range header and sent full response; slice requested window
      return bytes.subarray(start, end);
    }
    return bytes;
  }
}
