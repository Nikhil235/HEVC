import { findSupportedVideoConfig } from '../codec/codec-utils.js';

const MAX_VIDEO_QUEUE_INFLIGHT = 10;
const HARD_MAX_VIDEO_INFLIGHT = 18;
const HARD_MAX_VIDEO_FRAMES = 48;
const HARD_MAX_AUDIO_BUFFERS = 120;
const MAX_AUDIO_DECODE_QUEUE = 24;
const MAX_PACKETS_PER_PUMP = 24;
const AUDIO_LOOKAHEAD_SEC = 1.4;

function convertAudioDataToAudioBuffer(audioCtx, audioData) {
  const numChannels = audioData.numberOfChannels;
  const numFrames = audioData.numberOfFrames;
  const sampleRate = audioData.sampleRate;
  const buffer = audioCtx.createBuffer(numChannels, numFrames, sampleRate);

  const fmt = audioData.format || 'f32-planar';

  if (fmt === 'f32-planar') {
    const plane = new Float32Array(numFrames);
    for (let ch = 0; ch < numChannels; ch++) {
      audioData.copyTo(plane, { planeIndex: ch });
      buffer.copyToChannel(plane, ch);
    }
    return buffer;
  }

  const isPlanar = fmt.endsWith('-planar');
  const baseFmt = fmt.replace('-planar', '');

  const readScale = (view, idx) => {
    switch (baseFmt) {
      case 'u8': return (view[idx] - 128) / 128;
      case 's16': return view[idx] / 32768;
      case 's32': return view[idx] / 2147483648;
      case 'f32':
      default:
        return view[idx];
    }
  };

  const makeArray = (len) => {
    switch (baseFmt) {
      case 'u8': return new Uint8Array(len);
      case 's16': return new Int16Array(len);
      case 's32': return new Int32Array(len);
      case 'f32':
      default:
        return new Float32Array(len);
    }
  };

  if (isPlanar) {
    const src = makeArray(numFrames);
    const dst = new Float32Array(numFrames);
    for (let ch = 0; ch < numChannels; ch++) {
      audioData.copyTo(src, { planeIndex: ch });
      for (let i = 0; i < numFrames; i++) {
        dst[i] = readScale(src, i);
      }
      buffer.copyToChannel(dst, ch);
    }
  } else {
    const src = makeArray(numFrames * numChannels);
    audioData.copyTo(src, { planeIndex: 0 });
    const chArrays = Array.from({ length: numChannels }, () => new Float32Array(numFrames));
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        chArrays[ch][i] = readScale(src, i * numChannels + ch);
      }
    }
    for (let ch = 0; ch < numChannels; ch++) {
      buffer.copyToChannel(chArrays[ch], ch);
    }
  }

  return buffer;
}

function rawPcmPacketToAudioBuffer(audioCtx, track, data) {
  const channels = Math.max(1, track.channels || 2);
  const sampleRate = track.sampleRate || 48000;
  const isFloat = track.codec === 'pcm-f32le';
  const bigEndian = Boolean(track.pcmBigEndian);
  const littleEndian = !bigEndian;
  const bytesPerSample = isFloat ? 4 : Math.max(1, Math.floor((track.bitDepth || 16) / 8));
  const frameBytes = bytesPerSample * channels;
  const numFrames = Math.floor(data.byteLength / frameBytes);
  if (numFrames <= 0) return null;

  const buffer = audioCtx.createBuffer(channels, numFrames, sampleRate);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const chArrays = Array.from({ length: channels }, () => new Float32Array(numFrames));

  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < channels; ch++) {
      const off = i * frameBytes + ch * bytesPerSample;
      let sample = 0;
      if (isFloat) {
        sample = dv.getFloat32(off, littleEndian);
      } else if (bytesPerSample === 2) {
        sample = dv.getInt16(off, littleEndian) / 32768;
      } else if (bytesPerSample === 3) {
        const b0 = bigEndian ? data[off + 2] : data[off];
        const b1 = data[off + 1];
        const b2 = bigEndian ? data[off] : data[off + 2];
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val |= ~0xffffff;
        sample = val / 8388608;
      } else if (bytesPerSample === 4) {
        sample = dv.getInt32(off, littleEndian) / 2147483648;
      } else {
        sample = (data[off] - 128) / 128;
      }
      chArrays[ch][i] = sample;
    }
  }

  for (let ch = 0; ch < channels; ch++) {
    buffer.copyToChannel(chArrays[ch], ch);
  }
  return buffer;
}

function stripAdtsHeaderIfNeeded(data) {
  if (data.length > 7 && data[0] === 0xff && (data[1] & 0xf6) === 0xf0) {
    const headerLen = (data[1] & 0x01) === 0 ? 9 : 7;
    if (data.length > headerLen) {
      return data.subarray(headerLen);
    }
  }
  return data;
}

