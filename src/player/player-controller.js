import { ChunkedFileReader, RemoteRangeReader } from '../io/chunked-reader.js';
import { createDemuxer, detectContainer } from '../demuxer/demuxer-factory.js';
import { WebCodecsEngine } from './webcodecs-engine.js';
import { NativeEngine } from './native-engine.js';

const ENGINE_EVENTS = [
  'loadedmetadata',
  'timeupdate',
  'play',
  'pause',
  'ended',
  'seeking',
  'seeked',
  'warning',
  'error',
  'stats',
  'audiostate',
];

/**
 * Coordinates container sniffing and automatic engine selection between
 * WebCodecsEngine (streaming MKV / HEVC / arbitrary files) and NativeEngine (<video>).
 */
export class PlayerController extends EventTarget {
  constructor({ canvas, videoEl }) {
    super();
    this.canvas = canvas;
    this.videoEl = videoEl;
    this._engine = null;
    this._volume = 1;
    this._muted = false;
    this._playbackRate = 1;
    this._openSeq = 0;
    this._currentSource = null;
    this._currentSourceType = null;
    this._currentFilename = '';
  }

  _emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _attachEngine(engine) {
    this._engine = engine;
    this._showActiveSurface(engine.name === 'Native');
    engine.setVolume(this._volume);
    engine.setMuted(this._muted);
    engine.setPlaybackRate(this._playbackRate);

    for (const evt of ENGINE_EVENTS) {
      engine.addEventListener(evt, (e) => {
        if (this._engine !== engine) return;
        this._emit(evt, e.detail || {});
      });
    }
  }

  _showActiveSurface(isNative) {
    if (isNative) {
      this.videoEl.hidden = false;
      this.canvas.hidden = true;
    } else {
      this.canvas.hidden = false;
      this.videoEl.hidden = true;
    }
  }

  _teardownCurrent() {
    if (this._engine) {
      this._engine.destroy();
      this._engine = null;
    }
  }

  async openFile(file, options = {}) {
    this._openSeq += 1;
    const seq = this._openSeq;
    this._teardownCurrent();

    this._currentSource = file;
    this._currentSourceType = 'file';
    this._currentFilename = file.name || '';

    const reader = new ChunkedFileReader(file);
    return this._openWithReader(reader, file, this._currentFilename, seq, options);
  }

  async openUrl(url, options = {}) {
    this._openSeq += 1;
    const seq = this._openSeq;
    this._teardownCurrent();

    let filename = '';
    try {
      const parsed = new URL(url);
      filename = parsed.pathname.split('/').pop() || '';
    } catch {
      filename = url.split('/').pop() || '';
    }

    this._currentSource = url;
    this._currentSourceType = 'url';
    this._currentFilename = filename;

    try {
      const reader = await RemoteRangeReader.open(url);
      if (seq !== this._openSeq) return;
      return await this._openWithReader(reader, url, filename, seq, options);
    } catch (rangeErr) {
      // Fallback to native <video> directly if server blocks Range/CORS
      if (seq !== this._openSeq) return;
      const nativeEngine = new NativeEngine(this.videoEl, url, {
        container: (filename.split('.').pop() || 'url').toLowerCase(),
        hasVideo: true,
      });
      await nativeEngine.open();
      if (seq !== this._openSeq) {
        nativeEngine.destroy();
        return;
      }
      this._attachEngine(nativeEngine);
      return { engine: 'Native', metadata: nativeEngine.getStats() };
    }
  }

