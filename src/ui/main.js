import { probeHevcSupport } from '../codec/codec-utils.js';
import { PlayerController } from '../player/player-controller.js';

const SPEED_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
const SEEK_DEBOUNCE_MS = 120;

const appRoot = document.getElementById('app');
const fileInput = document.getElementById('file-input');
const stageEl = document.getElementById('stage');
const canvasEl = document.getElementById('video-canvas');
const videoEl = document.getElementById('native-video');

const fileTitleEl = document.getElementById('file-title');
const fileSizeBadgeEl = document.getElementById('file-size-badge');
const engineBadgeEl = document.getElementById('engine-badge');
const audioEnableBtn = document.getElementById('audio-enable-btn');
const btnInspector = document.getElementById('btn-inspector');
const btnOpenTop = document.getElementById('btn-open-top');
const btnOpenLanding = document.getElementById('btn-open-landing');
const hevcStatusBadge = document.getElementById('hevc-status-badge');

const loadingOverlay = document.getElementById('loading-overlay');
const loadingText = document.getElementById('loading-text');
const feedbackBadge = document.getElementById('feedback-badge');
const toastEl = document.getElementById('toast');
const toastTextEl = document.getElementById('toast-text');
const toastCloseBtn = document.getElementById('toast-close');

const inspectorPanel = document.getElementById('inspector-panel');
const btnCloseInspector = document.getElementById('btn-close-inspector');
const inspFields = {
  engine: document.getElementById('insp-engine'),
  container: document.getElementById('insp-container'),
  filesize: document.getElementById('insp-filesize'),
  vcodec: document.getElementById('insp-vcodec'),
  res: document.getElementById('insp-res'),
  hw: document.getElementById('insp-hw'),
  acodec: document.getElementById('insp-acodec'),
  afmt: document.getElementById('insp-afmt'),
  dropped: document.getElementById('insp-dropped'),
  offset: document.getElementById('insp-offset'),
};

const seekContainer = document.getElementById('seek-container');
const seekBuffer = document.getElementById('seek-buffer');
const seekProgress = document.getElementById('seek-progress');
const seekThumb = document.getElementById('seek-thumb');
const seekTooltip = document.getElementById('seek-tooltip');

const btnPlay = document.getElementById('btn-play');
const iconPlay = document.getElementById('icon-play');
const iconPause = document.getElementById('icon-pause');
const btnBack10 = document.getElementById('btn-back10');
const btnFwd10 = document.getElementById('btn-fwd10');
const btnMute = document.getElementById('btn-mute');
const iconVolOn = document.getElementById('icon-vol-on');
const iconVolOff = document.getElementById('icon-vol-off');
const volumeSlider = document.getElementById('volume-slider');
const timeCurrentEl = document.getElementById('time-current');
const timeDurationEl = document.getElementById('time-duration');
const audioTrackSelect = document.getElementById('audio-track-select');
const speedSelect = document.getElementById('speed-select');
const btnFullscreen = document.getElementById('btn-fullscreen');
const iconFsEnter = document.getElementById('icon-fs-enter');
const iconFsExit = document.getElementById('icon-fs-exit');
const dropOverlay = document.getElementById('drop-overlay');

const controller = new PlayerController({ canvas: canvasEl, videoEl });

let isScrubbing = false;
let hideControlsTimer = 0;
let feedbackTimer = 0;
let toastTimer = 0;
let dragDepth = 0;