/**
 * Hardware-accelerated WebCodecs + Web Audio streaming playback engine.
 */
export class WebCodecsEngine extends EventTarget {
  constructor(canvas, demuxer) {
    super();
    this.name = 'WebCodecs';
    this.canvas = canvas;
    this.ctx2d = canvas.getContext('2d', { alpha: false });
    this.demuxer = demuxer;
    this.metadata = null;

    this._videoConfig = null;
    this._audioTrack = null;
    this._audioConfig = null;
    this._videoDecoder = null;
    this._audioDecoder = null;

    this._audioCtx = null;
    this._gainNode = null;
    this._activeAudioSources = new Set();
    this._pendingAudioChunks = []; // { buffer, timestampSec, durationSec }
    this._audioScheduledUntilSec = 0;
    this._nextAudioCtxTime = 0;
    this._lastAudioOutEndSec = -1;

    this._videoFrames = []; // sorted by timestamp
    this._videoSawKeyframe = false;

    this._playing = false;
    this._ended = false;
    this._eofReached = false;
    this._destroyed = false;

    this._volume = 1;
    this._muted = false;
    this._playbackRate = 1;

    // Master clock anchoring
    this._anchorMediaSec = 0;
    this._anchorWallSec = 0;
    this._anchorUsesAudioCtx = false;

    // Serialized & coalesced seek state
    this._seekGen = 0;
    this._seeking = false;
    this._seekInProgress = false;
    this._seekTargetPending = null;
    this._seekResumeAfter = false;
    this._ignoringOutputs = false;

    // Fast-forward frame interceptor during seek
    this._seekFastForwardTargetUs = null;
    this._seekBestFrame = null;
    this._seekHitTarget = false;

    this._pumping = false;
    this._rafId = 0;
    this._lastTimeEmitMs = 0;
    this._lastStatsEmitMs = 0;

    this._droppedFrames = 0;
    this._decodedFrames = 0;
    this._lastByteOffset = 0;
    this._lastPresentedSec = 0;
  }

  _emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async open() {
    this.metadata = await this.demuxer.open();

    const vt = this.metadata.videoTrack;
    if (!vt) {
      throw new Error('No video track found in media file');
    }

    const baseVideoCfg = {
      codedWidth: vt.width || undefined,
      codedHeight: vt.height || undefined,
      description: vt.description,
    };

    const supportedVideoCfg = await findSupportedVideoConfig(
      vt.codecCandidates && vt.codecCandidates.length > 0 ? vt.codecCandidates : [vt.codec],
      baseVideoCfg
    );

    if (!supportedVideoCfg) {
      throw new Error(
        `Browser WebCodecs VideoDecoder does not support "${vt.codec}" (${vt.codecId}). ` +
        `Check chrome://gpu for HEVC hardware decoding support on your system.`
      );
    }

    this._videoConfig = supportedVideoCfg;

    await this._configureBestAudioTrack();

    this._ensureAudioContext();
    this._initDecoders();
    await this._prerollFirstFrame();

    this._emit('loadedmetadata', {
      durationSec: this.getDuration(),
      width: vt.displayWidth || vt.width,
      height: vt.displayHeight || vt.height,
      videoCodec: this._videoConfig.codec,
      audioCodec: this._audioTrack ? this._audioTrack.codec : 'none',
      container: this.metadata.container,
      fileSize: this.metadata.fileSize,
      audioTracks: this.getAudioTracks(),
    });

    this._startRenderLoop();
    return this.metadata;
  }

  async _configureBestAudioTrack(preferredTrackNumber = null) {
    const audioTracks = (this.metadata && this.metadata.audioTracks) || [];
    const ordered = preferredTrackNumber !== null
      ? [
          ...audioTracks.filter((t) => t.trackNumber === preferredTrackNumber),
          ...audioTracks.filter((t) => t.trackNumber !== preferredTrackNumber),
        ]
      : [...audioTracks];

    this._audioTrack = null;
    this._audioConfig = null;
    const unsupportedAudioCodecs = [];

    for (const at of ordered) {
      if (at.isRawPcm) {
        this._audioTrack = at;
        this._audioConfig = null;
        return true;
      }

      if (typeof AudioDecoder !== 'undefined' && typeof AudioDecoder.isConfigSupported === 'function') {
        const candidates = at.codecCandidates && at.codecCandidates.length > 0
          ? at.codecCandidates
          : [at.codec];
        const hasDesc = Boolean(at.description && at.description.byteLength > 0);
        const descOptions = hasDesc ? [at.description, undefined] : [undefined];

        let matched = false;
        for (const codec of candidates) {
          for (const description of descOptions) {
            const cfg = {
              codec,
              sampleRate: at.sampleRate || 48000,
              numberOfChannels: at.channels || 2,
              ...(description ? { description } : {}),
            };
            try {
              const res = await AudioDecoder.isConfigSupported(cfg);
              if (res && res.supported) {
                this._audioTrack = at;
                this._audioConfig = res.config || cfg;
                matched = true;
                break;
              }
            } catch {
              // Try next option
            }
          }
          if (matched) break;
        }
        if (matched) return true;
      }

      unsupportedAudioCodecs.push(at.codecId || at.codec);
    }

    if (audioTracks.length > 0) {
      this._emit('warning', {
        message: `Audio codec (${unsupportedAudioCodecs.join(', ')}) is not supported by browser AudioDecoder. Playing video without audio — click the engine pill to try Native mode.`,
      });
    }
    return false;
  }

