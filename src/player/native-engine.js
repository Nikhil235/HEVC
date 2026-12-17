/**
 * Native <video> playback engine using zero-copy Blob URLs (or HTTP URLs)
 * for containers/codecs natively supported by the browser (e.g., MP4/MOV/WebM).
 */
export class NativeEngine extends EventTarget {
  constructor(videoEl, source, metadataHint = {}) {
    super();
    this.name = 'Native';
    this.video = videoEl;
    this.source = source; // File/Blob or URL string
    this.metadataHint = metadataHint;
    this._objectUrl = null;
    this._destroyed = false;
    this._listeners = [];
  }

  _emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _listen(target, event, handler) {
    target.addEventListener(event, handler);
    this._listeners.push([target, event, handler]);
  }

  async open() {
    const srcUrl = typeof this.source === 'string'
      ? this.source
      : (this._objectUrl = URL.createObjectURL(this.source));

    return new Promise((resolve, reject) => {
      let settled = false;

      const cleanupStartup = () => {
        this.video.removeEventListener('loadedmetadata', onLoaded);
        this.video.removeEventListener('error', onStartupError);
      };

      const onLoaded = () => {
        if (settled || this._destroyed) return;
        cleanupStartup();

        // Check if browser failed to decode the video track (e.g. audio-only playback of HEVC MKV)
        const expectsVideo = this.metadataHint.hasVideo !== false;
        if (expectsVideo && this.video.videoWidth === 0 && this.video.videoHeight === 0) {
          settled = true;
          reject(new Error('Native <video> opened file with 0x0 video dimensions (unsupported video codec)'));
          return;
        }

        settled = true;
        this._wireEvents();

        const meta = {
          durationSec: Number.isFinite(this.video.duration) ? this.video.duration : (this.metadataHint.durationSec || 0),
          width: this.video.videoWidth,
          height: this.video.videoHeight,
          videoCodec: this.metadataHint.videoCodec || 'native',
          audioCodec: this.metadataHint.audioCodec || 'native',
          container: this.metadataHint.container || 'native',
          fileSize: this.metadataHint.fileSize || (this.source && this.source.size) || 0,
        };

        this._emit('loadedmetadata', meta);
        resolve(meta);
      };

      const onStartupError = () => {
        if (settled || this._destroyed) return;
        cleanupStartup();
        settled = true;
        const code = this.video.error ? this.video.error.code : 0;
        reject(new Error(`Native <video> could not play this file (MediaError code ${code})`));
      };

      this.video.addEventListener('loadedmetadata', onLoaded);
      this.video.addEventListener('error', onStartupError);
      this.video.src = srcUrl;
      this.video.load();
    });
  }

  _wireEvents() {
    this._listen(this.video, 'timeupdate', () => {
      this._emit('timeupdate', {
        currentTime: this.getCurrentTime(),
        duration: this.getDuration(),
      });
      this._emit('stats', this.getStats());
    });
    this._listen(this.video, 'play', () => this._emit('play'));
    this._listen(this.video, 'pause', () => this._emit('pause'));
    this._listen(this.video, 'ended', () => this._emit('ended'));
    this._listen(this.video, 'seeking', () => this._emit('seeking', { targetSec: this.getCurrentTime() }));
    this._listen(this.video, 'seeked', () => this._emit('seeked', { currentTime: this.getCurrentTime() }));
    this._listen(this.video, 'error', () => {
      const msg = this.video.error ? this.video.error.message || `MediaError ${this.video.error.code}` : 'Playback error';
      this._emit('error', { message: msg });
    });
  }

  getCurrentTime() {
    return this.video.currentTime || 0;
  }

  getDuration() {
    return Number.isFinite(this.video.duration) ? this.video.duration : 0;
  }

  isPlaying() {
    return !this.video.paused && !this.video.ended;
  }

  async play() {
    await this.video.play();
  }

  pause() {
    this.video.pause();
  }

  async togglePlay() {
    if (this.isPlaying()) this.pause();
    else await this.play();
  }

  async seek(targetSec) {
    const dur = this.getDuration();
    const clamped = dur > 0 ? Math.max(0, Math.min(dur, targetSec)) : Math.max(0, targetSec);
    this.video.currentTime = clamped;
  }

  setVolume(vol) {
    this.video.volume = Math.max(0, Math.min(1, vol));
  }

  getVolume() {
    return this.video.volume;
  }

  setMuted(muted) {
    this.video.muted = Boolean(muted);
  }

  isMuted() {
    return this.video.muted;
  }

  setPlaybackRate(rate) {
    this.video.playbackRate = Math.max(0.25, Math.min(4, Number(rate) || 1));
  }

  getPlaybackRate() {
    return this.video.playbackRate;
  }

  getBufferedAheadSec() {
    const cur = this.getCurrentTime();
    const buf = this.video.buffered;
    for (let i = 0; i < buf.length; i++) {
      if (buf.start(i) <= cur + 0.5 && buf.end(i) >= cur) {
        return Math.max(0, buf.end(i) - cur);
      }
    }
    return 0;
  }

  getStats() {
    const quality = typeof this.video.getVideoPlaybackQuality === 'function'
      ? this.video.getVideoPlaybackQuality()
      : null;

    return {
      engine: this.name,
      container: this.metadataHint.container || 'native',
      fileSize: this.metadataHint.fileSize || (this.source && this.source.size) || 0,
      videoCodec: this.metadataHint.videoCodec || 'native',
      hardwareAcceleration: 'browser-native',
      audioCodec: this.metadataHint.audioCodec || 'native',
      sampleRate: 0,
      channels: 0,
      width: this.video.videoWidth,
      height: this.video.videoHeight,
      droppedFrames: quality ? quality.droppedVideoFrames : 0,
      decodedFrames: quality ? quality.totalVideoFrames : 0,
      queuedFrames: 0,
      byteOffset: 0,
      currentTime: this.getCurrentTime(),
      duration: this.getDuration(),
    };
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;

    for (const [target, event, handler] of this._listeners) {
      target.removeEventListener(event, handler);
    }
    this._listeners = [];

    try {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
    } catch {
      // ignore
    }

    if (this._objectUrl) {
      URL.revokeObjectURL(this._objectUrl);
      this._objectUrl = null;
    }
  }
}