// Coalesced rapid fast-forward / rewind state
let pendingSeekTarget = null;
let pendingSeekAccumDelta = 0;
let seekDebounceTimer = 0;

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(2)} ${units[idx]}`;
}

function showLoading(message) {
  loadingText.textContent = message;
  loadingOverlay.hidden = false;
}

function hideLoading() {
  loadingOverlay.hidden = true;
}

function showFeedback(text) {
  clearTimeout(feedbackTimer);
  feedbackBadge.textContent = text;
  feedbackBadge.hidden = false;
  feedbackTimer = setTimeout(() => {
    feedbackBadge.hidden = true;
  }, 700);
}

function showToast(message, isError = false, sticky = false) {
  clearTimeout(toastTimer);
  toastTextEl.textContent = message;
  toastEl.classList.toggle('toast--error', isError);
  toastEl.hidden = false;
  if (!sticky) {
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, isError ? 12000 : 10000);
  }
}

toastCloseBtn.addEventListener('click', () => {
  toastEl.hidden = true;
});

function updatePlayPauseUI(playing) {
  iconPlay.hidden = playing;
  iconPause.hidden = !playing;
  resetAutoHideTimer();
}

function updateVolumeUI() {
  const muted = controller.isMuted() || controller.getVolume() === 0;
  iconVolOn.hidden = muted;
  iconVolOff.hidden = !muted;
  volumeSlider.value = String(controller.isMuted() ? 0 : controller.getVolume());
}

function updateAudioTrackSelector() {
  const tracks = controller.getAudioTracks();
  audioTrackSelect.textContent = '';
  if (tracks.length <= 1) {
    audioTrackSelect.hidden = true;
    return;
  }
  for (const t of tracks) {
    const opt = document.createElement('option');
    opt.value = String(t.trackNumber);
    const labelParts = [
      t.name || `Track ${t.trackNumber}`,
      t.language && t.language !== 'und' ? t.language.toUpperCase() : '',
      t.codec || '',
    ].filter(Boolean);
    opt.textContent = labelParts.join(' · ');
    if (t.selected) opt.selected = true;
    audioTrackSelect.appendChild(opt);
  }
  audioTrackSelect.hidden = false;
}

function updateTimelineUI(currentTime, duration) {
  const dur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const cur = Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0;
  const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;

  seekProgress.style.width = `${pct}%`;
  seekThumb.style.left = `${pct}%`;
  seekContainer.setAttribute('aria-valuemax', String(Math.round(dur)));
  seekContainer.setAttribute('aria-valuenow', String(Math.round(cur)));

  const bufAhead = controller.getBufferedAheadSec();
  const bufPct = dur > 0 ? Math.min(100, ((cur + bufAhead) / dur) * 100) : 0;
  seekBuffer.style.width = `${bufPct}%`;

  timeCurrentEl.textContent = formatTime(cur);
  timeDurationEl.textContent = formatTime(dur);
}

function updateInspector(stats) {
  if (!stats) return;
  inspFields.engine.textContent = stats.engine || '—';
  inspFields.container.textContent = (stats.container || '—').toUpperCase();
  inspFields.filesize.textContent = formatBytes(stats.fileSize);
  inspFields.vcodec.textContent = stats.videoCodec || '—';
  inspFields.res.textContent = stats.width && stats.height ? `${stats.width}x${stats.height}` : '—';
  inspFields.hw.textContent = stats.hardwareAcceleration || '—';
  inspFields.acodec.textContent = stats.audioCodec || 'none';
  inspFields.afmt.textContent = stats.sampleRate ? `${stats.sampleRate} Hz / ${stats.channels}ch` : '—';
  inspFields.dropped.textContent = String(stats.droppedFrames || 0);
  inspFields.offset.textContent = stats.byteOffset > 0 ? formatBytes(stats.byteOffset) : '—';
}

function resetAutoHideTimer() {
  appRoot.classList.remove('controls-hidden');
  clearTimeout(hideControlsTimer);
  if (controller.isPlaying() && !isScrubbing && inspectorPanel.hidden) {
    hideControlsTimer = setTimeout(() => {
      appRoot.classList.add('controls-hidden');
    }, 2800);
  }
}

function clearPendingSeek() {
  clearTimeout(seekDebounceTimer);
  pendingSeekTarget = null;
  pendingSeekAccumDelta = 0;
}

function queueRelativeSeek(deltaSec) {
  if (!controller.hasMedia()) return;
  const dur = controller.getDuration();
  const base = pendingSeekTarget !== null ? pendingSeekTarget : controller.getCurrentTime();
  const target = dur > 0
    ? Math.max(0, Math.min(dur, base + deltaSec))
    : Math.max(0, base + deltaSec);

  pendingSeekTarget = target;
  pendingSeekAccumDelta += deltaSec;

  const sign = pendingSeekAccumDelta >= 0 ? '+' : '';
  showFeedback(`${sign}${Math.round(pendingSeekAccumDelta)}s`);
  updateTimelineUI(target, dur);

  clearTimeout(seekDebounceTimer);
  seekDebounceTimer = setTimeout(() => {
    const finalTarget = pendingSeekTarget;
    pendingSeekTarget = null;
    pendingSeekAccumDelta = 0;
    if (finalTarget !== null) {
      controller.seek(finalTarget);
    }
  }, SEEK_DEBOUNCE_MS);
}

async function openSelectedFile(file) {
  if (!file) return;
  clearPendingSeek();
  appRoot.classList.remove('is-empty');
  toastEl.hidden = true;
  audioEnableBtn.hidden = true;
  audioTrackSelect.hidden = true;
  fileTitleEl.textContent = file.name || 'Local Video';
  document.title = `${file.name} — HEVC Stream Player`;

  if (file.size > 0) {
    fileSizeBadgeEl.textContent = formatBytes(file.size);
    fileSizeBadgeEl.hidden = false;
  } else {
    fileSizeBadgeEl.hidden = true;
  }
  engineBadgeEl.hidden = true;

  showLoading(`Opening ${file.name}...`);
  try {
    const result = await controller.openFile(file);
    hideLoading();
    if (result && result.engine) {
      engineBadgeEl.textContent = result.engine;
      engineBadgeEl.hidden = false;
    }
    updateAudioTrackSelector();
    updateInspector(controller.getStats());
    await controller.play();
  } catch (err) {
    hideLoading();
    console.error('Failed to open file:', err);
    showToast(err.message || 'Unable to open video file.', true);
  }
}

async function openMediaUrl(url) {
  if (!url) return;
  clearPendingSeek();
  appRoot.classList.remove('is-empty');
  toastEl.hidden = true;
  audioEnableBtn.hidden = true;
  audioTrackSelect.hidden = true;
  fileTitleEl.textContent = url;
  fileSizeBadgeEl.hidden = true;
  engineBadgeEl.hidden = true;

  showLoading('Connecting to media stream...');
  try {
    const result = await controller.openUrl(url);
    hideLoading();
    if (result && result.engine) {
      engineBadgeEl.textContent = result.engine;
      engineBadgeEl.hidden = false;
    }
    updateAudioTrackSelector();
    updateInspector(controller.getStats());
    await controller.play();
  } catch (err) {
    hideLoading();
    console.error('Failed to open URL:', err);
    showToast(err.message || 'Unable to play media URL.', true);
  }
}

// Controller Events
controller.addEventListener('loadedmetadata', (e) => {
  const d = e.detail;
  updateTimelineUI(0, d.durationSec);
  if (d.fileSize > 0) {
    fileSizeBadgeEl.textContent = formatBytes(d.fileSize);
    fileSizeBadgeEl.hidden = false;
  }
  updateAudioTrackSelector();
  updateInspector(controller.getStats());
});

controller.addEventListener('timeupdate', (e) => {
  if (!isScrubbing && pendingSeekTarget === null) {
    updateTimelineUI(e.detail.currentTime, e.detail.duration);
  }
});

controller.addEventListener('play', () => updatePlayPauseUI(true));
controller.addEventListener('pause', () => updatePlayPauseUI(false));
controller.addEventListener('ended', () => {
  updatePlayPauseUI(false);
  appRoot.classList.remove('controls-hidden');
});

controller.addEventListener('seeking', () => showLoading('Seeking...'));
controller.addEventListener('seeked', () => hideLoading());

controller.addEventListener('audiostate', (e) => {
  const state = e.detail && e.detail.state;
  audioEnableBtn.hidden = state !== 'suspended';
});

controller.addEventListener('warning', (e) => {
  if (e.detail && e.detail.message) {
    const isAudioWarn = e.detail.message.toLowerCase().includes('audio');
    showToast(e.detail.message, false, isAudioWarn);
  }
});

controller.addEventListener('error', (e) => {
  hideLoading();
  if (e.detail && e.detail.message) showToast(e.detail.message, true);
});

controller.addEventListener('stats', (e) => {
  if (!inspectorPanel.hidden) {
    updateInspector(e.detail);
  }
});

// Resume AudioContext on any user interaction while media is active
const unlockAudioOnGesture = () => {
  if (controller.hasMedia()) {
    controller.resumeAudio();
  }
};
window.addEventListener('pointerdown', unlockAudioOnGesture, { passive: true });
window.addEventListener('keydown', unlockAudioOnGesture, { passive: true });

audioEnableBtn.addEventListener('click', async () => {
  const state = await controller.resumeAudio();
  if (state === 'running') {
    audioEnableBtn.hidden = true;
    showFeedback('Audio On');
  }
});

engineBadgeEl.addEventListener('click', async () => {
  if (!controller.hasMedia()) return;
  const targetEngine = controller.getEngineName() === 'WebCodecs' ? 'Native' : 'WebCodecs';
  showLoading(`Switching to ${targetEngine} engine...`);
  try {
    const res = await controller.switchEngine(targetEngine);
    hideLoading();
    if (res && res.engine) {
      engineBadgeEl.textContent = res.engine;
      updateAudioTrackSelector();
      updateInspector(controller.getStats());
      showFeedback(res.engine);
    }
  } catch (err) {
    hideLoading();
    showToast(`Could not switch to ${targetEngine}: ${err.message || err}`, true);
  }
});

audioTrackSelect.addEventListener('change', async () => {
  const trackNum = Number(audioTrackSelect.value);
  if (!Number.isFinite(trackNum)) return;
  showLoading('Switching audio track...');
  try {
    await controller.selectAudioTrack(trackNum);
    hideLoading();
    updateAudioTrackSelector();
    updateInspector(controller.getStats());
  } catch (err) {
    hideLoading();
    showToast(`Failed to switch audio track: ${err.message || err}`, true);
  }
});

// File Pickers & Buttons
const triggerFileDialog = () => {
  fileInput.value = '';
  fileInput.click();
};

btnOpenLanding.addEventListener('click', triggerFileDialog);
btnOpenTop.addEventListener('click', triggerFileDialog);

fileInput.addEventListener('change', () => {
  const file = fileInput.files && fileInput.files[0];
  if (file) openSelectedFile(file);
});

btnPlay.addEventListener('click', () => controller.togglePlay());
btnBack10.addEventListener('click', () => queueRelativeSeek(-10));
btnFwd10.addEventListener('click', () => queueRelativeSeek(10));

btnMute.addEventListener('click', () => {
  controller.setMuted(!controller.isMuted());
  updateVolumeUI();
  showFeedback(controller.isMuted() ? 'Muted' : `${Math.round(controller.getVolume() * 100)}%`);
});

volumeSlider.addEventListener('input', () => {
  const val = Number(volumeSlider.value);
  controller.setMuted(val === 0);
  controller.setVolume(val);
  updateVolumeUI();
});

speedSelect.addEventListener('change', () => {
  const rate = Number(speedSelect.value);
  controller.setPlaybackRate(rate);
  showFeedback(`${rate}x`);
});

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    appRoot.requestFullscreen().catch(() => {});
  } else {
    document.exitFullscreen().catch(() => {});
  }
}

btnFullscreen.addEventListener('click', toggleFullscreen);

document.addEventListener('fullscreenchange', () => {
  const isFs = Boolean(document.fullscreenElement);
  iconFsEnter.hidden = isFs;
  iconFsExit.hidden = !isFs;
});

function toggleInspector() {
  inspectorPanel.hidden = !inspectorPanel.hidden;
  if (!inspectorPanel.hidden) {
    updateInspector(controller.getStats());
  }
  resetAutoHideTimer();
}

btnInspector.addEventListener('click', toggleInspector);
btnCloseInspector.addEventListener('click', () => {
  inspectorPanel.hidden = true;
});

// Click canvas/video surface to toggle play/pause; double-click for fullscreen
const onSurfaceClick = (e) => {
  if (e.target !== canvasEl && e.target !== videoEl && e.target !== stageEl) return;
  if (controller.hasMedia()) controller.togglePlay();
};
const onSurfaceDblClick = (e) => {
  if (e.target !== canvasEl && e.target !== videoEl && e.target !== stageEl) return;
  toggleFullscreen();
};

stageEl.addEventListener('click', onSurfaceClick);
stageEl.addEventListener('dblclick', onSurfaceDblClick);

// Seekbar pointer scrubbing & hover tooltip
function ratioFromClientX(clientX) {
  const rect = seekContainer.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
}

seekContainer.addEventListener('pointermove', (e) => {
  const dur = controller.getDuration();
  const ratio = ratioFromClientX(e.clientX);
  if (dur > 0) {
    seekTooltip.textContent = formatTime(ratio * dur);
    seekTooltip.style.left = `${ratio * 100}%`;
    seekTooltip.hidden = false;
  }
  if (isScrubbing && dur > 0) {
    updateTimelineUI(ratio * dur, dur);
  }
});

seekContainer.addEventListener('pointerleave', () => {
  if (!isScrubbing) seekTooltip.hidden = true;
});

seekContainer.addEventListener('pointerdown', (e) => {
  if (!controller.hasMedia() || controller.getDuration() <= 0) return;
  clearPendingSeek();
  isScrubbing = true;
  seekContainer.classList.add('is-dragging');
  seekContainer.setPointerCapture(e.pointerId);
  const ratio = ratioFromClientX(e.clientX);
  updateTimelineUI(ratio * controller.getDuration(), controller.getDuration());
});

seekContainer.addEventListener('pointerup', (e) => {
  if (!isScrubbing) return;
  isScrubbing = false;
  seekContainer.classList.remove('is-dragging');
  seekTooltip.hidden = true;
  const dur = controller.getDuration();
  if (dur > 0) {
    const ratio = ratioFromClientX(e.clientX);
    controller.seek(ratio * dur);
  }
});

// Mouse activity auto-hide
stageEl.addEventListener('mousemove', resetAutoHideTimer);
stageEl.addEventListener('mousedown', resetAutoHideTimer);

// Full-window Drag & Drop
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth += 1;
  dropOverlay.hidden = false;
});

window.addEventListener('dragover', (e) => {
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});

window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.hidden = true;
});

window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) openSelectedFile(file);
});

// Keyboard Shortcuts
function stepSpeed(delta) {
  const cur = controller.getPlaybackRate();
  let idx = SPEED_OPTIONS.findIndex((s) => Math.abs(s - cur) < 0.01);
  if (idx === -1) idx = SPEED_OPTIONS.indexOf(1);
  const nextIdx = Math.max(0, Math.min(SPEED_OPTIONS.length - 1, idx + delta));
  const nextRate = SPEED_OPTIONS[nextIdx];
  controller.setPlaybackRate(nextRate);
  speedSelect.value = String(nextRate);
  showFeedback(`${nextRate}x`);
}

window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (!controller.hasMedia()) return;

  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'SELECT' || tag === 'INPUT') {
    if (e.key !== ' ' && e.key !== 'Escape') return;
  }

  switch (e.key) {
    case ' ':
    case 'k':
    case 'K':
      e.preventDefault();
      controller.togglePlay();
      showFeedback(controller.isPlaying() ? 'Pause' : 'Play');
      break;
    case 'ArrowLeft':
      e.preventDefault();
      queueRelativeSeek(-5);
      break;
    case 'ArrowRight':
      e.preventDefault();
      queueRelativeSeek(5);
      break;
    case 'j':
    case 'J':
      e.preventDefault();
      queueRelativeSeek(-10);
      break;
    case 'l':
    case 'L':
      e.preventDefault();
      queueRelativeSeek(10);
      break;
    case 'ArrowUp':
      e.preventDefault();
      controller.setMuted(false);
      controller.setVolume(controller.getVolume() + 0.05);
      updateVolumeUI();
      showFeedback(`Vol ${Math.round(controller.getVolume() * 100)}%`);
      break;
    case 'ArrowDown':
      e.preventDefault();
      controller.setVolume(controller.getVolume() - 0.05);
      updateVolumeUI();
      showFeedback(`Vol ${Math.round(controller.getVolume() * 100)}%`);
      break;
    case 'm':
    case 'M':
      e.preventDefault();
      controller.setMuted(!controller.isMuted());
      updateVolumeUI();
      showFeedback(controller.isMuted() ? 'Muted' : 'Unmuted');
      break;
    case 'f':
    case 'F':
      e.preventDefault();
      toggleFullscreen();
      break;
    case '[':
    case '<':
      e.preventDefault();
      stepSpeed(-1);
      break;
    case ']':
    case '>':
      e.preventDefault();
      stepSpeed(1);
      break;
    case 'i':
    case 'I':
      e.preventDefault();
      toggleInspector();
      break;
    default:
      if (e.key >= '0' && e.key <= '9') {
        const dur = controller.getDuration();
        if (dur > 0) {
          e.preventDefault();
          clearPendingSeek();
          const pct = Number(e.key) / 10;
          controller.seek(dur * pct);
          showFeedback(`${Number(e.key) * 10}%`);
        }
      }
      break;
  }

  resetAutoHideTimer();
});

// Startup: Probe hardware HEVC capability & handle ?url= parameter
(async () => {
  const support = await probeHevcSupport();
  if (!support.webcodecsAvailable) {
    hevcStatusBadge.textContent = 'WebCodecs API unavailable in this browser';
    hevcStatusBadge.className = 'hw-badge hw-badge--warn';
  } else if (support.supported8Bit && support.supported10Bit) {
    hevcStatusBadge.textContent = 'HEVC 8-bit & 10-bit Hardware Decode Ready';
    hevcStatusBadge.className = 'hw-badge hw-badge--ready';
  } else if (support.supported8Bit) {
    hevcStatusBadge.textContent = 'HEVC 8-bit Ready (10-bit may depend on GPU driver)';
    hevcStatusBadge.className = 'hw-badge hw-badge--ready';
  } else {
    hevcStatusBadge.textContent = 'HEVC Hardware Decoder Not Detected (check GPU / OS codec support)';
    hevcStatusBadge.className = 'hw-badge hw-badge--warn';
  }

  const params = new URLSearchParams(window.location.search);
  const mediaUrl = params.get('url');
  if (mediaUrl) {
    openMediaUrl(mediaUrl);
  }
})();
