import test from 'node:test';
import assert from 'node:assert/strict';
import { WebCodecsEngine } from '../src/player/webcodecs-engine.js';

function createMockCanvas() {
  return {
    width: 0,
    height: 0,
    getContext() {
      return { drawImage() {} };
    },
  };
}

function installWebCodecsMocks() {
  const prev = {
    VideoDecoder: globalThis.VideoDecoder,
    AudioDecoder: globalThis.AudioDecoder,
    EncodedVideoChunk: globalThis.EncodedVideoChunk,
    EncodedAudioChunk: globalThis.EncodedAudioChunk,
    AudioContext: globalThis.AudioContext,
  };

  const stats = {
    videoResetCount: 0,
    videoCloseCount: 0,
    videoCreatedCount: 0,
    scheduledStarts: [],
    closedFrames: 0,
  };

  globalThis.EncodedVideoChunk = class {
    constructor(init) { Object.assign(this, init); }
  };
  globalThis.EncodedAudioChunk = class {
    constructor(init) { Object.assign(this, init); }
  };

  globalThis.VideoDecoder = class {
    static async isConfigSupported(cfg) {
      return { supported: true, config: cfg };
    }
    constructor({ output, error }) {
      this._output = output;
      this._error = error;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
      stats.videoCreatedCount += 1;
    }
    configure() {
      this.state = 'configured';
    }
    reset() {
      stats.videoResetCount += 1;
      this.decodeQueueSize = 0;
      this.state = 'unconfigured';
    }
    close() {
      stats.videoCloseCount += 1;
      this.state = 'closed';
    }
    decode(chunk) {
      this.decodeQueueSize += 1;
      queueMicrotask(() => {
        if (this.state !== 'configured') return;
        this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
        this._output({
          timestamp: chunk.timestamp,
          displayWidth: 1920,
          displayHeight: 1080,
          codedWidth: 1920,
          codedHeight: 1080,
          close() { stats.closedFrames += 1; },
        });
      });
    }
    async flush() {}
  };

  globalThis.AudioDecoder = class {
    static async isConfigSupported(cfg) {
      return { supported: true, config: cfg };
    }
    constructor({ output, error }) {
      this._output = output;
      this._error = error;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
    }
    configure() { this.state = 'configured'; }
    reset() { this.decodeQueueSize = 0; this.state = 'unconfigured'; }
    close() { this.state = 'closed'; }
    decode(chunk) {
      const sampleRate = 48000;
      const numFrames = 1024;
      this._output({
        timestamp: chunk.timestamp,
        duration: Math.round((numFrames * 1e6) / sampleRate),
        numberOfChannels: 2,
        numberOfFrames: numFrames,
        sampleRate,
        format: 's16', // Interleaved s16 to test non-f32-planar path!
        copyTo(dst) {
          dst.fill(1000);
        },
        close() {},
      });
    }
    async flush() {}
  };

  globalThis.AudioContext = class {
    constructor() {
      this.state = 'running';
      this.currentTime = 1.0;
      this.destination = {};
      this.onstatechange = null;
    }
    createGain() {
      return { gain: { value: 1 }, connect() {} };
    }
    createBuffer(channels, length, sampleRate) {
      const chData = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        copyToChannel(arr, ch) { chData[ch].set(arr); },
      };
    }
    createBufferSource() {
      const src = {
        buffer: null,
        playbackRate: { value: 1 },
        connect() {},
        disconnect() {},
        stop() {},
        start(when, offset) {
          stats.scheduledStarts.push({ when, offset, dur: src.buffer.duration });
        },
      };
      return src;
    }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
  };

  return {
    stats,
    restore() {
      globalThis.VideoDecoder = prev.VideoDecoder;
      globalThis.AudioDecoder = prev.AudioDecoder;
      globalThis.EncodedVideoChunk = prev.EncodedVideoChunk;
      globalThis.EncodedAudioChunk = prev.EncodedAudioChunk;
      globalThis.AudioContext = prev.AudioContext;
    },
  };
}

test('WebCodecsEngine serializes/coalesces concurrent seeks and uses VideoDecoder.reset()', async () => {
  const env = installWebCodecsMocks();
  try {
    let activeSeekCalls = 0;
    let maxConcurrentSeeks = 0;
    let seekTargets = [];
    let packetIndex = 0;

    const mockDemuxer = {
      async open() {
        return {
          container: 'mkv',
          fileSize: 1024 * 1024,
          durationSec: 100,
          videoTrack: {
            trackNumber: 1,
            codecId: 'V_MPEGH/ISO/HEVC',
            codec: 'hvc1.1.6.L120.90',
            codecCandidates: ['hvc1.1.6.L120.90'],
            width: 1920,
            height: 1080,
          },
          audioTracks: [],
        };
      },
      async seek(sec) {
        activeSeekCalls += 1;
        maxConcurrentSeeks = Math.max(maxConcurrentSeeks, activeSeekCalls);
        seekTargets.push(sec);
        await new Promise((r) => setTimeout(r, 15));
        activeSeekCalls -= 1;
        packetIndex = 0;
        this._seekSec = sec;
      },
      async nextPacket() {
        const baseSec = this._seekSec || 0;
        const tsUs = Math.round((baseSec + packetIndex * 0.04) * 1e6);
        const isKey = packetIndex === 0;
        packetIndex += 1;
        return {
          type: 'video',
          trackNumber: 1,
          data: new Uint8Array([1, 2, 3]),
          timestampUs: tsUs,
          durationUs: 40000,
          isKeyframe: isKey,
          byteOffset: packetIndex * 100,
        };
      },
    };

    const engine = new WebCodecsEngine(createMockCanvas(), mockDemuxer);
    await engine.open();

    // Fire 3 rapid concurrent seeks: 20s, 40s, 60s
    const p1 = engine.seek(20);
    const p2 = engine.seek(40);
    const p3 = engine.seek(60);
    await Promise.all([p1, p2, p3]);

    assert.equal(maxConcurrentSeeks, 1, 'demuxer.seek must never run concurrently');
    assert.equal(seekTargets[0], 20);
    assert.equal(seekTargets[seekTargets.length - 1], 60, 'must coalesce to final target 60s');
    assert.ok(env.stats.videoResetCount >= 2, 'must reuse VideoDecoder via reset()');
    assert.equal(env.stats.videoCloseCount, 0, 'must not close/recreate healthy VideoDecoder on seek');

    engine.destroy();
  } finally {
    env.restore();
  }
});