  getAudioTracks() {
    const tracks = (this.metadata && this.metadata.audioTracks) || [];
    return tracks.map((at) => ({
      trackNumber: at.trackNumber,
      codec: at.codec,
      codecId: at.codecId,
      language: at.language || 'und',
      name: at.name || '',
      channels: at.channels || 2,
      sampleRate: at.sampleRate || 48000,
      selected: Boolean(this._audioTrack && this._audioTrack.trackNumber === at.trackNumber),
    }));
  }

  async selectAudioTrack(trackNumber) {
    if (this._destroyed) return false;
    const ok = await this._configureBestAudioTrack(trackNumber);
    if (!ok) return false;

    this._ensureAudioContext();
    this._stopScheduledAudio();
    this._pendingAudioChunks = [];
    this._lastAudioOutEndSec = -1;
    this._nextAudioCtxTime = 0;

    if (this._audioDecoder) {
      try {
        if (this._audioDecoder.state !== 'closed') this._audioDecoder.close();
      } catch {
        // ignore
      }
      this._audioDecoder = null;
    }

    if (this._audioTrack && !this._audioTrack.isRawPcm && this._audioConfig) {
      this._audioDecoder = this._createAudioDecoder();
      this._audioDecoder.configure(this._audioConfig);
    }

    await this.seek(this.getCurrentTime());
    this._emit('stats', this.getStats());
    return true;
  }