  async _openWithReader(reader, rawSource, filename, seq, options = {}) {
    const format = await detectContainer(reader, filename);
    if (seq !== this._openSeq) return;

    const preferWebCodecs =
      options.forceEngine === 'WebCodecs' ||
      options.forceWebCodecs ||
      (options.forceEngine !== 'Native' && (format === 'mkv' || format === 'hevc'));

    if (preferWebCodecs) {
      try {
        const demuxer = await createDemuxer(reader, filename);
        const wcEngine = new WebCodecsEngine(this.canvas, demuxer);
        const metadata = await wcEngine.open();
        if (seq !== this._openSeq) {
          wcEngine.destroy();
          return;
        }
        this._attachEngine(wcEngine);
        return { engine: 'WebCodecs', metadata };
      } catch (wcErr) {
        if (seq !== this._openSeq) return;
        // Fallback to Native <video> if WebCodecs fails (e.g., unsupported profile)
        if (format !== 'hevc') {
          try {
            const nativeEngine = new NativeEngine(this.videoEl, rawSource, {
              container: format,
              fileSize: reader.size,
              hasVideo: true,
            });
            const meta = await nativeEngine.open();
            if (seq !== this._openSeq) {
              nativeEngine.destroy();
              return;
            }
            this._attachEngine(nativeEngine);
            this._emit('warning', {
              message: `WebCodecs unavailable (${wcErr.message}); playing via native browser engine.`,
            });
            return { engine: 'Native', metadata: meta };
          } catch {
            // Re-throw primary WebCodecs error for MKV
          }
        }
        throw wcErr;
      }
    }

    // For MP4 / MOV / M4V / WebM: try NativeEngine first for zero-copy streaming,
    // and automatically fall back to WebCodecs + Mp4Demuxer/MkvDemuxer if needed.
    let hintMeta = {
      container: format,
      fileSize: reader.size,
      hasVideo: true,
    };

    try {
      const nativeEngine = new NativeEngine(this.videoEl, rawSource, hintMeta);
      const meta = await nativeEngine.open();
      if (seq !== this._openSeq) {
        nativeEngine.destroy();
        return;
      }
      this._attachEngine(nativeEngine);
      return { engine: 'Native', metadata: meta };
    } catch {
      if (seq !== this._openSeq) return;
      const demuxer = await createDemuxer(reader, filename);
      const wcEngine = new WebCodecsEngine(this.canvas, demuxer);
      const metadata = await wcEngine.open();
      if (seq !== this._openSeq) {
        wcEngine.destroy();
        return;
      }
      this._attachEngine(wcEngine);
      return { engine: 'WebCodecs', metadata };
    }
  }

  hasMedia() {
    return Boolean(this._engine);
  }

  isPlaying() {
    return this._engine ? this._engine.isPlaying() : false;
  }

  getCurrentTime() {
    return this._engine ? this._engine.getCurrentTime() : 0;
  }

  getDuration() {
    return this._engine ? this._engine.getDuration() : 0;
  }

  getBufferedAheadSec() {
    return this._engine ? this._engine.getBufferedAheadSec() : 0;
  }

  async play() {
    if (this._engine) await this._engine.play();
  }

  pause() {
    if (this._engine) this._engine.pause();
  }

  async togglePlay() {
    if (this._engine) await this._engine.togglePlay();
  }

  async seek(sec) {
    if (this._engine) await this._engine.seek(sec);
  }

  setVolume(vol) {
    this._volume = Math.max(0, Math.min(1, vol));
    if (this._engine) this._engine.setVolume(this._volume);
  }

  getVolume() {
    return this._volume;
  }

  setMuted(muted) {
    this._muted = Boolean(muted);
    if (this._engine) this._engine.setMuted(this._muted);
  }

  isMuted() {
    return this._muted;
  }

  setPlaybackRate(rate) {
    this._playbackRate = Math.max(0.25, Math.min(4, Number(rate) || 1));
    if (this._engine) this._engine.setPlaybackRate(this._playbackRate);
  }

  getPlaybackRate() {
    return this._playbackRate;
  }

  getStats() {
    return this._engine ? this._engine.getStats() : null;
  }

  getEngineName() {
    return this._engine ? this._engine.name : '';
  }

  async resumeAudio() {
    if (this._engine && typeof this._engine.resumeAudio === 'function') {
      return this._engine.resumeAudio();
    }
    return 'none';
  }

  getAudioTracks() {
    if (this._engine && typeof this._engine.getAudioTracks === 'function') {
      return this._engine.getAudioTracks();
    }
    return [];
  }

  async selectAudioTrack(trackNumber) {
    if (this._engine && typeof this._engine.selectAudioTrack === 'function') {
      return this._engine.selectAudioTrack(trackNumber);
    }
    return false;
  }

  async switchEngine(targetMode = null) {
    if (!this._currentSource) return null;
    const currentMode = this.getEngineName();
    const nextMode = targetMode || (currentMode === 'WebCodecs' ? 'Native' : 'WebCodecs');
    const savedTime = this.getCurrentTime();
    const wasPlaying = this.isPlaying();

    const opts = { forceEngine: nextMode, forceWebCodecs: nextMode === 'WebCodecs' };
    const result = this._currentSourceType === 'file'
      ? await this.openFile(this._currentSource, opts)
      : await this.openUrl(this._currentSource, opts);

    if (savedTime > 0.2) {
      await this.seek(savedTime);
    }
    if (wasPlaying) {
      await this.play();
    }
    return result;
  }

  destroy() {
    this._openSeq += 1;
    this._teardownCurrent();
  }
}