test('WebCodecsEngine converts interleaved s16 AudioData, enforces monotonic laced audio PTS, and schedules gaplessly', async () => {
  const env = installWebCodecsMocks();
  try {
    let idx = 0;
    const packets = [
      { type: 'video', trackNumber: 1, data: new Uint8Array([1]), timestampUs: 0, durationUs: 40000, isKeyframe: true, byteOffset: 10 },
      // Two audio packets with identical duplicate timestamp (laced without DefaultDuration)
      { type: 'audio', trackNumber: 2, data: new Uint8Array([1]), timestampUs: 0, durationUs: 21333, isKeyframe: true, byteOffset: 20 },
      { type: 'audio', trackNumber: 2, data: new Uint8Array([2]), timestampUs: 0, durationUs: 21333, isKeyframe: true, byteOffset: 30 },
    ];

    const mockDemuxer = {
      async open() {
        return {
          container: 'mkv',
          fileSize: 1000,
          durationSec: 10,
          videoTrack: {
            trackNumber: 1,
            codecId: 'V_MPEGH/ISO/HEVC',
            codec: 'hvc1.1.6.L120.90',
            codecCandidates: ['hvc1.1.6.L120.90'],
            width: 1920,
            height: 1080,
          },
          audioTracks: [{
            trackNumber: 2,
            codecId: 'A_AAC',
            codec: 'mp4a.40.2',
            codecCandidates: ['mp4a.40.2'],
            sampleRate: 48000,
            channels: 2,
            isRawPcm: false,
          }],
        };
      },
      async nextPacket() {
        return idx < packets.length ? packets[idx++] : null;
      },
      async seek() {},
    };

    const engine = new WebCodecsEngine(createMockCanvas(), mockDemuxer);
    await engine.open();

    // Feed remaining packets and verify monotonic timestamps + gapless scheduling
    engine._playing = true;
    engine._anchorClock(0);
    await engine._pumpLoop();
    engine._scheduleAudio();

    assert.equal(env.stats.scheduledStarts.length, 2);
    const s0 = env.stats.scheduledStarts[0];
    const s1 = env.stats.scheduledStarts[1];
    assert.ok(Math.abs(s1.when - (s0.when + s0.dur)) < 1e-6, 'Audio buffers must schedule gaplessly back-to-back');

    engine.destroy();
  } finally {
    env.restore();
  }
});

test('WebCodecsEngine._pumpLoop enforces HARD_MAX_VIDEO_INFLIGHT even when audio queue is empty', async () => {
  const env = installWebCodecsMocks();
  try {
    // Override decode so VideoDecoder keeps decodeQueueSize elevated without immediately draining
    globalThis.VideoDecoder = class extends globalThis.VideoDecoder {
      decode() {
        this.decodeQueueSize += 1;
      }
    };

    let produced = 0;
    const mockDemuxer = {
      async open() {
        return {
          container: 'mkv',
          fileSize: 1000,
          durationSec: 10,
          videoTrack: {
            trackNumber: 1,
            codecId: 'V_MPEGH/ISO/HEVC',
            codec: 'hvc1.1.6.L120.90',
            codecCandidates: ['hvc1.1.6.L120.90'],
            width: 1920,
            height: 1080,
          },
          audioTracks: [{
            trackNumber: 2,
            codecId: 'A_AAC',
            codec: 'mp4a.40.2',
            codecCandidates: ['mp4a.40.2'],
            sampleRate: 48000,
            channels: 2,
            isRawPcm: false,
          }],
        };
      },
      async nextPacket() {
        produced += 1;
        return {
          type: 'video',
          trackNumber: 1,
          data: new Uint8Array([1]),
          timestampUs: produced * 40000,
          durationUs: 40000,
          isKeyframe: produced === 1,
          byteOffset: produced * 100,
        };
      },
      async seek() {},
    };

    const engine = new WebCodecsEngine(createMockCanvas(), mockDemuxer);
    // Avoid blocking _prerollFirstFrame when decode doesn't output
    engine._videoFrames.push({ timestamp: 0, displayWidth: 1920, displayHeight: 1080, close() {} });
    engine.metadata = await mockDemuxer.open();
    engine._videoConfig = { codec: 'hvc1.1.6.L120.90' };
    await engine._configureBestAudioTrack();
    engine._ensureAudioContext();
    engine._initDecoders();

    await engine._pumpLoop();
    assert.ok(engine._videoDecoder.decodeQueueSize <= 18, `Expected decodeQueueSize <= 18, got ${engine._videoDecoder.decodeQueueSize}`);

    engine.destroy();
  } finally {
    env.restore();
  }
});