  _ensureAudioContext() {
    if (!this._audioTrack || this._audioCtx) return;
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) return;
    // Use default system output sampleRate; AudioBuffer handles resampling automatically
    this._audioCtx = new AudioCtx();
    this._gainNode = this._audioCtx.createGain();
    this._gainNode.gain.value = this._muted ? 0 : this._volume;
    this._gainNode.connect(this._audioCtx.destination);
    this._audioCtx.onstatechange = () => {
      if (!this._destroyed && this._audioCtx) {
        this._emit('audiostate', { state: this._audioCtx.state });
      }
    };
    this._emit('audiostate', { state: this._audioCtx.state });
  }

  async resumeAudio() {
    if (this._destroyed || !this._audioTrack) return 'none';
    this._ensureAudioContext();
    if (!this._audioCtx) return 'unavailable';
    if (this._audioCtx.state === 'suspended') {
      try {
        await this._audioCtx.resume();
      } catch {
        // Ignore if not inside a user gesture
      }
    }
    if (this._playing && this._audioCtx.state === 'running' && !this._anchorUsesAudioCtx) {
      const cur = this.getCurrentTime();
      this._anchorClock(cur);
    }
    this._emit('audiostate', { state: this._audioCtx.state });
    return this._audioCtx.state;
  }

  _createVideoDecoder() {
    return new VideoDecoder({
      output: (frame) => {
        if (this._destroyed || this._ignoringOutputs) {
          frame.close();
          return;
        }
        this._decodedFrames += 1;

        if (this._seekFastForwardTargetUs !== null) {
          const ts = frame.timestamp;
          if (ts >= this._seekFastForwardTargetUs) {
            if (!this._seekHitTarget) {
              if (this._seekBestFrame) this._seekBestFrame.close();
              this._seekBestFrame = frame;
              this._seekHitTarget = true;
            } else {
              this._insertVideoFrameSorted(frame);
            }
          } else {
            if (this._seekBestFrame) this._seekBestFrame.close();
            this._seekBestFrame = frame;
          }
          return;
        }

        this._insertVideoFrameSorted(frame);
      },
      error: (err) => {
        if (this._destroyed) return;
        console.error('VideoDecoder error:', err);
        this._emit('error', { message: `Video decode error: ${err.message || err}` });
      },
    });
  }

  _createAudioDecoder() {
    return new AudioDecoder({
      output: (audioData) => {
        try {
          if (this._destroyed || this._ignoringOutputs || !this._audioCtx) {
            return;
          }
          const buffer = convertAudioDataToAudioBuffer(this._audioCtx, audioData);
          const durationSec = audioData.duration ? audioData.duration / 1e6 : buffer.duration;
          let timestampSec = audioData.timestamp / 1e6;

          if (this._lastAudioOutEndSec >= 0 && timestampSec < this._lastAudioOutEndSec - 0.004) {
            timestampSec = this._lastAudioOutEndSec;
          }
          this._lastAudioOutEndSec = timestampSec + durationSec;

          if (this._seekFastForwardTargetUs !== null) {
            const targetSec = this._seekFastForwardTargetUs / 1e6;
            if (timestampSec + durationSec < targetSec - 0.1) {
              return;
            }
          }

          if (this._pendingAudioChunks.length >= HARD_MAX_AUDIO_BUFFERS) {
            this._pendingAudioChunks.shift();
          }
          this._pendingAudioChunks.push({ buffer, timestampSec, durationSec });
        } finally {
          audioData.close();
        }
      },
      error: (err) => {
        if (this._destroyed) return;
        console.warn('AudioDecoder error (continuing muted):', err);
        this._emit('warning', { message: `Audio decode interrupted: ${err.message || err}` });
      },
    });
  }

  _initDecoders() {
    this._closeDecoders();
    this._videoSawKeyframe = false;
    this._lastAudioOutEndSec = -1;

    this._videoDecoder = this._createVideoDecoder();
    this._videoDecoder.configure(this._videoConfig);

    if (this._audioTrack && !this._audioTrack.isRawPcm && this._audioConfig) {
      this._audioDecoder = this._createAudioDecoder();
      this._audioDecoder.configure(this._audioConfig);
    }
  }

  _resetDecodersForSeek() {
    this._ignoringOutputs = true;
    this._videoSawKeyframe = false;
    this._lastAudioOutEndSec = -1;

    try {
      if (this._videoDecoder && this._videoDecoder.state === 'configured') {
        this._videoDecoder.reset();
        this._videoDecoder.configure(this._videoConfig);
      } else {
        if (this._videoDecoder) {
          try { if (this._videoDecoder.state !== 'closed') this._videoDecoder.close(); } catch {}
        }
        this._videoDecoder = this._createVideoDecoder();
        this._videoDecoder.configure(this._videoConfig);
      }

      if (this._audioTrack && !this._audioTrack.isRawPcm && this._audioConfig) {
        if (this._audioDecoder && this._audioDecoder.state === 'configured') {
          this._audioDecoder.reset();
          this._audioDecoder.configure(this._audioConfig);
        } else {
          if (this._audioDecoder) {
            try { if (this._audioDecoder.state !== 'closed') this._audioDecoder.close(); } catch {}
          }
          this._audioDecoder = this._createAudioDecoder();
          this._audioDecoder.configure(this._audioConfig);
        }
      }
    } finally {
      this._ignoringOutputs = false;
    }
  }

  _insertVideoFrameSorted(frame) {
    if (this._videoFrames.length >= HARD_MAX_VIDEO_FRAMES) {
      const oldest = this._videoFrames.shift();
      if (oldest) oldest.close();
      this._droppedFrames += 1;
    }
    const ts = frame.timestamp;
    let i = this._videoFrames.length;
    while (i > 0 && this._videoFrames[i - 1].timestamp > ts) {
      i -= 1;
    }
    this._videoFrames.splice(i, 0, frame);
  }

  _closeDecoders() {
    if (this._videoDecoder) {
      try {
        if (this._videoDecoder.state !== 'closed') this._videoDecoder.close();
      } catch {
        // ignore
      }
      this._videoDecoder = null;
    }
    if (this._audioDecoder) {
      try {
        if (this._audioDecoder.state !== 'closed') this._audioDecoder.close();
      } catch {
        // ignore
      }
      this._audioDecoder = null;
    }
  }

  _clearVideoQueue() {
    while (this._videoFrames.length > 0) {
      const f = this._videoFrames.pop();
      if (f) f.close();
    }
  }

  _stopScheduledAudio() {
    for (const src of this._activeAudioSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore
      }
    }
    this._activeAudioSources.clear();
    this._nextAudioCtxTime = 0;
  }

  async _prerollFirstFrame() {
    const gen = this._seekGen;
    let packetsRead = 0;
    while (
      !this._destroyed &&
      gen === this._seekGen &&
      this._videoFrames.length === 0 &&
      !this._eofReached &&
      packetsRead < 120
    ) {
      const pkt = await this.demuxer.nextPacket();
      if (!pkt) {
        this._eofReached = true;
        await this._flushDecoders();
        break;
      }
      packetsRead += 1;
      this._feedPacket(pkt);
      if (packetsRead % 8 === 0 || (this._videoDecoder && this._videoDecoder.decodeQueueSize >= 6)) {
        await new Promise((r) => setTimeout(r, 2));
      }
    }

    if (this._videoFrames.length === 0 && !this._destroyed && gen === this._seekGen) {
      await new Promise((r) => setTimeout(r, 10));
    }

    if (this._videoFrames.length > 0) {
      const first = this._videoFrames[0];
      this._drawFrame(first);
      this._anchorMediaSec = Math.max(0, first.timestamp / 1e6);
      this._lastPresentedSec = this._anchorMediaSec;
    }
  }

  _feedPacket(pkt, skipAudioBeforeUs = -Infinity) {
    this._lastByteOffset = pkt.byteOffset || this._lastByteOffset;

    if (pkt.type === 'video' && this._videoDecoder && this._videoDecoder.state === 'configured') {
      if (!this._videoSawKeyframe) {
        if (!pkt.isKeyframe) return false;
        this._videoSawKeyframe = true;
      }
      const chunk = new EncodedVideoChunk({
        type: pkt.isKeyframe ? 'key' : 'delta',
        timestamp: pkt.timestampUs,
        duration: pkt.durationUs > 0 ? pkt.durationUs : undefined,
        data: pkt.data,
      });
      this._videoDecoder.decode(chunk);
      return true;
    }

    if (pkt.type === 'audio' && this._audioTrack && pkt.trackNumber === this._audioTrack.trackNumber) {
      if (pkt.timestampUs < skipAudioBeforeUs) {
        return false;
      }

      if (this._audioTrack.isRawPcm && this._audioCtx) {
        const buffer = rawPcmPacketToAudioBuffer(this._audioCtx, this._audioTrack, pkt.data);
        if (buffer) {
          let timestampSec = pkt.timestampUs / 1e6;
          if (this._lastAudioOutEndSec >= 0 && timestampSec < this._lastAudioOutEndSec - 0.004) {
            timestampSec = this._lastAudioOutEndSec;
          }
          this._lastAudioOutEndSec = timestampSec + buffer.duration;
          if (this._pendingAudioChunks.length >= HARD_MAX_AUDIO_BUFFERS) {
            this._pendingAudioChunks.shift();
          }
          this._pendingAudioChunks.push({
            buffer,
            timestampSec,
            durationSec: buffer.duration,
          });
        }
        return true;
      }

      if (this._audioDecoder && this._audioDecoder.state === 'configured') {
        let data = pkt.data;
        if (this._audioTrack.codec && this._audioTrack.codec.startsWith('mp4a.') && this._audioConfig && this._audioConfig.description) {
          data = stripAdtsHeaderIfNeeded(data);
        }
        const chunk = new EncodedAudioChunk({
          type: 'key',
          timestamp: pkt.timestampUs,
          duration: pkt.durationUs > 0 ? pkt.durationUs : undefined,
          data,
        });
        this._audioDecoder.decode(chunk);
        return true;
      }
    }

    return false;
  }

  async _flushDecoders() {
    const tasks = [];
    if (this._videoDecoder && this._videoDecoder.state === 'configured') {
      tasks.push(this._videoDecoder.flush().catch(() => {}));
    }
    if (this._audioDecoder && this._audioDecoder.state === 'configured') {
      tasks.push(this._audioDecoder.flush().catch(() => {}));
    }
    await Promise.all(tasks);
  }

  async _pumpLoop() {
    if (this._pumping || this._destroyed || this._seeking || this._eofReached) return;
    this._pumping = true;
    const gen = this._seekGen;

    try {
      let packetsFed = 0;
      while (!this._destroyed && gen === this._seekGen && !this._seeking && !this._eofReached) {
        if (packetsFed >= MAX_PACKETS_PER_PUMP) break;

        const videoInFlight =
          (this._videoDecoder ? this._videoDecoder.decodeQueueSize : 0) +
          this._videoFrames.length;
        const audioDecodeQueue = this._audioDecoder ? this._audioDecoder.decodeQueueSize : 0;
        const audioQueuedSec = this._getQueuedAudioAheadSec();

        if (videoInFlight >= HARD_MAX_VIDEO_INFLIGHT) break;
        if (audioDecodeQueue >= MAX_AUDIO_DECODE_QUEUE) break;
        if (this._videoFrames.length >= HARD_MAX_VIDEO_FRAMES - 2) break;
        if (videoInFlight >= MAX_VIDEO_QUEUE_INFLIGHT && (!this._audioTrack || audioQueuedSec >= AUDIO_LOOKAHEAD_SEC)) {
          break;
        }

        const pkt = await this.demuxer.nextPacket();
        if (this._destroyed || gen !== this._seekGen || this._seeking) break;

        if (!pkt) {
          this._eofReached = true;
          await this._flushDecoders();
          break;
        }

        this._feedPacket(pkt);
        packetsFed += 1;
      }
    } catch (err) {
      if (!this._destroyed && gen === this._seekGen) {
        console.error('Demux/decode pump error:', err);
        this._emit('error', { message: err.message || String(err) });
      }
    } finally {
      this._pumping = false;
    }
  }

  _getQueuedAudioAheadSec() {
    if (!this._audioTrack) return AUDIO_LOOKAHEAD_SEC;
    const nowMedia = this.getCurrentTime();
    let maxEnd = nowMedia;
    for (const c of this._pendingAudioChunks) {
      const end = c.timestampSec + c.durationSec;
      if (end > maxEnd) maxEnd = end;
    }
    return Math.max(maxEnd, this._audioScheduledUntilSec) - nowMedia;
  }

  _anchorClock(mediaSec) {
    this._anchorMediaSec = mediaSec;
    if (this._audioCtx && this._audioCtx.state === 'running') {
      this._anchorWallSec = this._audioCtx.currentTime;
      this._anchorUsesAudioCtx = true;
    } else {
      this._anchorWallSec = performance.now() / 1000;
      this._anchorUsesAudioCtx = false;
    }
  }

  getCurrentTime() {
    if (!this._playing) {
      return this._anchorMediaSec;
    }
    if (!this._anchorUsesAudioCtx && this._audioCtx && this._audioCtx.state === 'running') {
      const cur = this._anchorMediaSec + (performance.now() / 1000 - this._anchorWallSec) * this._playbackRate;
      this._anchorMediaSec = cur;
      this._anchorWallSec = this._audioCtx.currentTime;
      this._anchorUsesAudioCtx = true;
      return cur;
    }
    const wallNow = this._anchorUsesAudioCtx && this._audioCtx
      ? this._audioCtx.currentTime
      : performance.now() / 1000;
    return Math.max(0, this._anchorMediaSec + (wallNow - this._anchorWallSec) * this._playbackRate);
  }

  getDuration() {
    return this.metadata ? (this.metadata.durationSec || 0) : 0;
  }

  isPlaying() {
    return this._playing;
  }

  _scheduleAudio() {
    if (!this._playing || !this._audioCtx || !this._gainNode || this._audioCtx.state !== 'running') {
      return;
    }

    const mediaNow = this.getCurrentTime();
    const ctxNow = this._audioCtx.currentTime;

    while (this._pendingAudioChunks.length > 0) {
      const chunk = this._pendingAudioChunks[0];
      const chunkEnd = chunk.timestampSec + chunk.durationSec;

      if (chunkEnd <= mediaNow - 0.05) {
        this._pendingAudioChunks.shift();
        continue;
      }

      const mediaDelta = chunk.timestampSec - mediaNow;
      if (mediaDelta > 1.5) break;

      this._pendingAudioChunks.shift();

      const targetStart = ctxNow + mediaDelta / this._playbackRate;
      let startWhen;
      let offsetInBuffer = 0;

      if (
        this._nextAudioCtxTime > ctxNow - 0.02 &&
        Math.abs(targetStart - this._nextAudioCtxTime) <= 0.05
      ) {
        // Gapless continuation: eliminate micro-gaps/clicks from container timestamp rounding
        startWhen = Math.max(ctxNow, this._nextAudioCtxTime);
      } else {
        startWhen = targetStart;
        if (startWhen < ctxNow) {
          const skipMedia = (ctxNow - startWhen) * this._playbackRate;
          offsetInBuffer = Math.min(chunk.buffer.duration - 0.005, Math.max(0, skipMedia));
          startWhen = ctxNow;
        }
      }

      if (offsetInBuffer >= chunk.buffer.duration) continue;

      const src = this._audioCtx.createBufferSource();
      src.buffer = chunk.buffer;
      src.playbackRate.value = this._playbackRate;
      src.connect(this._gainNode);

      this._activeAudioSources.add(src);
      src.onended = () => {
        this._activeAudioSources.delete(src);
        src.disconnect();
      };

      src.start(startWhen, offsetInBuffer);
      const playedWallDur = (chunk.buffer.duration - offsetInBuffer) / this._playbackRate;
      this._nextAudioCtxTime = startWhen + playedWallDur;
      this._audioScheduledUntilSec = Math.max(this._audioScheduledUntilSec, chunkEnd);
    }
  }

  _drawFrame(frame) {
    const w = frame.displayWidth || frame.codedWidth;
    const h = frame.displayHeight || frame.codedHeight;
    if (w > 0 && h > 0 && (this.canvas.width !== w || this.canvas.height !== h)) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx2d.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
    this._lastPresentedSec = Math.max(0, frame.timestamp / 1e6);
  }

  _startRenderLoop() {
    const raf = globalThis.requestAnimationFrame;
    if (typeof raf !== 'function') return;

    const tick = (nowMs) => {
      if (this._destroyed) return;
      this._rafId = raf(tick);

      if (this._playing && !this._seeking) {
        this._pumpLoop();
        this._scheduleAudio();

        const mediaTime = this.getCurrentTime();
        let frameToDraw = null;

        while (this._videoFrames.length > 0) {
          const next = this._videoFrames[0];
          const nextSec = next.timestamp / 1e6;
          if (nextSec <= mediaTime + 0.015) {
            if (frameToDraw) {
              frameToDraw.close();
              this._droppedFrames += 1;
            }
            frameToDraw = this._videoFrames.shift();
          } else {
            break;
          }
        }

        if (frameToDraw) {
          try {
            this._drawFrame(frameToDraw);
          } finally {
            frameToDraw.close();
          }
        }

        if (nowMs - this._lastTimeEmitMs > 100) {
          this._lastTimeEmitMs = nowMs;
          this._emit('timeupdate', {
            currentTime: mediaTime,
            duration: this.getDuration(),
          });
        }

        if (nowMs - this._lastStatsEmitMs > 500) {
          this._lastStatsEmitMs = nowMs;
          this._emit('stats', this.getStats());
        }

        const decoderQueue = this._videoDecoder ? this._videoDecoder.decodeQueueSize : 0;
        if (
          this._eofReached &&
          this._videoFrames.length === 0 &&
          decoderQueue === 0 &&
          this._activeAudioSources.size === 0
        ) {
          this._playing = false;
          this._ended = true;
          const dur = this.getDuration();
          if (dur > 0) this._anchorMediaSec = dur;
          this._emit('timeupdate', { currentTime: this._anchorMediaSec, duration: dur });
          this._emit('pause');
          this._emit('ended');
        }
      }
    };

    this._rafId = raf(tick);
  }

  async play() {
    if (this._destroyed || this._playing) return;
    if (this._ended) {
      await this.seek(0);
    }
    await this.resumeAudio();
    this._ended = false;
    this._playing = true;
    this._anchorClock(this._anchorMediaSec);
    this._emit('play');
    this._pumpLoop();
  }

  pause() {
    if (this._destroyed || !this._playing) return;
    const cur = this.getCurrentTime();
    this._playing = false;
    this._anchorMediaSec = cur;
    this._stopScheduledAudio();
    this._pendingAudioChunks = [];
    this._audioScheduledUntilSec = cur;
    this._emit('pause');
  }

  async togglePlay() {
    if (this._playing) this.pause();
    else await this.play();
  }

  _clearSeekFastForwardState() {
    this._seekFastForwardTargetUs = null;
    this._seekHitTarget = false;
    if (this._seekBestFrame) {
      this._seekBestFrame.close();
      this._seekBestFrame = null;
    }
  }

  async seek(targetSec) {
    if (this._destroyed) return;
    const duration = this.getDuration();
    const clamped = duration > 0 ? Math.max(0, Math.min(duration, targetSec)) : Math.max(0, targetSec);

    this._seekGen += 1;
    if (this._seekInProgress) {
      this._seekTargetPending = clamped;
      return;
    }

    this._seekResumeAfter = this._playing;
    if (this._playing) {
      this._playing = false;
      this._stopScheduledAudio();
      this._emit('pause');
    }

    this._seekInProgress = true;
    this._seeking = true;
    this._ended = false;
    let nextTarget = clamped;

    try {
      while (!this._destroyed && nextTarget !== null) {
        const currentTarget = nextTarget;
        const currentGen = this._seekGen;
        this._seekTargetPending = null;

        await this._executeSingleSeek(currentTarget, currentGen);

        if (this._destroyed) break;
        if (this._seekTargetPending !== null) {
          nextTarget = this._seekTargetPending;
        } else {
          nextTarget = null;
        }
      }

      if (!this._destroyed) {
        this._seeking = false;
        this._seekInProgress = false;
        this._emit('seeked', { currentTime: this._anchorMediaSec });
        if (this._seekResumeAfter) {
          await this.play();
        }
      }
    } catch (err) {
      this._clearSeekFastForwardState();
      this._seeking = false;
      this._seekInProgress = false;
      if (!this._destroyed) {
        console.error('Seek error:', err);
        this._emit('error', { message: `Seek failed: ${err.message || err}` });
      }
    }
  }

  async _executeSingleSeek(clamped, gen) {
    this._emit('seeking', { targetSec: clamped });

    // Wait briefly if a background _pumpLoop is mid-read so demuxer is never accessed concurrently
    while (this._pumping && !this._destroyed && gen === this._seekGen) {
      await new Promise((r) => setTimeout(r, 2));
    }
    if (this._destroyed || gen !== this._seekGen) return;

    this._stopScheduledAudio();
    this._pendingAudioChunks = [];
    this._audioScheduledUntilSec = clamped;
    this._clearVideoQueue();
    this._clearSeekFastForwardState();
    this._eofReached = false;

    this._resetDecodersForSeek();

    await this.demuxer.seek(clamped);
    if (this._destroyed || gen !== this._seekGen) return;

    const targetUs = Math.round((clamped - 0.04) * 1e6);
    const skipAudioBeforeUs = Math.round((clamped - 0.15) * 1e6);
    this._seekFastForwardTargetUs = targetUs;
    this._seekHitTarget = false;

    const startMs = performance.now();
    let videoPacketsFed = 0;

    while (
      !this._destroyed &&
      gen === this._seekGen &&
      !this._seekHitTarget &&
      videoPacketsFed < 350 &&
      performance.now() - startMs < 1500
    ) {
      const pkt = await this.demuxer.nextPacket();
      if (this._destroyed || gen !== this._seekGen) break;

      if (!pkt) {
        this._eofReached = true;
        await this._flushDecoders();
        break;
      }

      const fed = this._feedPacket(pkt, skipAudioBeforeUs);
      if (pkt.type === 'video' && fed) {
        videoPacketsFed += 1;
        const dq = this._videoDecoder ? this._videoDecoder.decodeQueueSize : 0;
        if (dq >= 8 || videoPacketsFed % 16 === 0) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    }

    // Wait briefly for in-flight decoder output when keyframe packets were just fed
    const waitStart = performance.now();
    while (
      !this._destroyed &&
      gen === this._seekGen &&
      !this._seekHitTarget &&
      this._videoDecoder &&
      this._videoDecoder.decodeQueueSize > 0 &&
      performance.now() - waitStart < 60
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }

    if (this._destroyed || gen !== this._seekGen) {
      this._clearSeekFastForwardState();
      return;
    }

    let actualSec = clamped;
    const frame = this._seekBestFrame;
    this._seekBestFrame = null;

    if (frame) {
      if (!this._seekHitTarget) {
        actualSec = Math.max(0, frame.timestamp / 1e6);
      }
      try {
        this._drawFrame(frame);
      } finally {
        frame.close();
      }
    }

    this._seekFastForwardTargetUs = null;
    this._seekHitTarget = false;

    this._pendingAudioChunks = this._pendingAudioChunks.filter(
      (c) => c.timestampSec + c.durationSec >= actualSec - 0.05
    );

    this._anchorMediaSec = actualSec;
    this._emit('timeupdate', { currentTime: actualSec, duration: this.getDuration() });
  }

  setVolume(vol) {
    this._volume = Math.max(0, Math.min(1, vol));
    if (this._gainNode) {
      this._gainNode.gain.value = this._muted ? 0 : this._volume;
    }
  }

  getVolume() {
    return this._volume;
  }

  setMuted(muted) {
    this._muted = Boolean(muted);
    if (this._gainNode) {
      this._gainNode.gain.value = this._muted ? 0 : this._volume;
    }
  }

  isMuted() {
    return this._muted;
  }

  setPlaybackRate(rate) {
    const clamped = Math.max(0.25, Math.min(4, Number(rate) || 1));
    const nowMedia = this.getCurrentTime();
    this._playbackRate = clamped;

    if (this._playing) {
      this._anchorClock(nowMedia);
      this._stopScheduledAudio();
      this._audioScheduledUntilSec = nowMedia;
    }
  }

  getPlaybackRate() {
    return this._playbackRate;
  }

  getBufferedAheadSec() {
    if (this._videoFrames.length === 0) return 0;
    const last = this._videoFrames[this._videoFrames.length - 1];
    return Math.max(0, last.timestamp / 1e6 - this.getCurrentTime());
  }

  getStats() {
    return {
      engine: this.name,
      container: this.metadata ? this.metadata.container : '',
      fileSize: this.metadata ? this.metadata.fileSize : 0,
      videoCodec: this._videoConfig ? this._videoConfig.codec : '',
      hardwareAcceleration: this._videoConfig ? this._videoConfig.hardwareAcceleration : '',
      audioCodec: this._audioTrack ? this._audioTrack.codec : 'none',
      sampleRate: this._audioTrack ? this._audioTrack.sampleRate : 0,
      channels: this._audioTrack ? this._audioTrack.channels : 0,
      width: this.canvas.width,
      height: this.canvas.height,
      droppedFrames: this._droppedFrames,
      decodedFrames: this._decodedFrames,
      queuedFrames: this._videoFrames.length,
      byteOffset: this._lastByteOffset,
      currentTime: this.getCurrentTime(),
      duration: this.getDuration(),
      audioState: this._audioCtx ? this._audioCtx.state : 'none',
    };
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._playing = false;
    this._seekGen += 1;

    if (this._rafId && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(this._rafId);
      this._rafId = 0;
    }

    this._stopScheduledAudio();
    this._pendingAudioChunks = [];
    this._clearSeekFastForwardState();
    this._clearVideoQueue();
    this._closeDecoders();

    if (this._audioCtx) {
      this._audioCtx.onstatechange = null;
      this._audioCtx.close().catch(() => {});
      this._audioCtx = null;
      this._gainNode = null;
    }
  }
}
