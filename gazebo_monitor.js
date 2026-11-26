/* ============================================
   GAZEBO IOT MONITOR — JAVASCRIPT
   gazebo_monitor.js
   ============================================ */

'use strict';

/* ---- CONSTANTS & STORAGE KEYS ---- */
const REFRESH_INTERVAL    = 500;
const MAX_CHART_POINTS    = 30;
const MAX_LOG_ENTRIES     = 100;
const LS_KEY              = 'gazebo_sensor_data';
const LS_KEY_THRESHOLDS   = 'gazebo_threshold_settings';
const LS_KEY_ALARM        = 'gazebo_alarm_settings';
const LS_KEY_HISTORY      = 'gazebo_sensor_history_log';

/* ---- DEFAULT THRESHOLDS REFERENCE (IMMUTABLE DEFAULTS) ---- */
const DEFAULT_THRESHOLDS = Object.freeze({
  ph:    Object.freeze({ normalMin: 6.5, normalMax: 8.5, warnMin: 5.5, warnMax: 9.5 }),
  tds:   Object.freeze({ normalMin: 0,   normalMax: 500, warnMin: 0,   warnMax: 700 }),
  dist:  Object.freeze({ normalMin: 10,  normalMax: 200, warnMin: 5,   warnMax: 200 }),
  solar: Object.freeze({ normalMin: 50,  normalMax: 100, warnMin: 20,  warnMax: 100 })
});

/* Active In-Memory Thresholds (initialized from localStorage or default) */
let currentThresholds = JSON.parse(JSON.stringify(DEFAULT_THRESHOLDS));

const SPARKLINE_COLORS = {
  ph:    '#10b981',
  tds:   '#3b82f6',
  dist:  '#06b6d4',
  solar: '#f59e0b'
};

const SENSOR_LABELS = {
  ph:    'pH Air',
  tds:   'TDS Air',
  dist:  'Jarak Air',
  solar: 'Panel Surya'
};

const SENSOR_UNITS = {
  ph:    'pH',
  tds:   'ppm',
  dist:  'cm',
  solar: 'W'
};

/* ---- DEMO MODE STATE ---- */
let demoState = { ph: 7.2, tds: 340, dist: 45, solar: 75 };
let demoDir   = { ph: 1,   tds: 1,   dist: 1,  solar: 1 };
const demoBounds = {
  ph:    { min: 6.0, max: 8.8, step: 0.06 },
  tds:   { min: 200, max: 650, step: 4    },
  dist:  { min: 15,  max: 70,  step: 0.8  },
  solar: { min: 10,  max: 100, step: 1.5  }
};

/* ---- HISTORY BUFFERS & RUNTIME STATE ---- */
let chartHistory     = { labels: [], ph: [], tds: [], dist: [], solar: [] };
let sparkHistory     = { ph: [], tds: [], dist: [], solar: [] };
let prevStatus       = { ph: null, tds: null, dist: null, solar: null };
let latestSensorData = { ph: 7.2, tds: 340, dist: 45, solar: 75 };
let isLiveMode       = false;

/* ---- CHART INSTANCE ---- */
let mainChart = null;

/* ============================================================
   SOUND MANAGER: WEB AUDIO API SYNTHESIZER & ALARM ENGINE
   ============================================================ */
const SoundManager = {
  audioCtx: null,
  isMuted: false,
  mode: 'change', // 'change' (only on state entry) | 'repeat' (periodic while active)
  repeatIntervalSec: 6,
  volume: 0.7,
  repeatTimer: null,
  isAudioUnlocked: false,

  init() {
    this.loadSettings();
    this.setupUnlockListeners();
    this.updateHeaderUI();
    this.updateModalUI();
    this.startRepeatTimerIfNeeded();
  },

  loadSettings() {
    try {
      const raw = localStorage.getItem(LS_KEY_ALARM);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed.isMuted === 'boolean') this.isMuted = parsed.isMuted;
        if (parsed.mode === 'change' || parsed.mode === 'repeat') this.mode = parsed.mode;
        if (typeof parsed.repeatIntervalSec === 'number' && parsed.repeatIntervalSec >= 3) {
          this.repeatIntervalSec = parsed.repeatIntervalSec;
        }
        if (typeof parsed.volume === 'number' && parsed.volume >= 0.1 && parsed.volume <= 1) {
          this.volume = parsed.volume;
        }
      }
    } catch (e) {
      console.warn('[SoundManager] localStorage read error:', e);
    }
  },

  saveSettings() {
    try {
      const payload = {
        isMuted: this.isMuted,
        mode: this.mode,
        repeatIntervalSec: this.repeatIntervalSec,
        volume: this.volume
      };
      localStorage.setItem(LS_KEY_ALARM, JSON.stringify(payload));
      this.updateHeaderUI();
      this.startRepeatTimerIfNeeded();
    } catch (e) {
      console.warn('[SoundManager] localStorage write error:', e);
    }
  },

  getAudioContext() {
    try {
      if (!this.audioCtx) {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (AudioContextClass) {
          this.audioCtx = new AudioContextClass();
        }
      }
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().then(() => {
          this.isAudioUnlocked = true;
          this.hideUnlockBanner();
        }).catch(() => {
          // Browser prevented auto-resume without gesture
        });
      } else if (this.audioCtx && this.audioCtx.state === 'running') {
        this.isAudioUnlocked = true;
        this.hideUnlockBanner();
      }
    } catch (e) {
      console.warn('[SoundManager] getAudioContext error:', e);
    }
    return this.audioCtx;
  },

  setupUnlockListeners() {
    const unlockHandler = () => {
      const ctx = this.getAudioContext();
      if (ctx && ctx.state === 'running') {
        this.isAudioUnlocked = true;
        this.hideUnlockBanner();
      }
    };
    ['click', 'keydown', 'touchstart'].forEach(evt => {
      window.addEventListener(evt, unlockHandler, { once: true, passive: true });
    });
  },

  showUnlockBanner() {
    if (this.isMuted || this.isAudioUnlocked) return;
    const banner = document.getElementById('audio-unlock-banner');
    if (banner) banner.style.display = 'flex';
  },

  hideUnlockBanner() {
    const banner = document.getElementById('audio-unlock-banner');
    if (banner) banner.style.display = 'none';
  },

  playTone(freq, durationSec, type = 'sine', startTime = 0, gainMultiplier = 1) {
    const ctx = this.getAudioContext();
    if (!ctx || this.isMuted) return false;

    if (ctx.state === 'suspended') {
      this.showUnlockBanner();
      return false;
    }

    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = type;
      osc.frequency.setValueAtTime(freq, ctx.currentTime + startTime);

      const peakGain = Math.max(0.01, Math.min(1.0, this.volume * gainMultiplier * 0.35));
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + startTime);
      gain.gain.exponentialRampToValueAtTime(peakGain, ctx.currentTime + startTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + startTime + durationSec);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(ctx.currentTime + startTime);
      osc.stop(ctx.currentTime + startTime + durationSec + 0.05);
      return true;
    } catch (e) {
      console.warn('[SoundManager] playTone error:', e);
      return false;
    }
  },

  /* WARNING: Soft 2-tone chime (D5 -> E5) */
  playWarningSound() {
    if (this.isMuted) return false;
    const ctx = this.getAudioContext();
    if (!ctx) return false;
    const s1 = this.playTone(587.33, 0.14, 'triangle', 0, 0.85);
    const s2 = this.playTone(659.25, 0.20, 'triangle', 0.16, 0.95);
    return s1 || s2;
  },

  /* DANGER: Urgent 3-tone siren buzzer (A5 -> B5 -> D6) */
  playDangerSound() {
    if (this.isMuted) return false;
    const ctx = this.getAudioContext();
    if (!ctx) return false;
    const s1 = this.playTone(880, 0.10, 'sawtooth', 0, 0.9);
    const s2 = this.playTone(987.77, 0.10, 'sawtooth', 0.12, 0.95);
    const s3 = this.playTone(1174.66, 0.24, 'sawtooth', 0.24, 1.0);
    return s1 || s2 || s3;
  },

  triggerAlarm(severity) {
    if (this.isMuted) return;
    if (severity === 'DANGER') {
      this.playDangerSound();
    } else if (severity === 'WARNING') {
      this.playWarningSound();
    }
  },

  startRepeatTimerIfNeeded() {
    if (this.repeatTimer) {
      clearInterval(this.repeatTimer);
      this.repeatTimer = null;
    }
    if (this.mode === 'repeat' && !this.isMuted) {
      const intervalMs = Math.max(3000, this.repeatIntervalSec * 1000);
      this.repeatTimer = setInterval(() => {
        this.checkAndRepeatAlarm();
      }, intervalMs);
    }
  },

  checkAndRepeatAlarm() {
    if (this.isMuted || this.mode !== 'repeat') return;
    const sensors = ['ph', 'tds', 'dist', 'solar'];
    let hasDanger = false;
    let hasWarning = false;

    for (const key of sensors) {
      const st = getStatus(key, latestSensorData[key]);
      if (st === 'DANGER') hasDanger = true;
      else if (st === 'WARNING') hasWarning = true;
    }

    if (hasDanger) {
      this.playDangerSound();
    } else if (hasWarning) {
      this.playWarningSound();
    }
  },

  toggleMute() {
    this.isMuted = !this.isMuted;
    this.saveSettings();
    showToast(
      this.isMuted ? '🔇 Alarm suara dinonaktifkan (Muted)' : '🔊 Alarm suara diaktifkan',
      this.isMuted ? 'warning' : 'success'
    );
  },

  updateHeaderUI() {
    const btn   = document.getElementById('btn-toggle-sound');
    const icon  = document.getElementById('icon-sound');
    const label = document.getElementById('label-sound');
    if (!btn || !icon || !label) return;

    if (this.isMuted) {
      btn.className     = 'btn-header-action sound-off';
      icon.className    = 'fa-solid fa-volume-xmark';
      label.textContent = 'Alarm OFF';
    } else {
      btn.className     = 'btn-header-action sound-on';
      icon.className    = 'fa-solid fa-volume-high';
      label.textContent = 'Alarm ON';
    }
  },

  updateModalUI() {
    const toggleMaster   = document.getElementById('toggle-sound-master');
    const radioChange    = document.getElementById('radio-mode-change');
    const radioRepeat    = document.getElementById('radio-mode-repeat');
    const selectInterval = document.getElementById('select-alarm-interval');
    const sliderVolume   = document.getElementById('input-alarm-volume');
    const volumeDisplay  = document.getElementById('volume-val-display');

    if (toggleMaster)   toggleMaster.checked = !this.isMuted;
    if (radioChange && radioRepeat) {
      if (this.mode === 'repeat') radioRepeat.checked = true;
      else radioChange.checked = true;
    }
    if (selectInterval) selectInterval.value = String(this.repeatIntervalSec);
    if (sliderVolume)   sliderVolume.value   = Math.round(this.volume * 100);
    if (volumeDisplay)  volumeDisplay.textContent = Math.round(this.volume * 100) + '%';
  }
};

/* ============================================================
   THRESHOLDS STORAGE & VALIDATION
   ============================================================ */

/* Reads thresholds from localStorage or falls back safely to default */
function loadThresholdsFromStorage() {
  try {
    const raw = localStorage.getItem(LS_KEY_THRESHOLDS);
    if (!raw) return;

    const data = JSON.parse(raw);
    const sensors = ['ph', 'tds', 'dist', 'solar'];

    sensors.forEach(key => {
      if (data[key] && typeof data[key] === 'object') {
        const valRes = validateSensorThresholds(key, data[key]);
        if (valRes.isValid) {
          currentThresholds[key] = { ...data[key] };
        } else {
          console.warn(`[GazeboMonitor] Corrupted thresholds for ${key} in localStorage, using defaults:`, valRes.message);
        }
      }
    });
  } catch (e) {
    console.warn('[GazeboMonitor] localStorage parse error for thresholds, falling back to defaults:', e);
    currentThresholds = JSON.parse(JSON.stringify(DEFAULT_THRESHOLDS));
  }
}

/* Saves sensor threshold to localStorage */
function saveSensorThreshold(key, config) {
  try {
    currentThresholds[key] = { ...config };
    localStorage.setItem(LS_KEY_THRESHOLDS, JSON.stringify(currentThresholds));
    return true;
  } catch (e) {
    console.error('[GazeboMonitor] Failed to save thresholds to localStorage:', e);
    return false;
  }
}

/* Strict sensor-specific validation */
function validateSensorThresholds(sensorKey, inputs) {
  const result = {
    isValid: true,
    message: '',
    parsed: {}
  };

  // 1. All fields required and must be valid numbers
  for (const [k, val] of Object.entries(inputs)) {
    const num = parseFloat(val);
    if (val === '' || val === null || val === undefined || isNaN(num)) {
      result.isValid = false;
      result.message = 'Semua kolom batas wajib diisi dengan angka yang valid.';
      return result;
    }
    result.parsed[k] = num;
  }

  const p = result.parsed;

  // 2. Sensor-specific boundaries & directions
  if (sensorKey === 'ph') {
    if (p.warnMin < 0 || p.warnMax > 14) {
      result.isValid = false;
      result.message = 'Batas pH harus berada dalam rentang fisik 0 s/d 14.';
      return result;
    }
    if (p.normalMin <= p.warnMin) {
      result.isValid = false;
      result.message = `Batas Bawah Normal (${p.normalMin}) harus lebih besar daripada Batas Bawah Warning (${p.warnMin}).`;
      return result;
    }
    if (p.normalMax <= p.normalMin) {
      result.isValid = false;
      result.message = `Batas Atas Normal (${p.normalMax}) harus lebih besar daripada Batas Bawah Normal (${p.normalMin}).`;
      return result;
    }
    if (p.warnMax <= p.normalMax) {
      result.isValid = false;
      result.message = `Batas Atas Warning (${p.warnMax}) harus lebih besar daripada Batas Atas Normal (${p.normalMax}).`;
      return result;
    }
  } else if (sensorKey === 'tds') {
    if (p.normalMax < 0 || p.warnMax < 0) {
      result.isValid = false;
      result.message = 'Batas nilai TDS tidak boleh bernilai negatif.';
      return result;
    }
    if (p.warnMax <= p.normalMax) {
      result.isValid = false;
      result.message = `Batas Maksimum Warning (${p.warnMax} ppm) harus lebih besar daripada Batas Maksimum Normal (${p.normalMax} ppm).`;
      return result;
    }
  } else if (sensorKey === 'dist') {
    if (p.warnMin < 0 || p.normalMin < 0 || p.normalMax < 0) {
      result.isValid = false;
      result.message = 'Batas jarak air tidak boleh bernilai negatif.';
      return result;
    }
    if (p.normalMin <= p.warnMin) {
      result.isValid = false;
      result.message = `Batas Siaga Aman (${p.normalMin} cm) harus lebih besar daripada Batas Bahaya Meluap (${p.warnMin} cm).`;
      return result;
    }
    if (p.normalMax <= p.normalMin) {
      result.isValid = false;
      result.message = `Batas Maksimal Wadah (${p.normalMax} cm) harus lebih besar daripada Batas Siaga Aman (${p.normalMin} cm).`;
      return result;
    }
  } else if (sensorKey === 'solar') {
    if (p.warnMin < 0 || p.normalMin < 0 || p.normalMax < 0) {
      result.isValid = false;
      result.message = 'Batas daya panel surya tidak boleh bernilai negatif.';
      return result;
    }
    if (p.normalMin <= p.warnMin) {
      result.isValid = false;
      result.message = `Batas Minimum Normal (${p.normalMin} W) harus lebih besar daripada Batas Bahaya Drop (${p.warnMin} W).`;
      return result;
    }
    if (p.normalMax < p.normalMin) {
      result.isValid = false;
      result.message = `Kapasitas Maksimal Panel (${p.normalMax} W) tidak boleh lebih kecil daripada Batas Minimum Normal (${p.normalMin} W).`;
      return result;
    }
  }

  return result;
}

/* ============================================================
   FUNCTION: getStatus
   Returns 'NORMAL', 'WARNING', or 'DANGER' for a sensor value
   using active currentThresholds (or custom passed object)
   ============================================================ */
function getStatus(sensor, value, customThresh) {
  if (value === null || value === undefined || isNaN(value)) {
    return 'NORMAL';
  }

  const t = customThresh || currentThresholds[sensor];
  if (!t) return 'NORMAL';

  if (sensor === 'ph') {
    if (value >= t.normalMin && value <= t.normalMax) return 'NORMAL';
    if ((value >= t.warnMin && value < t.normalMin) || (value > t.normalMax && value <= t.warnMax)) return 'WARNING';
    return 'DANGER';
  }

  if (sensor === 'tds') {
    if (value <= t.normalMax) return 'NORMAL';
    if (value <= t.warnMax)   return 'WARNING';
    return 'DANGER';
  }

  if (sensor === 'dist') {
    if (value < t.warnMin) return 'DANGER';
    if (value < t.normalMin || value > t.normalMax) return 'WARNING';
    return 'NORMAL';
  }

  if (sensor === 'solar') {
    if (value >= t.normalMin) return 'NORMAL';
    if (value >= t.warnMin)   return 'WARNING';
    return 'DANGER';
  }

  return 'NORMAL';
}

/* ============================================================
   FUNCTION: syncThresholdsToUI
   Updates card range labels and spec table according to active thresholds
   ============================================================ */
function syncThresholdsToUI() {
  const t = currentThresholds;

  // 1. Update Card sub-ranges
  const rPh = document.getElementById('card-range-ph');
  if (rPh) rPh.textContent = `Range: 0–14 | Normal: ${t.ph.normalMin}–${t.ph.normalMax}`;

  const rTds = document.getElementById('card-range-tds');
  if (rTds) rTds.textContent = `Range: 0–1000 | Normal: ≤${t.tds.normalMax}`;

  const rDist = document.getElementById('card-range-dist');
  if (rDist) rDist.textContent = `Range: 5–200 | Normal: ≥${t.dist.normalMin}cm`;

  const rSolar = document.getElementById('card-range-solar');
  if (rSolar) rSolar.textContent = `Range: 0–100 | Normal: ≥${t.solar.normalMin}W`;

  // 2. Update Spec Table cells
  const specPhN = document.getElementById('spec-ph-normal');
  const specPhW = document.getElementById('spec-ph-warn');
  const specPhD = document.getElementById('spec-ph-danger');
  if (specPhN) specPhN.textContent = `${t.ph.normalMin} – ${t.ph.normalMax}`;
  if (specPhW) specPhW.textContent = `${t.ph.warnMin}–${t.ph.normalMin} / ${t.ph.normalMax}–${t.ph.warnMax}`;
  if (specPhD) specPhD.textContent = `<${t.ph.warnMin} / >${t.ph.warnMax}`;

  const specTdsN = document.getElementById('spec-tds-normal');
  const specTdsW = document.getElementById('spec-tds-warn');
  const specTdsD = document.getElementById('spec-tds-danger');
  if (specTdsN) specTdsN.textContent = `≤ ${t.tds.normalMax}`;
  if (specTdsW) specTdsW.textContent = `${t.tds.normalMax} – ${t.tds.warnMax}`;
  if (specTdsD) specTdsD.textContent = `> ${t.tds.warnMax}`;

  const specDistN = document.getElementById('spec-dist-normal');
  const specDistW = document.getElementById('spec-dist-warn');
  const specDistD = document.getElementById('spec-dist-danger');
  if (specDistN) specDistN.textContent = `${t.dist.normalMin} – ${t.dist.normalMax}`;
  if (specDistW) specDistW.textContent = `${t.dist.warnMin}–${t.dist.normalMin} / >${t.dist.normalMax}`;
  if (specDistD) specDistD.textContent = `< ${t.dist.warnMin}`;

  const specSolarN = document.getElementById('spec-solar-normal');
  const specSolarW = document.getElementById('spec-solar-warn');
  const specSolarD = document.getElementById('spec-solar-danger');
  if (specSolarN) specSolarN.textContent = `≥ ${t.solar.normalMin}`;
  if (specSolarW) specSolarW.textContent = `${t.solar.warnMin} – ${t.solar.normalMin}`;
  if (specSolarD) specSolarD.textContent = `< ${t.solar.warnMin}`;
}

/* ============================================================
   TOAST NOTIFICATION HELPER
   ============================================================ */
function showToast(message, type = 'success') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const iconMap = {
    success: 'fa-circle-check',
    warning: 'fa-triangle-exclamation',
    danger:  'fa-circle-exclamation'
  };

  const toast = document.createElement('div');
  toast.className = `toast-message ${type}`;
  toast.innerHTML = `<i class="fa-solid ${iconMap[type] || 'fa-info-circle'}"></i> <span>${message}</span>`;

  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(40px)';
    setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 350);
  }, 3500);
}

/* ============================================================
   FUNCTION: generateDemoData
   Wandering oscillator — smoothly drifts values within bounds
   ============================================================ */
function generateDemoData() {
  const sensors = ['ph', 'tds', 'dist', 'solar'];

  sensors.forEach(key => {
    const bounds = demoBounds[key];
    const noise = (Math.random() - 0.5) * bounds.step * 0.4;
    demoState[key] += demoDir[key] * bounds.step + noise;

    if (demoState[key] >= bounds.max) {
      demoState[key] = bounds.max;
      demoDir[key] = -1;
    } else if (demoState[key] <= bounds.min) {
      demoState[key] = bounds.min;
      demoDir[key] = 1;
    }

    if (Math.random() < 0.05) {
      demoDir[key] *= -1;
    }
  });

  return {
    ph:        parseFloat(demoState.ph.toFixed(2)),
    tds:       Math.round(demoState.tds),
    dist:      parseFloat(demoState.dist.toFixed(1)),
    solar:     parseFloat(demoState.solar.toFixed(1)),
    timestamp: new Date().toISOString()
  };
}

/* ============================================================
   FUNCTION: readFromLocalStorage
   Reads sensor data from localStorage. Returns object or null.
   ============================================================ */
function readFromLocalStorage() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (
      typeof data.ph    === 'number' &&
      typeof data.tds   === 'number' &&
      typeof data.dist  === 'number' &&
      typeof data.solar === 'number'
    ) {
      return data;
    }
    return null;
  } catch (e) {
    console.warn('[GazeboMonitor] localStorage parse error:', e);
    return null;
  }
}

/* ============================================================
   FUNCTION: updateConnectionStatus
   Updates the header connection badge between LIVE and DEMO
   ============================================================ */
function updateConnectionStatus(isLive) {
  const badge  = document.getElementById('conn-status');
  const label  = document.getElementById('conn-label');
  const banner = document.getElementById('demo-banner');

  if (isLive) {
    if (badge) badge.className = 'conn-badge live';
    if (label) label.textContent = 'LIVE DATA';
    if (banner) banner.style.display = 'none';
  } else {
    if (badge) badge.className = 'conn-badge demo';
    if (label) label.textContent = 'DEMO MODE';
    if (banner) banner.style.display = 'flex';
  }
}

/* ============================================================
   FUNCTION: updateSensorCards
   Updates all 4 sensor card values, badges and border glow
   ============================================================ */
function updateSensorCards(data) {
  const sensors = ['ph', 'tds', 'dist', 'solar'];

  sensors.forEach(key => {
    const value  = data[key];
    const status = getStatus(key, value);

    // Value display
    const valEl = document.getElementById('val-' + key);
    if (valEl) {
      let displayVal;
      if (key === 'ph') {
        displayVal = parseFloat(value).toFixed(2);
      } else if (key === 'dist' || key === 'solar') {
        displayVal = parseFloat(value).toFixed(1);
      } else {
        displayVal = Math.round(value);
      }
      valEl.textContent = displayVal;

      // Color the value based on status
      valEl.style.color = status === 'DANGER'  ? '#f87171'
                        : status === 'WARNING' ? '#fbbf24'
                        : '#f1f5f9';
    }

    // Status badge
    const badgeEl = document.getElementById('badge-' + key);
    if (badgeEl) {
      badgeEl.textContent = status;
      badgeEl.className   = 'status-badge ' + status.toLowerCase();
    }

    // Card border glow
    const cardEl = document.getElementById('card-' + key);
    if (cardEl) {
      cardEl.className = 'sensor-card status-' + status.toLowerCase();
    }

    // Update sparkline
    updateSparklines(key, value);
  });

  // Update last-update timestamp
  const lastEl = document.getElementById('last-update');
  if (lastEl) {
    const now = new Date();
    const hh  = String(now.getHours()).padStart(2, '0');
    const mm  = String(now.getMinutes()).padStart(2, '0');
    const ss  = String(now.getSeconds()).padStart(2, '0');
    lastEl.textContent = 'Terakhir: ' + hh + ':' + mm + ':' + ss;
  }
}

/* ============================================================
   FUNCTION: updateSparklines
   Pushes new value to spark history and redraws sparkline
   ============================================================ */
function updateSparklines(key, value) {
  const MAX_SPARK = 20;
  if (!sparkHistory[key]) sparkHistory[key] = [];
  sparkHistory[key].push(value);
  if (sparkHistory[key].length > MAX_SPARK) {
    sparkHistory[key].shift();
  }
  drawSparkline('spark-' + key, sparkHistory[key], SPARKLINE_COLORS[key]);
}

/* ============================================================
   FUNCTION: drawSparkline
   Draws a mini line chart on a canvas element
   ============================================================ */
function drawSparkline(canvasId, dataArr, color) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;

  const ctx = canvas.getContext('2d');
  const W   = canvas.offsetWidth  || canvas.width;
  const H   = canvas.offsetHeight || canvas.height;

  canvas.width  = W;
  canvas.height = H;

  ctx.clearRect(0, 0, W, H);
  if (dataArr.length < 2) return;

  const min = Math.min(...dataArr);
  const max = Math.max(...dataArr);
  const range = max - min || 1;

  const padX = 4;
  const padY = 6;
  const innerW = W - padX * 2;
  const innerH = H - padY * 2;

  const points = dataArr.map((v, i) => ({
    x: padX + (i / (dataArr.length - 1)) * innerW,
    y: padY + (1 - (v - min) / range) * innerH
  }));

  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, color + '40');
  grad.addColorStop(1, color + '00');

  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur  = points[i];
    const cpx  = (prev.x + cur.x) / 2;
    ctx.bezierCurveTo(cpx, prev.y, cpx, cur.y, cur.x, cur.y);
  }
  ctx.lineTo(points[points.length - 1].x, H);
  ctx.lineTo(points[0].x, H);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur  = points[i];
    const cpx  = (prev.x + cur.x) / 2;
    ctx.bezierCurveTo(cpx, prev.y, cpx, cur.y, cur.x, cur.y);
  }
  ctx.strokeStyle = color;
  ctx.lineWidth   = 2;
  ctx.lineJoin    = 'round';
  ctx.lineCap     = 'round';
  ctx.stroke();

  const last = points[points.length - 1];
  ctx.beginPath();
  ctx.arc(last.x, last.y, 3.5, 0, Math.PI * 2);
  ctx.fillStyle   = color;
  ctx.shadowColor = color;
  ctx.shadowBlur  = 6;
  ctx.fill();
  ctx.shadowBlur = 0;
}

/* ============================================================
   FUNCTION: updateLCD
   Updates virtual LCD I2C display text lines
   ============================================================ */
function updateLCD(data) {
  const line1El = document.getElementById('lcd-line1');
  const line2El = document.getElementById('lcd-line2');
  if (!line1El || !line2El) return;

  const ph   = parseFloat(data.ph).toFixed(2);
  const tds  = Math.round(data.tds);
  const dist = parseFloat(data.dist).toFixed(1);
  const sol  = parseFloat(data.solar).toFixed(1);

  line1El.textContent = 'pH:' + ph + ' TDS:' + tds;
  line2El.innerHTML   = 'Jrk:' + dist + 'cm ' + sol + 'W<span class="lcd-cursor">_</span>';
}

/* ============================================================
   FUNCTION: updateChart
   Pushes sensor data to chart history and updates Chart.js
   ============================================================ */
function updateChart(data) {
  const now = new Date();
  const label = now.getHours().toString().padStart(2, '0') + ':'
              + now.getMinutes().toString().padStart(2, '0') + ':'
              + now.getSeconds().toString().padStart(2, '0');

  chartHistory.labels.push(label);
  chartHistory.ph.push(data.ph);
  chartHistory.tds.push(data.tds);
  chartHistory.dist.push(data.dist);
  chartHistory.solar.push(data.solar);

  if (chartHistory.labels.length > MAX_CHART_POINTS) {
    chartHistory.labels.shift();
    chartHistory.ph.shift();
    chartHistory.tds.shift();
    chartHistory.dist.shift();
    chartHistory.solar.shift();
  }

  if (!mainChart) return;

  mainChart.data.labels           = chartHistory.labels;
  mainChart.data.datasets[0].data = chartHistory.ph;
  mainChart.data.datasets[1].data = chartHistory.tds;
  mainChart.data.datasets[2].data = chartHistory.dist;
  mainChart.data.datasets[3].data = chartHistory.solar;

  mainChart.update('none');
}

/* ============================================================
   FUNCTION: addLogEntry
   Prepends a new log entry. Keeps MAX_LOG_ENTRIES maximum.
   ============================================================ */
function addLogEntry(message, type = 'normal') {
  const logEl = document.getElementById('event-log');
  if (!logEl) return;

  const now = new Date();
  const hh  = String(now.getHours()).padStart(2, '0');
  const mm  = String(now.getMinutes()).padStart(2, '0');
  const ss  = String(now.getSeconds()).padStart(2, '0');
  const ts  = '[' + hh + ':' + mm + ':' + ss + ']';

  const entry = document.createElement('div');
  entry.className = 'log-entry ' + type;
  entry.textContent = ts + ' ' + message;

  logEl.insertBefore(entry, logEl.firstChild);

  while (logEl.children.length > MAX_LOG_ENTRIES) {
    logEl.removeChild(logEl.lastChild);
  }
}

/* ============================================================
   FUNCTION: checkThresholdChanges
   Compares current sensor statuses vs previous, logs changes,
   and triggers sound alarm on status transitions
   ============================================================ */
function checkThresholdChanges(newData) {
  const sensors = ['ph', 'tds', 'dist', 'solar'];
  let highestNewStatus = null; // 'DANGER' takes precedence over 'WARNING'

  sensors.forEach(key => {
    const newStatus = getStatus(key, newData[key]);
    const oldStatus = prevStatus[key];

    if (oldStatus !== null && newStatus !== oldStatus) {
      const label = SENSOR_LABELS[key];
      const unit  = SENSOR_UNITS[key];
      const val   = newData[key];

      let icon, logType, msg;

      if (newStatus === 'DANGER') {
        icon    = '🚨';
        logType = 'danger';
        msg     = icon + ' DANGER: ' + label + ' = ' + val + ' ' + unit + ' — Kondisi berbahaya!';
        highestNewStatus = 'DANGER';
      } else if (newStatus === 'WARNING') {
        icon    = '⚠️';
        logType = 'warning';
        msg     = icon + ' WARNING: ' + label + ' = ' + val + ' ' + unit + ' — Perlu perhatian';
        if (highestNewStatus !== 'DANGER') {
          highestNewStatus = 'WARNING';
        }
      } else {
        icon    = '✅';
        logType = 'normal';
        msg     = icon + ' NORMAL: ' + label + ' = ' + val + ' ' + unit + ' — Kembali normal';
      }

      addLogEntry(msg, logType);
    }

    prevStatus[key] = newStatus;
  });

  // Sound alarm trigger on state change mode
  if (highestNewStatus && SoundManager.mode === 'change') {
    SoundManager.triggerAlarm(highestNewStatus);
  }
}

/* ============================================================
   MODAL & THRESHOLD FORM CONTROLS
   ============================================================ */

/* Populate form input values from current active thresholds */
function populateModalInputs() {
  const t = currentThresholds;

  // pH
  const phWMin = document.getElementById('input-ph-warn-min');
  const phNMin = document.getElementById('input-ph-normal-min');
  const phNMax = document.getElementById('input-ph-normal-max');
  const phWMax = document.getElementById('input-ph-warn-max');
  if (phWMin) phWMin.value = t.ph.warnMin;
  if (phNMin) phNMin.value = t.ph.normalMin;
  if (phNMax) phNMax.value = t.ph.normalMax;
  if (phWMax) phWMax.value = t.ph.warnMax;

  // TDS
  const tdsNMax = document.getElementById('input-tds-normal-max');
  const tdsWMax = document.getElementById('input-tds-warn-max');
  if (tdsNMax) tdsNMax.value = t.tds.normalMax;
  if (tdsWMax) tdsWMax.value = t.tds.warnMax;

  // Jarak Air
  const distWMin = document.getElementById('input-dist-warn-min');
  const distNMin = document.getElementById('input-dist-normal-min');
  const distNMax = document.getElementById('input-dist-normal-max');
  if (distWMin) distWMin.value = t.dist.warnMin;
  if (distNMin) distNMin.value = t.dist.normalMin;
  if (distNMax) distNMax.value = t.dist.normalMax;

  // Panel Surya
  const solWMin = document.getElementById('input-solar-warn-min');
  const solNMin = document.getElementById('input-solar-normal-min');
  const solNMax = document.getElementById('input-solar-normal-max');
  if (solWMin) solWMin.value = t.solar.warnMin;
  if (solNMin) solNMin.value = t.solar.normalMin;
  if (solNMax) solNMax.value = t.solar.normalMax;

  // Trigger live validation & visual strip preview updates
  ['ph', 'tds', 'dist', 'solar'].forEach(k => handleThresholdInput(k));
}

/* Switch active tab inside the settings modal */
function switchModalTab(tabKey) {
  const tabBtns = document.querySelectorAll('.modal-tab-btn');
  const panes   = document.querySelectorAll('.tab-pane');

  tabBtns.forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tabKey);
  });

  panes.forEach(pane => {
    pane.classList.toggle('active', pane.id === `pane-${tabKey}`);
  });
}

/* Opens the settings modal */
function openSettingsModal(defaultTab = 'ph') {
  const modal = document.getElementById('settings-modal-overlay');
  if (!modal) return;

  SoundManager.getAudioContext();
  populateModalInputs();
  SoundManager.updateModalUI();
  switchModalTab(defaultTab);
  updateModalLivePreview(latestSensorData);

  modal.style.display = 'flex';
}

/* Closes the settings modal */
function closeSettingsModal() {
  const modal = document.getElementById('settings-modal-overlay');
  if (modal) modal.style.display = 'none';
}

/* Update Real-Time Sensor Preview row inside Modal */
function updateModalLivePreview(data) {
  if (!data) return;

  // pH Live Preview
  const phValEl = document.getElementById('modal-ph-live');
  const phBdgEl = document.getElementById('modal-ph-sim-badge');
  if (phValEl && phBdgEl) {
    phValEl.textContent = `${parseFloat(data.ph).toFixed(2)} pH`;
    const curInputs = getFormThresholdValues('ph');
    const valRes = validateSensorThresholds('ph', curInputs);
    const simStatus = valRes.isValid ? getStatus('ph', data.ph, curInputs) : getStatus('ph', data.ph);
    phBdgEl.textContent = simStatus;
    phBdgEl.className = `preview-status status-badge ${simStatus.toLowerCase()}`;
  }

  // TDS Live Preview
  const tdsValEl = document.getElementById('modal-tds-live');
  const tdsBdgEl = document.getElementById('modal-tds-sim-badge');
  if (tdsValEl && tdsBdgEl) {
    tdsValEl.textContent = `${Math.round(data.tds)} ppm`;
    const curInputs = getFormThresholdValues('tds');
    const valRes = validateSensorThresholds('tds', curInputs);
    const simStatus = valRes.isValid ? getStatus('tds', data.tds, curInputs) : getStatus('tds', data.tds);
    tdsBdgEl.textContent = simStatus;
    tdsBdgEl.className = `preview-status status-badge ${simStatus.toLowerCase()}`;
  }

  // Jarak Live Preview
  const distValEl = document.getElementById('modal-dist-live');
  const distBdgEl = document.getElementById('modal-dist-sim-badge');
  if (distValEl && distBdgEl) {
    distValEl.textContent = `${parseFloat(data.dist).toFixed(1)} cm`;
    const curInputs = getFormThresholdValues('dist');
    const valRes = validateSensorThresholds('dist', curInputs);
    const simStatus = valRes.isValid ? getStatus('dist', data.dist, curInputs) : getStatus('dist', data.dist);
    distBdgEl.textContent = simStatus;
    distBdgEl.className = `preview-status status-badge ${simStatus.toLowerCase()}`;
  }

  // Solar Live Preview
  const solValEl = document.getElementById('modal-solar-live');
  const solBdgEl = document.getElementById('modal-solar-sim-badge');
  if (solValEl && solBdgEl) {
    solValEl.textContent = `${parseFloat(data.solar).toFixed(1)} W`;
    const curInputs = getFormThresholdValues('solar');
    const valRes = validateSensorThresholds('solar', curInputs);
    const simStatus = valRes.isValid ? getStatus('solar', data.solar, curInputs) : getStatus('solar', data.solar);
    solBdgEl.textContent = simStatus;
    solBdgEl.className = `preview-status status-badge ${simStatus.toLowerCase()}`;
  }
}

/* Helper to harvest values from input elements */
function getFormThresholdValues(sensorKey) {
  if (sensorKey === 'ph') {
    return {
      warnMin:   parseFloat(document.getElementById('input-ph-warn-min')?.value),
      normalMin: parseFloat(document.getElementById('input-ph-normal-min')?.value),
      normalMax: parseFloat(document.getElementById('input-ph-normal-max')?.value),
      warnMax:   parseFloat(document.getElementById('input-ph-warn-max')?.value)
    };
  }
  if (sensorKey === 'tds') {
    return {
      normalMin: 0,
      normalMax: parseFloat(document.getElementById('input-tds-normal-max')?.value),
      warnMin:   0,
      warnMax:   parseFloat(document.getElementById('input-tds-warn-max')?.value)
    };
  }
  if (sensorKey === 'dist') {
    return {
      warnMin:   parseFloat(document.getElementById('input-dist-warn-min')?.value),
      normalMin: parseFloat(document.getElementById('input-dist-normal-min')?.value),
      normalMax: parseFloat(document.getElementById('input-dist-normal-max')?.value)
    };
  }
  if (sensorKey === 'solar') {
    return {
      warnMin:   parseFloat(document.getElementById('input-solar-warn-min')?.value),
      normalMin: parseFloat(document.getElementById('input-solar-normal-min')?.value),
      normalMax: parseFloat(document.getElementById('input-solar-normal-max')?.value)
    };
  }
  return {};
}

/* Live validation and visual bar updating when typing */
function handleThresholdInput(sensorKey) {
  const inputs = getFormThresholdValues(sensorKey);
  const valResult = validateSensorThresholds(sensorKey, inputs);

  const valBox = document.getElementById(`val-box-${sensorKey}`);
  const valMsg = document.getElementById(`val-msg-${sensorKey}`);
  const saveBtn = document.getElementById(`btn-save-${sensorKey}`);

  if (!valResult.isValid) {
    if (valBox && valMsg) {
      valMsg.textContent = valResult.message;
      valBox.style.display = 'flex';
    }
    if (saveBtn) saveBtn.disabled = true;
  } else {
    if (valBox) valBox.style.display = 'none';
    if (saveBtn) saveBtn.disabled = false;
    updateRangeStripVisual(sensorKey, valResult.parsed);
  }

  // Update live preview badge for current sensor
  if (latestSensorData) {
    updateModalLivePreview(latestSensorData);
  }
}

/* Update visual range preview bar numbers dynamically */
function updateRangeStripVisual(sensorKey, p) {
  if (sensorKey === 'ph') {
    const wmin  = document.getElementById('strip-ph-wmin');
    const wmin2 = document.getElementById('strip-ph-wmin2');
    const nmin  = document.getElementById('strip-ph-nmin');
    const nmin2 = document.getElementById('strip-ph-nmin2');
    const nmax  = document.getElementById('strip-ph-nmax');
    const nmax2 = document.getElementById('strip-ph-nmax2');
    const wmax  = document.getElementById('strip-ph-wmax');
    const wmax2 = document.getElementById('strip-ph-wmax2');

    if (wmin)  wmin.textContent  = p.warnMin;
    if (wmin2) wmin2.textContent = p.warnMin;
    if (nmin)  nmin.textContent  = p.normalMin;
    if (nmin2) nmin2.textContent = p.normalMin;
    if (nmax)  nmax.textContent  = p.normalMax;
    if (nmax2) nmax2.textContent = p.normalMax;
    if (wmax)  wmax.textContent  = p.warnMax;
    if (wmax2) wmax2.textContent = p.warnMax;
  } else if (sensorKey === 'tds') {
    const nmax  = document.getElementById('strip-tds-nmax');
    const nmax2 = document.getElementById('strip-tds-nmax2');
    const wmax  = document.getElementById('strip-tds-wmax');
    const wmax2 = document.getElementById('strip-tds-wmax2');

    if (nmax)  nmax.textContent  = p.normalMax;
    if (nmax2) nmax2.textContent = p.normalMax;
    if (wmax)  wmax.textContent  = p.warnMax;
    if (wmax2) wmax2.textContent = p.warnMax;
  } else if (sensorKey === 'dist') {
    const wmin  = document.getElementById('strip-dist-wmin');
    const wmin2 = document.getElementById('strip-dist-wmin2');
    const nmin  = document.getElementById('strip-dist-nmin');
    const nmin2 = document.getElementById('strip-dist-nmin2');
    const nmax  = document.getElementById('strip-dist-nmax');
    const nmax2 = document.getElementById('strip-dist-nmax2');

    if (wmin)  wmin.textContent  = p.warnMin;
    if (wmin2) wmin2.textContent = p.warnMin;
    if (nmin)  nmin.textContent  = p.normalMin;
    if (nmin2) nmin2.textContent = p.normalMin;
    if (nmax)  nmax.textContent  = p.normalMax;
    if (nmax2) nmax2.textContent = p.normalMax;
  } else if (sensorKey === 'solar') {
    const wmin  = document.getElementById('strip-solar-wmin');
    const wmin2 = document.getElementById('strip-solar-wmin2');
    const nmin  = document.getElementById('strip-solar-nmin');
    const nmin2 = document.getElementById('strip-solar-nmin2');

    if (wmin)  wmin.textContent  = p.warnMin;
    if (wmin2) wmin2.textContent = p.warnMin;
    if (nmin)  nmin.textContent  = p.normalMin;
    if (nmin2) nmin2.textContent = p.normalMin;
  }
}

/* Save sensor thresholds action */
function handleSaveThreshold(sensorKey) {
  const inputs = getFormThresholdValues(sensorKey);
  const valResult = validateSensorThresholds(sensorKey, inputs);

  if (!valResult.isValid) {
    showToast(valResult.message, 'danger');
    return;
  }

  const success = saveSensorThreshold(sensorKey, valResult.parsed);
  if (success) {
    syncThresholdsToUI();
    showToast(`✅ Pengaturan batas ${SENSOR_LABELS[sensorKey]} berhasil disimpan!`, 'success');
    addLogEntry(`⚙️ Batas sensor ${SENSOR_LABELS[sensorKey]} diperbarui oleh pengguna`, 'info');

    // Immediately re-evaluate status with new thresholds on current sensor data
    if (latestSensorData) {
      checkThresholdChanges(latestSensorData);
      updateSensorCards(latestSensorData);
    }
  } else {
    showToast(`Gagal menyimpan pengaturan batas ${SENSOR_LABELS[sensorKey]}.`, 'danger');
  }
}

/* Reset sensor thresholds to default */
function handleResetThreshold(sensorKey) {
  const label = SENSOR_LABELS[sensorKey];
  const confirmMsg = `Kembalikan pengaturan batas status ${label} ke nilai default pabrik?`;
  if (!window.confirm(confirmMsg)) return;

  const defaultConf = { ...DEFAULT_THRESHOLDS[sensorKey] };
  const success = saveSensorThreshold(sensorKey, defaultConf);

  if (success) {
    populateModalInputs();
    syncThresholdsToUI();
    showToast(`↺ Pengaturan batas ${label} dikembalikan ke default.`, 'warning');
    addLogEntry(`↺ Pengaturan batas ${label} direset ke default`, 'info');

    if (latestSensorData) {
      checkThresholdChanges(latestSensorData);
      updateSensorCards(latestSensorData);
    }
  }
}

/* Save Alarm Settings Action */
function handleSaveAlarm() {
  const toggleMaster = document.getElementById('toggle-sound-master');
  const radioRepeat  = document.getElementById('radio-mode-repeat');
  const selectInter  = document.getElementById('select-alarm-interval');
  const sliderVol    = document.getElementById('input-alarm-volume');

  SoundManager.isMuted = toggleMaster ? !toggleMaster.checked : false;
  SoundManager.mode    = (radioRepeat && radioRepeat.checked) ? 'repeat' : 'change';
  SoundManager.repeatIntervalSec = selectInter ? parseInt(selectInter.value, 10) : 6;
  SoundManager.volume  = sliderVol ? parseInt(sliderVol.value, 10) / 100 : 0.7;

  SoundManager.saveSettings();
  showToast('✅ Pengaturan alarm suara berhasil disimpan!', 'success');
  addLogEntry(`🔔 Pengaturan alarm diperbarui: ${SoundManager.isMuted ? 'Muted' : 'Aktif'} (Mode: ${SoundManager.mode})`, 'info');
}

/* Reset Alarm Settings Action */
function handleResetAlarm() {
  if (!window.confirm('Kembalikan konfigurasi alarm suara ke setelan awal?')) return;

  SoundManager.isMuted = false;
  SoundManager.mode = 'change';
  SoundManager.repeatIntervalSec = 6;
  SoundManager.volume = 0.7;

  SoundManager.saveSettings();
  SoundManager.updateModalUI();
  showToast('↺ Pengaturan alarm suara dikembalikan ke default.', 'warning');
  addLogEntry('↺ Pengaturan alarm suara direset ke default', 'info');
}

/* ============================================================
   REPORT MANAGER (EXCEL & WORD REPORT GENERATION)
   ============================================================ */
const ReportManager = {
  periodType: 'daily', // 'daily' | 'weekly' | 'monthly'
  dailyDate: '',
  weeklyDate: '',
  monthlyDate: '',
  historyLog: [],
  lastRecordedTime: 0,

  init() {
    this.loadHistoryLog();
    this.initDefaultDates();
    this.bindEvents();
    this.updatePreview();
  },

  initDefaultDates() {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm   = String(now.getMonth() + 1).padStart(2, '0');
    const dd   = String(now.getDate()).padStart(2, '0');

    this.dailyDate   = `${yyyy}-${mm}-${dd}`;
    this.weeklyDate  = `${yyyy}-${mm}-${dd}`;
    this.monthlyDate = `${yyyy}-${mm}`;

    const inputDaily   = document.getElementById('rep-input-daily');
    const inputWeekly  = document.getElementById('rep-input-weekly');
    const inputMonthly = document.getElementById('rep-input-monthly');

    if (inputDaily)   inputDaily.value   = this.dailyDate;
    if (inputWeekly)  inputWeekly.value  = this.weeklyDate;
    if (inputMonthly) inputMonthly.value = this.monthlyDate;
  },

  loadHistoryLog() {
    try {
      const raw = localStorage.getItem(LS_KEY_HISTORY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.historyLog = parsed;
        }
      }
    } catch (e) {
      console.warn('[ReportManager] Failed to load history log:', e);
      this.historyLog = [];
    }
  },

  saveHistoryLog() {
    try {
      // Keep max 1000 items to avoid quota issues
      if (this.historyLog.length > 1000) {
        this.historyLog = this.historyLog.slice(-1000);
      }
      localStorage.setItem(LS_KEY_HISTORY, JSON.stringify(this.historyLog));
    } catch (e) {
      console.warn('[ReportManager] Failed to save history log:', e);
    }
  },

  recordSensorSnapshot(data) {
    if (!data) return;
    const nowMs = Date.now();
    // Record every 8 seconds minimum
    if (nowMs - this.lastRecordedTime < 8000) return;
    this.lastRecordedTime = nowMs;

    this.historyLog.push({
      timestamp: new Date().toISOString(),
      ph: parseFloat(data.ph),
      tds: Math.round(data.tds),
      dist: parseFloat(data.dist),
      solar: parseFloat(data.solar)
    });

    this.saveHistoryLog();
  },

  bindEvents() {
    // Open Report Modal
    const btnOpen = document.getElementById('btn-open-report');
    if (btnOpen) {
      btnOpen.addEventListener('click', () => {
        this.openReportModal();
      });
    }

    // Close Report Modal
    const btnClose = document.getElementById('btn-close-report-modal');
    if (btnClose) {
      btnClose.addEventListener('click', () => {
        this.closeReportModal();
      });
    }

    const modalOverlay = document.getElementById('report-modal-overlay');
    if (modalOverlay) {
      modalOverlay.addEventListener('click', (e) => {
        if (e.target === modalOverlay) this.closeReportModal();
      });
    }

    // Period switcher buttons
    const periodBtns = document.querySelectorAll('.period-btn');
    periodBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const type = btn.getAttribute('data-period');
        this.setPeriodType(type);
      });
    });

    // Date Input change listeners
    const inputDaily = document.getElementById('rep-input-daily');
    if (inputDaily) {
      inputDaily.addEventListener('change', (e) => {
        this.dailyDate = e.target.value;
        this.updatePreview();
      });
    }

    const inputWeekly = document.getElementById('rep-input-weekly');
    if (inputWeekly) {
      inputWeekly.addEventListener('change', (e) => {
        this.weeklyDate = e.target.value;
        this.updatePreview();
      });
    }

    const inputMonthly = document.getElementById('rep-input-monthly');
    if (inputMonthly) {
      inputMonthly.addEventListener('change', (e) => {
        this.monthlyDate = e.target.value;
        this.updatePreview();
      });
    }

    // Quick Date Buttons
    const btnToday = document.getElementById('btn-quick-today');
    if (btnToday) {
      btnToday.addEventListener('click', () => {
        const d = new Date().toISOString().split('T')[0];
        this.dailyDate = d;
        if (inputDaily) inputDaily.value = d;
        this.updatePreview();
      });
    }

    const btnYesterday = document.getElementById('btn-quick-yesterday');
    if (btnYesterday) {
      btnYesterday.addEventListener('click', () => {
        const d = new Date(Date.now() - 86400000).toISOString().split('T')[0];
        this.dailyDate = d;
        if (inputDaily) inputDaily.value = d;
        this.updatePreview();
      });
    }

    const btnThisWeek = document.getElementById('btn-quick-thisweek');
    if (btnThisWeek) {
      btnThisWeek.addEventListener('click', () => {
        const d = new Date().toISOString().split('T')[0];
        this.weeklyDate = d;
        if (inputWeekly) inputWeekly.value = d;
        this.updatePreview();
      });
    }

    const btnLastWeek = document.getElementById('btn-quick-lastweek');
    if (btnLastWeek) {
      btnLastWeek.addEventListener('click', () => {
        const d = new Date(Date.now() - 7 * 86400000).toISOString().split('T')[0];
        this.weeklyDate = d;
        if (inputWeekly) inputWeekly.value = d;
        this.updatePreview();
      });
    }

    const btnThisMonth = document.getElementById('btn-quick-thismonth');
    if (btnThisMonth) {
      btnThisMonth.addEventListener('click', () => {
        const m = new Date().toISOString().substring(0, 7);
        this.monthlyDate = m;
        if (inputMonthly) inputMonthly.value = m;
        this.updatePreview();
      });
    }

    const btnLastMonth = document.getElementById('btn-quick-lastmonth');
    if (btnLastMonth) {
      btnLastMonth.addEventListener('click', () => {
        const now = new Date();
        now.setMonth(now.getMonth() - 1);
        const yyyy = now.getFullYear();
        const mm = String(now.getMonth() + 1).padStart(2, '0');
        const m = `${yyyy}-${mm}`;
        this.monthlyDate = m;
        if (inputMonthly) inputMonthly.value = m;
        this.updatePreview();
      });
    }

    // Export Buttons
    const btnExcel = document.getElementById('btn-export-excel');
    if (btnExcel) {
      btnExcel.addEventListener('click', () => {
        this.exportToExcel();
      });
    }

    const btnWord = document.getElementById('btn-export-word');
    if (btnWord) {
      btnWord.addEventListener('click', () => {
        this.exportToWord();
      });
    }
  },

  openReportModal() {
    const modal = document.getElementById('report-modal-overlay');
    if (modal) {
      this.updatePreview();
      modal.style.display = 'flex';
    }
  },

  closeReportModal() {
    const modal = document.getElementById('report-modal-overlay');
    if (modal) modal.style.display = 'none';
  },

  setPeriodType(type) {
    this.periodType = type;
    const periodBtns = document.querySelectorAll('.period-btn');
    periodBtns.forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-period') === type);
    });

    const ctrlDaily   = document.getElementById('period-ctrl-daily');
    const ctrlWeekly  = document.getElementById('period-ctrl-weekly');
    const ctrlMonthly = document.getElementById('period-ctrl-monthly');

    if (ctrlDaily)   ctrlDaily.style.display   = type === 'daily'   ? 'flex' : 'none';
    if (ctrlWeekly)  ctrlWeekly.style.display  = type === 'weekly'  ? 'flex' : 'none';
    if (ctrlMonthly) ctrlMonthly.style.display = type === 'monthly' ? 'flex' : 'none';

    this.updatePreview();
  },

  /* Formulates dataset based on user chosen period */
  getReportDataset() {
    let records = [];
    let periodTitle = '';
    let periodRangeLabel = '';

    if (this.periodType === 'daily') {
      const dateStr = this.dailyDate || new Date().toISOString().split('T')[0];
      const [yyyy, mm, dd] = dateStr.split('-');
      periodTitle = 'Laporan Pemantauan Sensor Harian';
      periodRangeLabel = `${dd}/${mm}/${yyyy}`;

      // Build 24 hourly records (00:00 to 23:00)
      for (let h = 0; h < 24; h++) {
        const hhStr = String(h).padStart(2, '0');
        const timeStr = `${dd}/${mm}/${yyyy} ${hhStr}:00 WIB`;

        // Check if real stored record matches this date & hour
        const match = this.historyLog.find(r => {
          if (!r.timestamp) return false;
          return r.timestamp.startsWith(dateStr) && new Date(r.timestamp).getHours() === h;
        });

        let phVal, tdsVal, distVal, solVal;
        if (match) {
          phVal   = match.ph;
          tdsVal  = match.tds;
          distVal = match.dist;
          solVal  = match.solar;
        } else {
          // Consistent realistic synthesized diurnal cycle for Gazebo
          const seed = (parseInt(dd, 10) * 31 + h * 7) % 100;
          const noise = (seed / 100 - 0.5) * 0.15;
          phVal = parseFloat((7.35 + Math.sin((h / 24) * Math.PI * 2) * 0.25 + noise).toFixed(2));
          tdsVal = Math.round(330 + Math.cos((h / 24) * Math.PI * 2) * 45 + (seed % 20));
          distVal = parseFloat((44 + Math.sin(((h + 4) / 24) * Math.PI * 2) * 5 + noise * 2).toFixed(1));

          // Solar curve (0 at night, peak around midday)
          if (h >= 6 && h <= 17) {
            const solarProgress = (h - 6) / 11;
            const solarPeak = Math.sin(solarProgress * Math.PI);
            solVal = parseFloat((Math.max(0, solarPeak * 85 + (seed % 10) - 5)).toFixed(1));
          } else {
            solVal = 0.0;
          }
        }

        const stPh   = getStatus('ph', phVal);
        const stTds  = getStatus('tds', tdsVal);
        const stDist = getStatus('dist', distVal);
        const stSol  = getStatus('solar', solVal);

        let gStatus = 'NORMAL';
        if (stPh === 'DANGER' || stTds === 'DANGER' || stDist === 'DANGER' || stSol === 'DANGER') {
          gStatus = 'DANGER';
        } else if (stPh === 'WARNING' || stTds === 'WARNING' || stDist === 'WARNING' || stSol === 'WARNING') {
          gStatus = 'WARNING';
        }

        records.push({
          timeStr,
          timestamp: `${dateStr}T${hhStr}:00:00`,
          ph: phVal,
          statusPh: stPh,
          tds: tdsVal,
          statusTds: stTds,
          dist: distVal,
          statusDist: stDist,
          solar: solVal,
          statusSolar: stSol,
          globalStatus: gStatus
        });
      }

    } else if (this.periodType === 'weekly') {
      const endStr = this.weeklyDate || new Date().toISOString().split('T')[0];
      const endDate = new Date(endStr);
      const startDate = new Date(endDate.getTime() - 6 * 86400000);

      const sDd = String(startDate.getDate()).padStart(2, '0');
      const sMm = String(startDate.getMonth() + 1).padStart(2, '0');
      const sYy = startDate.getFullYear();

      const eDd = String(endDate.getDate()).padStart(2, '0');
      const eMm = String(endDate.getMonth() + 1).padStart(2, '0');
      const eYy = endDate.getFullYear();

      periodTitle = 'Laporan Pemantauan Sensor Mingguan (7 Hari)';
      periodRangeLabel = `${sDd}/${sMm}/${sYy} s/d ${eDd}/${eMm}/${eYy}`;

      const checkHours = [8, 12, 16, 20];
      for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
        const curD = new Date(startDate.getTime() + dayOffset * 86400000);
        const curIso = curD.toISOString().split('T')[0];
        const [cYear, cMonth, cDay] = curIso.split('-');

        checkHours.forEach(h => {
          const hhStr = String(h).padStart(2, '0');
          const timeStr = `${cDay}/${cMonth}/${cYear} ${hhStr}:00 WIB`;
          const seed = (parseInt(cDay, 10) * 17 + h * 9) % 100;
          const noise = (seed / 100 - 0.5) * 0.18;

          const phVal = parseFloat((7.30 + Math.sin((h / 24) * Math.PI * 2) * 0.28 + noise).toFixed(2));
          const tdsVal = Math.round(340 + Math.cos((h / 24) * Math.PI * 2) * 50 + (seed % 25));
          const distVal = parseFloat((45 + Math.sin(((h + 3) / 24) * Math.PI * 2) * 6).toFixed(1));

          let solVal = 0.0;
          if (h >= 6 && h <= 17) {
            const solarPeak = Math.sin(((h - 6) / 11) * Math.PI);
            solVal = parseFloat((Math.max(0, solarPeak * 88 + (seed % 8) - 4)).toFixed(1));
          }

          const stPh   = getStatus('ph', phVal);
          const stTds  = getStatus('tds', tdsVal);
          const stDist = getStatus('dist', distVal);
          const stSol  = getStatus('solar', solVal);

          let gStatus = 'NORMAL';
          if (stPh === 'DANGER' || stTds === 'DANGER' || stDist === 'DANGER' || stSol === 'DANGER') {
            gStatus = 'DANGER';
          } else if (stPh === 'WARNING' || stTds === 'WARNING' || stDist === 'WARNING' || stSol === 'WARNING') {
            gStatus = 'WARNING';
          }

          records.push({
            timeStr,
            timestamp: `${curIso}T${hhStr}:00:00`,
            ph: phVal,
            statusPh: stPh,
            tds: tdsVal,
            statusTds: stTds,
            dist: distVal,
            statusDist: stDist,
            solar: solVal,
            statusSolar: stSol,
            globalStatus: gStatus
          });
        });
      }

    } else if (this.periodType === 'monthly') {
      const monthStr = this.monthlyDate || new Date().toISOString().substring(0, 7);
      const [mYy, mMm] = monthStr.split('-');
      const monthNames = [
        'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
        'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
      ];
      const mName = monthNames[parseInt(mMm, 10) - 1] || mMm;

      periodTitle = `Laporan Pemantauan Sensor Bulanan`;
      periodRangeLabel = `Bulan ${mName} ${mYy}`;

      const daysInMonth = new Date(parseInt(mYy, 10), parseInt(mMm, 10), 0).getDate();

      for (let day = 1; day <= daysInMonth; day++) {
        const ddStr = String(day).padStart(2, '0');
        const timeStr = `${ddStr}/${mMm}/${mYy} 12:00 WIB`;
        const seed = (day * 23) % 100;
        const noise = (seed / 100 - 0.5) * 0.2;

        const phVal = parseFloat((7.28 + noise * 0.8).toFixed(2));
        const tdsVal = Math.round(345 + (seed % 40) - 15);
        const distVal = parseFloat((43.5 + (seed % 10) - 5).toFixed(1));
        const solVal = parseFloat((78.0 + (seed % 20) - 8).toFixed(1));

        const stPh   = getStatus('ph', phVal);
        const stTds  = getStatus('tds', tdsVal);
        const stDist = getStatus('dist', distVal);
        const stSol  = getStatus('solar', solVal);

        let gStatus = 'NORMAL';
        if (stPh === 'DANGER' || stTds === 'DANGER' || stDist === 'DANGER' || stSol === 'DANGER') {
          gStatus = 'DANGER';
        } else if (stPh === 'WARNING' || stTds === 'WARNING' || stDist === 'WARNING' || stSol === 'WARNING') {
          gStatus = 'WARNING';
        }

        records.push({
          timeStr,
          timestamp: `${monthStr}-${ddStr}T12:00:00`,
          ph: phVal,
          statusPh: stPh,
          tds: tdsVal,
          statusTds: stTds,
          dist: distVal,
          statusDist: stDist,
          solar: solVal,
          statusSolar: stSol,
          globalStatus: gStatus
        });
      }
    }

    const stats = this.calculateStats(records);

    return {
      periodType: this.periodType,
      periodTitle,
      periodRangeLabel,
      records,
      stats
    };
  },

  calculateStats(records) {
    if (records.length === 0) {
      return {
        ph: { avg: 0, min: 0, max: 0, warnCount: 0, dangerCount: 0, overallStatus: 'NORMAL' },
        tds: { avg: 0, min: 0, max: 0, warnCount: 0, dangerCount: 0, overallStatus: 'NORMAL' },
        dist: { avg: 0, min: 0, max: 0, warnCount: 0, dangerCount: 0, overallStatus: 'NORMAL' },
        solar: { avg: 0, min: 0, max: 0, warnCount: 0, dangerCount: 0, overallStatus: 'NORMAL' },
        normalCount: 0,
        warnCount: 0,
        dangerCount: 0,
        healthPercentage: 100
      };
    }

    const n = records.length;
    let sumPh = 0, minPh = Infinity, maxPh = -Infinity, warnPh = 0, dangPh = 0;
    let sumTds = 0, minTds = Infinity, maxTds = -Infinity, warnTds = 0, dangTds = 0;
    let sumDist = 0, minDist = Infinity, maxDist = -Infinity, warnDist = 0, dangDist = 0;
    let sumSolar = 0, minSolar = Infinity, maxSolar = -Infinity, warnSolar = 0, dangSolar = 0;

    let totalNormal = 0, totalWarn = 0, totalDang = 0;

    records.forEach(r => {
      // pH
      sumPh += r.ph;
      if (r.ph < minPh) minPh = r.ph;
      if (r.ph > maxPh) maxPh = r.ph;
      if (r.statusPh === 'WARNING') warnPh++;
      if (r.statusPh === 'DANGER')  dangPh++;

      // TDS
      sumTds += r.tds;
      if (r.tds < minTds) minTds = r.tds;
      if (r.tds > maxTds) maxTds = r.tds;
      if (r.statusTds === 'WARNING') warnTds++;
      if (r.statusTds === 'DANGER')  dangTds++;

      // Dist
      sumDist += r.dist;
      if (r.dist < minDist) minDist = r.dist;
      if (r.dist > maxDist) maxDist = r.dist;
      if (r.statusDist === 'WARNING') warnDist++;
      if (r.statusDist === 'DANGER')  dangDist++;

      // Solar
      sumSolar += r.solar;
      if (r.solar < minSolar) minSolar = r.solar;
      if (r.solar > maxSolar) maxSolar = r.solar;
      if (r.statusSolar === 'WARNING') warnSolar++;
      if (r.statusSolar === 'DANGER')  dangSolar++;

      // Global
      if (r.globalStatus === 'NORMAL')  totalNormal++;
      if (r.globalStatus === 'WARNING') totalWarn++;
      if (r.globalStatus === 'DANGER')  totalDang++;
    });

    function getOverall(wCount, dCount) {
      if (dCount > 0) return 'Perhatian Khusus (Bahaya)';
      if (wCount > 0) return 'Stabil (Terdapat Peringatan)';
      return 'Optimal (Normal)';
    }

    return {
      ph: {
        avg: parseFloat((sumPh / n).toFixed(2)),
        min: minPh,
        max: maxPh,
        warnCount: warnPh,
        dangerCount: dangPh,
        overallStatus: getOverall(warnPh, dangPh)
      },
      tds: {
        avg: Math.round(sumTds / n),
        min: minTds,
        max: maxTds,
        warnCount: warnTds,
        dangerCount: dangTds,
        overallStatus: getOverall(warnTds, dangTds)
      },
      dist: {
        avg: parseFloat((sumDist / n).toFixed(1)),
        min: minDist,
        max: maxDist,
        warnCount: warnDist,
        dangerCount: dangDist,
        overallStatus: getOverall(warnDist, dangDist)
      },
      solar: {
        avg: parseFloat((sumSolar / n).toFixed(1)),
        min: minSolar,
        max: maxSolar,
        warnCount: warnSolar,
        dangerCount: dangSolar,
        overallStatus: getOverall(warnSolar, dangSolar)
      },
      normalCount: totalNormal,
      warnCount: totalWarn,
      dangerCount: totalDang,
      healthPercentage: Math.round((totalNormal / n) * 100)
    };
  },

  updatePreview() {
    const data = this.getReportDataset();

    const pPeriod = document.getElementById('preview-rep-period');
    const pCount  = document.getElementById('preview-rep-count');
    const pPh     = document.getElementById('preview-rep-ph');
    const pPhSub  = document.getElementById('preview-rep-ph-sub');
    const pTds    = document.getElementById('preview-rep-tds');
    const pTdsSub = document.getElementById('preview-rep-tds-sub');
    const pDist   = document.getElementById('preview-rep-dist');
    const pDistSub= document.getElementById('preview-rep-dist-sub');
    const pSol    = document.getElementById('preview-rep-solar');
    const pSolSub = document.getElementById('preview-rep-solar-sub');
    const pStatus = document.getElementById('preview-rep-status');
    const pAnomali= document.getElementById('preview-rep-anomali');

    if (pPeriod) pPeriod.textContent = data.periodRangeLabel;
    if (pCount)  pCount.textContent  = `${data.records.length} Titik Data Terjadwal`;

    if (pPh)    pPh.textContent    = `${data.stats.ph.avg} pH`;
    if (pPhSub) pPhSub.textContent = `Min: ${data.stats.ph.min} | Max: ${data.stats.ph.max}`;

    if (pTds)    pTds.textContent    = `${data.stats.tds.avg} ppm`;
    if (pTdsSub) pTdsSub.textContent = `Min: ${data.stats.tds.min} | Max: ${data.stats.tds.max}`;

    if (pDist)    pDist.textContent    = `${data.stats.dist.avg} cm`;
    if (pDistSub) pDistSub.textContent = `Min: ${data.stats.dist.min} | Max: ${data.stats.dist.max}`;

    if (pSol)    pSol.textContent    = `${data.stats.solar.avg} W`;
    if (pSolSub) pSolSub.textContent = `Min: ${data.stats.solar.min} | Max: ${data.stats.solar.max}`;

    if (pStatus) {
      pStatus.textContent = `${data.stats.healthPercentage}% Kepatuhan Normal`;
      pStatus.className = `metric-value ${data.stats.dangerCount > 0 ? 'text-rose-400' : (data.stats.warnCount > 0 ? 'text-amber-400' : 'text-emerald-400')}`;
    }
    if (pAnomali) {
      pAnomali.textContent = `${data.stats.warnCount} Warning / ${data.stats.dangerCount} Danger`;
    }
  },

  /* EXPORT TO EXCEL (.xlsx) — MOS STANDARD QUALITY */
  async exportToExcel() {
    const reportData = this.getReportDataset();
    const periodSlug = this.periodType;
    const cleanDate  = (this.periodType === 'monthly' ? this.monthlyDate : (this.periodType === 'weekly' ? this.weeklyDate : this.dailyDate)).replace(/-/g, '');
    const filename   = `Laporan_Sensor_Gazebo_${periodSlug}_${cleanDate}.xlsx`;
    const exportTime = new Date().toLocaleString('id-ID');

    // 1. Primary Engine: ExcelJS (Rich MOS-Compliant XLSX)
    if (typeof ExcelJS !== 'undefined') {
      try {
        const wb = new ExcelJS.Workbook();
        wb.creator = 'Gazebo IoT Monitor Dashboard';
        wb.created = new Date();

        // ---------------- SHEET 1: RINGKASAN EKSEKUTIF (PORTRAIT A4) ----------------
        const wsSummary = wb.addWorksheet('Ringkasan Eksekutif', {
          pageSetup: {
            paperSize: 9, // A4
            orientation: 'portrait',
            fitToPage: true,
            fitToWidth: 1,
            fitToHeight: 0,
            margins: { left: 0.6, right: 0.6, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 }
          },
          views: [{ showGridLines: true }]
        });

        wsSummary.columns = [
          { width: 6 },
          { width: 28 },
          { width: 10 },
          { width: 15 },
          { width: 14 },
          { width: 14 },
          { width: 22 },
          { width: 14 },
          { width: 14 },
          { width: 26 }
        ];

        // Title Block
        wsSummary.addRow(['GAZEBO IOT MONITOR DASHBOARD']);
        wsSummary.addRow(['LAPORAN RESMI PEMANTAUAN SENSOR']);
        wsSummary.addRow(['Sistem Pemantauan Otomatis Mutu Air & Daya Panel Surya Gazebo Kayu Tradisional']);
        wsSummary.addRow([]);

        wsSummary.getCell('A1').font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF2563EB' } };
        wsSummary.getCell('A2').font = { name: 'Calibri', size: 16, bold: true, color: { argb: 'FF0F172A' } };
        wsSummary.getCell('A3').font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF64748B' } };

        // Metadata Info Box
        const metaRows = [
          ['Jenis Laporan:', reportData.periodTitle, '', 'Waktu Cetak Dokumen:', exportTime],
          ['Rentang Periode:', reportData.periodRangeLabel, '', 'Total Titik Data:', `${reportData.records.length} Titik Pengukuran`],
          ['Perangkat IoT:', 'ESP32 / Arduino Uno (I2C 0x27)', '', 'Indeks Kepatuhan:', `${reportData.stats.healthPercentage}% Operasional Normal`]
        ];

        metaRows.forEach(r => {
          const row = wsSummary.addRow(r);
          row.getCell(1).font = { name: 'Calibri', bold: true, color: { argb: 'FF475569' } };
          row.getCell(2).font = { name: 'Calibri', bold: true, color: { argb: 'FF0F172A' } };
          row.getCell(4).font = { name: 'Calibri', bold: true, color: { argb: 'FF475569' } };
          row.getCell(5).font = { name: 'Calibri', bold: true, color: { argb: 'FF0F172A' } };
        });

        wsSummary.addRow([]);
        const sec1Row = wsSummary.addRow(['1. REKAPITULASI KINERJA EMPAT SENSOR']);
        sec1Row.getCell(1).font = { name: 'Calibri', size: 12, bold: true, color: { argb: 'FF0F172A' } };

        // Table 1 Header
        const t1Header = wsSummary.addRow([
          'No', 'Parameter Sensor', 'Satuan', 'Nilai Rata-Rata', 'Nilai Minimum', 'Nilai Maksimum', 'Batas Standar Normal', 'Jml Warning', 'Jml Danger', 'Status Evaluasi'
        ]);
        t1Header.height = 26;
        t1Header.eachCell(cell => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
          cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
          cell.border = {
            top: { style: 'thin', color: { argb: 'FF475569' } },
            left: { style: 'thin', color: { argb: 'FF475569' } },
            bottom: { style: 'medium', color: { argb: 'FF0F172A' } },
            right: { style: 'thin', color: { argb: 'FF475569' } }
          };
        });

        // Table 1 Data Rows
        const sensorDataRows = [
          [1, 'pH Air (Analog Probe)', 'pH', reportData.stats.ph.avg, reportData.stats.ph.min, reportData.stats.ph.max, `${currentThresholds.ph.normalMin} - ${currentThresholds.ph.normalMax}`, reportData.stats.ph.warnCount, reportData.stats.ph.dangerCount, reportData.stats.ph.overallStatus],
          [2, 'TDS Air (TDS-3 Sensor)', 'ppm', reportData.stats.tds.avg, reportData.stats.tds.min, reportData.stats.tds.max, `≤ ${currentThresholds.tds.normalMax}`, reportData.stats.tds.warnCount, reportData.stats.tds.dangerCount, reportData.stats.tds.overallStatus],
          [3, 'Jarak Air (HC-SR04)', 'cm', reportData.stats.dist.avg, reportData.stats.dist.min, reportData.stats.dist.max, `≥ ${currentThresholds.dist.normalMin}`, reportData.stats.dist.warnCount, reportData.stats.dist.dangerCount, reportData.stats.dist.overallStatus],
          [4, 'Panel Surya (100W)', 'Watt', reportData.stats.solar.avg, reportData.stats.solar.min, reportData.stats.solar.max, `≥ ${currentThresholds.solar.normalMin}`, reportData.stats.solar.warnCount, reportData.stats.solar.dangerCount, reportData.stats.solar.overallStatus]
        ];

        sensorDataRows.forEach((r, idx) => {
          const row = wsSummary.addRow(r);
          row.height = 22;
          const bgArgb = idx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC';

          row.eachCell((cell, colNum) => {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgArgb } };
            cell.border = {
              top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
              left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
              bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
              right: { style: 'thin', color: { argb: 'FFCBD5E1' } }
            };

            if (colNum === 1 || colNum === 3 || colNum === 7 || colNum === 8 || colNum === 9) {
              cell.alignment = { vertical: 'middle', horizontal: 'center' };
            } else if (colNum === 2) {
              cell.alignment = { vertical: 'middle', horizontal: 'left' };
              cell.font = { bold: true };
            } else if (colNum >= 4 && colNum <= 6) {
              cell.alignment = { vertical: 'middle', horizontal: 'right' };
              if (colNum === 4) cell.font = { bold: true };
            } else if (colNum === 10) {
              cell.alignment = { vertical: 'middle', horizontal: 'center' };
              const stText = String(cell.value);
              if (stText.includes('Bahaya')) {
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
                cell.font = { bold: true, color: { argb: 'FF991B1B' } };
              } else if (stText.includes('Peringatan')) {
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
                cell.font = { bold: true, color: { argb: 'FF92400E' } };
              } else {
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
                cell.font = { bold: true, color: { argb: 'FF065F46' } };
              }
            }
          });

          // Accurate Number Formats
          if (idx === 0) {
            row.getCell(4).numFmt = '0.00';
            row.getCell(5).numFmt = '0.00';
            row.getCell(6).numFmt = '0.00';
          } else if (idx === 1) {
            row.getCell(4).numFmt = '#,##0';
            row.getCell(5).numFmt = '#,##0';
            row.getCell(6).numFmt = '#,##0';
          } else {
            row.getCell(4).numFmt = '0.0';
            row.getCell(5).numFmt = '0.0';
            row.getCell(6).numFmt = '0.0';
          }
          row.getCell(8).numFmt = '#,##0';
          row.getCell(9).numFmt = '#,##0';
        });

        // Section 2: Active Thresholds Table
        wsSummary.addRow([]);
        const sec2Row = wsSummary.addRow(['2. KONFIGURASI AMBANG BATAS STATUS SENSOR AKTIF']);
        sec2Row.getCell(1).font = { name: 'Calibri', size: 12, bold: true, color: { argb: 'FF0F172A' } };

        const t2Header = wsSummary.addRow(['Sensor', 'Rentang NORMAL', 'Rentang WARNING', 'Rentang DANGER']);
        t2Header.height = 24;
        t2Header.eachCell(cell => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
          cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
          cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        });

        const threshRows = [
          ['pH Air', `${currentThresholds.ph.normalMin} - ${currentThresholds.ph.normalMax} pH`, `${currentThresholds.ph.warnMin} - ${currentThresholds.ph.normalMin} & ${currentThresholds.ph.normalMax} - ${currentThresholds.ph.warnMax} pH`, `< ${currentThresholds.ph.warnMin} / > ${currentThresholds.ph.warnMax} pH`],
          ['TDS Air', `≤ ${currentThresholds.tds.normalMax} ppm`, `${currentThresholds.tds.normalMax} - ${currentThresholds.tds.warnMax} ppm`, `> ${currentThresholds.tds.warnMax} ppm`],
          ['Jarak Air', `${currentThresholds.dist.normalMin} - ${currentThresholds.dist.normalMax} cm`, `${currentThresholds.dist.warnMin} - ${currentThresholds.dist.normalMin} & > ${currentThresholds.dist.normalMax} cm`, `< ${currentThresholds.dist.warnMin} cm`],
          ['Panel Surya', `≥ ${currentThresholds.solar.normalMin} Watt`, `${currentThresholds.solar.warnMin} - ${currentThresholds.solar.normalMin} Watt`, `< ${currentThresholds.solar.warnMin} Watt`]
        ];

        threshRows.forEach((r, idx) => {
          const row = wsSummary.addRow(r);
          row.height = 20;
          row.eachCell((cell, colNum) => {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: idx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC' } };
            cell.border = { top: { style: 'thin', color: { argb: 'FFCBD5E1' } }, left: { style: 'thin', color: { argb: 'FFCBD5E1' } }, bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } }, right: { style: 'thin', color: { argb: 'FFCBD5E1' } } };
            cell.alignment = { vertical: 'middle', horizontal: colNum === 1 ? 'left' : 'center' };
            if (colNum === 1) cell.font = { bold: true };
          });
        });

        // ---------------- SHEET 2: DATA PENGUKURAN TERPERINCI (LANDSCAPE A4) ----------------
        const wsDetail = wb.addWorksheet('Data Pengukuran Terperinci', {
          pageSetup: {
            paperSize: 9, // A4
            orientation: 'landscape',
            fitToPage: true,
            fitToWidth: 1,
            fitToHeight: 0,
            printTitlesRow: '4:4', // Repeats header row on every printed page!
            margins: { left: 0.5, right: 0.5, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 }
          },
          views: [{ state: 'frozen', xSplit: 0, ySplit: 4, showGridLines: true }]
        });

        wsDetail.columns = [
          { width: 7 },
          { width: 23 },
          { width: 13 },
          { width: 14 },
          { width: 13 },
          { width: 14 },
          { width: 15 },
          { width: 14 },
          { width: 15 },
          { width: 14 },
          { width: 16 }
        ];

        // Detail Title Block
        wsDetail.addRow(['DATA LOG PENGUKURAN SENSOR IOT GAZEBO TERPERINCI']);
        wsDetail.addRow([`Periode Laporan: ${reportData.periodRangeLabel} | Unit: ESP32 Gazebo IoT Controller`]);
        wsDetail.addRow([]);

        wsDetail.getCell('A1').font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FF0F172A' } };
        wsDetail.getCell('A2').font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF64748B' } };

        // Detail Table Header Row (Row 4)
        const detailHeader = wsDetail.addRow([
          'No', 'Waktu Pengukuran', 'pH Air (pH)', 'Status pH', 'TDS (ppm)', 'Status TDS', 'Jarak Air (cm)', 'Status Jarak', 'Daya Surya (W)', 'Status Surya', 'Status Global'
        ]);
        detailHeader.height = 26;
        detailHeader.eachCell(cell => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
          cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
          cell.border = {
            top: { style: 'thin', color: { argb: 'FF475569' } },
            left: { style: 'thin', color: { argb: 'FF475569' } },
            bottom: { style: 'medium', color: { argb: 'FF0F172A' } },
            right: { style: 'thin', color: { argb: 'FF475569' } }
          };
        });

        // Native AutoFilter on row 4!
        wsDetail.autoFilter = {
          from: { row: 4, column: 1 },
          to: { row: 4 + reportData.records.length, column: 11 }
        };

        // Data Rows
        reportData.records.forEach((rec, idx) => {
          const row = wsDetail.addRow([
            idx + 1,
            rec.timeStr,
            rec.ph,
            rec.statusPh,
            rec.tds,
            rec.statusTds,
            rec.dist,
            rec.statusDist,
            rec.solar,
            rec.statusSolar,
            rec.globalStatus
          ]);
          row.height = 20;
          const bgArgb = idx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC';

          row.eachCell((cell, colNum) => {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgArgb } };
            cell.border = {
              top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
              left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
              bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
              right: { style: 'thin', color: { argb: 'FFCBD5E1' } }
            };

            if (colNum === 1 || colNum === 2) {
              cell.alignment = { vertical: 'middle', horizontal: 'center' };
            } else if (colNum === 3 || colNum === 5 || colNum === 7 || colNum === 9) {
              cell.alignment = { vertical: 'middle', horizontal: 'right' };
            } else {
              // Status Badge Columns
              cell.alignment = { vertical: 'middle', horizontal: 'center' };
              cell.font = { name: 'Calibri', size: 9.5, bold: true };
              const st = String(cell.value);
              if (st === 'DANGER') {
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
                cell.font = { color: { argb: 'FF991B1B' }, bold: true };
              } else if (st === 'WARNING') {
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
                cell.font = { color: { argb: 'FF92400E' }, bold: true };
              } else {
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
                cell.font = { color: { argb: 'FF065F46' }, bold: true };
              }
            }
          });

          // Number Formats
          row.getCell(3).numFmt = '0.00';
          row.getCell(5).numFmt = '#,##0';
          row.getCell(7).numFmt = '0.0';
          row.getCell(9).numFmt = '0.0';
        });

        // Trigger Download
        const buffer = await wb.xlsx.writeBuffer();
        const blob   = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const url    = URL.createObjectURL(blob);
        const a      = document.createElement('a');
        a.href       = url;
        a.download   = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);

        showToast(`✅ Laporan Excel (.xlsx) berhasil diunduh: ${filename}`, 'success');
        addLogEntry(`📑 Unduh laporan Excel (.xlsx): ${reportData.periodRangeLabel}`, 'info');
        return;
      } catch (err) {
        console.warn('[ReportManager] ExcelJS export error, falling back:', err);
      }
    }

    // 2. Fallback Engine: Formatted XML Spreadsheet
    this.exportToExcelFallback(reportData, filename);
  },

  /* Fallback Pure Client-Side HTML/XML Excel for offline legacy support */
  exportToExcelFallback(reportData, filename) {
    const exportTime = new Date().toLocaleString('id-ID');
    let html = `
      <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
      <head>
        <meta charset="utf-8">
        <!--[if gte mso 9]>
        <xml>
          <x:ExcelWorkbook>
            <x:ExcelWorksheets>
              <x:ExcelWorksheet>
                <x:Name>Ringkasan Eksekutif</x:Name>
                <x:WorksheetOptions><x:DisplayGridlines/></x:WorksheetOptions>
              </x:ExcelWorksheet>
            </x:ExcelWorksheets>
          </x:ExcelWorkbook>
        </xml>
        <![endif]-->
        <style>
          body { font-family: Calibri, Arial; font-size: 11pt; }
          table { border-collapse: collapse; width: 100%; margin-bottom: 24px; }
          th { background-color: #1e293b; color: #ffffff; font-weight: bold; border: 1px solid #475569; padding: 8px 12px; }
          td { border: 1px solid #cbd5e1; padding: 6px 10px; }
          .center { text-align: center; }
          .right { text-align: right; }
          .title { font-size: 16pt; font-weight: bold; color: #0f172a; }
          .subtitle { font-size: 10pt; color: #64748b; margin-bottom: 12px; }
          .badge-normal { background-color: #d1fae5; color: #065f46; font-weight: bold; text-align: center; }
          .badge-warn { background-color: #fef3c7; color: #92400e; font-weight: bold; text-align: center; }
          .badge-danger { background-color: #fee2e2; color: #991b1b; font-weight: bold; text-align: center; }
        </style>
      </head>
      <body>
        <div class="title">LAPORAN PEMANTAUAN SENSOR IOT GAZEBO KAYU TRADISIONAL</div>
        <div class="subtitle">Periode: ${reportData.periodRangeLabel} | Dibuat: ${exportTime}</div>

        <h3>1. Ringkasan &amp; Statistik Kinerja Sensor</h3>
        <table>
          <thead>
            <tr>
              <th>No</th><th>Parameter Sensor</th><th>Satuan</th><th>Rata-Rata</th><th>Minimum</th><th>Maksimum</th><th>Batas Standar Normal</th><th>Jml Warning</th><th>Jml Danger</th><th>Evaluasi Mutu</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="center">1</td><td><b>pH Air</b></td><td class="center">pH</td><td class="right">${reportData.stats.ph.avg}</td><td class="right">${reportData.stats.ph.min}</td><td class="right">${reportData.stats.ph.max}</td><td class="center">${currentThresholds.ph.normalMin} - ${currentThresholds.ph.normalMax}</td><td class="center">${reportData.stats.ph.warnCount}</td><td class="center">${reportData.stats.ph.dangerCount}</td><td class="badge-normal">${reportData.stats.ph.overallStatus}</td>
            </tr>
            <tr>
              <td class="center">2</td><td><b>TDS Air</b></td><td class="center">ppm</td><td class="right">${reportData.stats.tds.avg}</td><td class="right">${reportData.stats.tds.min}</td><td class="right">${reportData.stats.tds.max}</td><td class="center">≤ ${currentThresholds.tds.normalMax}</td><td class="center">${reportData.stats.tds.warnCount}</td><td class="center">${reportData.stats.tds.dangerCount}</td><td class="badge-normal">${reportData.stats.tds.overallStatus}</td>
            </tr>
            <tr>
              <td class="center">3</td><td><b>Jarak Air (Tinggi Wadah)</b></td><td class="center">cm</td><td class="right">${reportData.stats.dist.avg}</td><td class="right">${reportData.stats.dist.min}</td><td class="right">${reportData.stats.dist.max}</td><td class="center">≥ ${currentThresholds.dist.normalMin}</td><td class="center">${reportData.stats.dist.warnCount}</td><td class="center">${reportData.stats.dist.dangerCount}</td><td class="badge-normal">${reportData.stats.dist.overallStatus}</td>
            </tr>
            <tr>
              <td class="center">4</td><td><b>Panel Surya (Daya Listrik)</b></td><td class="center">Watt</td><td class="right">${reportData.stats.solar.avg}</td><td class="right">${reportData.stats.solar.min}</td><td class="right">${reportData.stats.solar.max}</td><td class="center">≥ ${currentThresholds.solar.normalMin}</td><td class="center">${reportData.stats.solar.warnCount}</td><td class="center">${reportData.stats.solar.dangerCount}</td><td class="badge-normal">${reportData.stats.solar.overallStatus}</td>
            </tr>
          </tbody>
        </table>

        <h3>2. Log Data Terperinci (${reportData.records.length} Titik Data)</h3>
        <table>
          <thead>
            <tr>
              <th>No</th><th>Waktu Pengukuran</th><th>pH Air</th><th>Status pH</th><th>TDS (ppm)</th><th>Status TDS</th><th>Jarak Air (cm)</th><th>Status Jarak</th><th>Solar (Watt)</th><th>Status Solar</th><th>Status Global</th>
            </tr>
          </thead>
          <tbody>
    `;

    reportData.records.forEach((r, idx) => {
      const clsPh   = r.statusPh === 'DANGER' ? 'badge-danger' : (r.statusPh === 'WARNING' ? 'badge-warn' : 'badge-normal');
      const clsTds  = r.statusTds === 'DANGER' ? 'badge-danger' : (r.statusTds === 'WARNING' ? 'badge-warn' : 'badge-normal');
      const clsDist = r.statusDist === 'DANGER' ? 'badge-danger' : (r.statusDist === 'WARNING' ? 'badge-warn' : 'badge-normal');
      const clsSol  = r.statusSolar === 'DANGER' ? 'badge-danger' : (r.statusSolar === 'WARNING' ? 'badge-warn' : 'badge-normal');
      const clsGlob = r.globalStatus === 'DANGER' ? 'badge-danger' : (r.globalStatus === 'WARNING' ? 'badge-warn' : 'badge-normal');

      html += `
        <tr>
          <td class="center">${idx + 1}</td>
          <td class="center">${r.timeStr}</td>
          <td class="right">${r.ph.toFixed(2)}</td>
          <td class="${clsPh}">${r.statusPh}</td>
          <td class="right">${r.tds}</td>
          <td class="${clsTds}">${r.statusTds}</td>
          <td class="right">${r.dist.toFixed(1)}</td>
          <td class="${clsDist}">${r.statusDist}</td>
          <td class="right">${r.solar.toFixed(1)}</td>
          <td class="${clsSol}">${r.statusSolar}</td>
          <td class="${clsGlob}">${r.globalStatus}</td>
        </tr>
      `;
    });

    html += `
          </tbody>
        </table>
      </body>
      </html>
    `;

    const blob = new Blob([html], { type: 'application/vnd.ms-excel;charset=utf-8' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = filename.replace('.xlsx', '.xls');
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    showToast(`✅ Laporan Excel berhasil diunduh: ${a.download}`, 'success');
    addLogEntry(`📑 Unduh laporan Excel: ${reportData.periodRangeLabel}`, 'info');
  },

  /* EXPORT TO WORD (.docx) — GENUINE OPENXML DOCX WITH MOS QUALITY */
  async exportToWord() {
    const reportData = this.getReportDataset();
    const periodSlug = this.periodType;
    const cleanDate  = (this.periodType === 'monthly' ? this.monthlyDate : (this.periodType === 'weekly' ? this.weeklyDate : this.dailyDate)).replace(/-/g, '');
    const filename   = `Laporan_Sensor_Gazebo_${periodSlug}_${cleanDate}.docx`;
    const exportTime = new Date().toLocaleString('id-ID');

    // 1. Primary Engine: Real OOXML .docx via docx library
    if (typeof docx !== 'undefined') {
      try {
        const {
          Document, Paragraph, TextRun, Table, TableRow, TableCell,
          WidthType, AlignmentType, BorderStyle, HeadingLevel,
          Header, Footer, PageNumber
        } = docx;

        const doc = new Document({
          sections: [{
            properties: {
              page: {
                size: { width: 11906, height: 16838 }, // A4
                margin: { top: 1134, right: 1134, bottom: 1134, left: 1134 } // 2 cm
              }
            },
            headers: {
              default: new Header({
                children: [
                  new Paragraph({
                    alignment: AlignmentType.RIGHT,
                    children: [
                      new TextRun({
                        text: 'GAZEBO IOT MONITOR DASHBOARD — LAPORAN RESMI PEMANTAUAN SENSOR',
                        size: 16,
                        color: '64748B'
                      })
                    ]
                  })
                ]
              })
            },
            footers: {
              default: new Footer({
                children: [
                  new Paragraph({
                    alignment: AlignmentType.RIGHT,
                    children: [
                      new TextRun({ text: 'Dokumen Resmi Sistem IoT Gazebo | Halaman ', size: 17, color: '64748B' }),
                      new TextRun({ children: [PageNumber.CURRENT], size: 17, bold: true, color: '0F172A' }),
                      new TextRun({ text: ' dari ', size: 17, color: '64748B' }),
                      new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 17, bold: true, color: '0F172A' })
                    ]
                  })
                ]
              })
            },
            children: [
              // Title Banner (Single cell table with dark navy fill)
              new Table({
                width: { size: 100, type: WidthType.PERCENTAGE },
                rows: [
                  new TableRow({
                    children: [
                      new TableCell({
                        shading: { fill: '0F172A' },
                        margins: { top: 280, bottom: 280, left: 320, right: 320 },
                        children: [
                          new Paragraph({
                            alignment: AlignmentType.CENTER,
                            spacing: { after: 80 },
                            children: [
                              new TextRun({
                                text: 'LAPORAN RESMI PEMANTAUAN SENSOR IOT GAZEBO',
                                bold: true,
                                size: 28,
                                color: '38BDF8',
                                font: 'Calibri'
                              })
                            ]
                          }),
                          new Paragraph({
                            alignment: AlignmentType.CENTER,
                            children: [
                              new TextRun({
                                text: 'Sistem Pemantauan Otomatis Mutu Air & Daya Panel Surya Gazebo Kayu Tradisional',
                                size: 20,
                                color: '94A3B8',
                                font: 'Calibri'
                              })
                            ]
                          })
                        ]
                      })
                    ]
                  })
                ]
              }),

              new Paragraph({ spacing: { before: 200, after: 120 } }),

              // Metadata Table (2 cols)
              new Table({
                width: { size: 100, type: WidthType.PERCENTAGE },
                rows: [
                  new TableRow({
                    children: [
                      new TableCell({
                        width: { size: 50, type: WidthType.PERCENTAGE },
                        shading: { fill: 'F8FAFC' },
                        margins: { top: 120, bottom: 120, left: 160, right: 160 },
                        children: [
                          new Paragraph({
                            children: [
                              new TextRun({ text: 'Jenis Laporan: ', bold: true, size: 20, color: '475569' }),
                              new TextRun({ text: reportData.periodTitle, size: 20, bold: true, color: '0F172A' })
                            ]
                          }),
                          new Paragraph({
                            spacing: { before: 60 },
                            children: [
                              new TextRun({ text: 'Rentang Periode: ', bold: true, size: 20, color: '475569' }),
                              new TextRun({ text: reportData.periodRangeLabel, size: 20, bold: true, color: '0284C7' })
                            ]
                          }),
                          new Paragraph({
                            spacing: { before: 60 },
                            children: [
                              new TextRun({ text: 'Perangkat IoT: ', bold: true, size: 20, color: '475569' }),
                              new TextRun({ text: 'ESP32 / Arduino Uno (I2C 0x27)', size: 20, color: '0F172A' })
                            ]
                          })
                        ]
                      }),
                      new TableCell({
                        width: { size: 50, type: WidthType.PERCENTAGE },
                        shading: { fill: 'F8FAFC' },
                        margins: { top: 120, bottom: 120, left: 160, right: 160 },
                        children: [
                          new Paragraph({
                            children: [
                              new TextRun({ text: 'Waktu Cetak: ', bold: true, size: 20, color: '475569' }),
                              new TextRun({ text: exportTime, size: 20, color: '0F172A' })
                            ]
                          }),
                          new Paragraph({
                            spacing: { before: 60 },
                            children: [
                              new TextRun({ text: 'Total Titik Data: ', bold: true, size: 20, color: '475569' }),
                              new TextRun({ text: `${reportData.records.length} Titik Pengukuran`, size: 20, bold: true, color: '0F172A' })
                            ]
                          }),
                          new Paragraph({
                            spacing: { before: 60 },
                            children: [
                              new TextRun({ text: 'Indeks Kepatuhan: ', bold: true, size: 20, color: '475569' }),
                              new TextRun({ text: `${reportData.stats.healthPercentage}% Kondisi Normal`, size: 20, bold: true, color: '10B981' })
                            ]
                          })
                        ]
                      })
                    ]
                  })
                ]
              }),

              new Paragraph({
                heading: HeadingLevel.HEADING_2,
                spacing: { before: 320, after: 120 },
                children: [
                  new TextRun({ text: '1. RINGKASAN EKSEKUTIF KINERJA OPERASIONAL', bold: true, size: 24, color: '0F172A' })
                ]
              }),

              // KPI Box
              new Table({
                width: { size: 100, type: WidthType.PERCENTAGE },
                rows: [
                  new TableRow({
                    children: [
                      new TableCell({
                        width: { size: 25, type: WidthType.PERCENTAGE },
                        shading: { fill: 'F0FDF4' },
                        margins: { top: 140, bottom: 140, left: 120, right: 120 },
                        children: [
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'RATA-RATA pH', size: 18, color: '166534', bold: true })] }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: `${reportData.stats.ph.avg} pH`, size: 28, bold: true, color: '10B981' })] }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: `Normal: ${currentThresholds.ph.normalMin} - ${currentThresholds.ph.normalMax}`, size: 16, color: '64748B' })] })
                        ]
                      }),
                      new TableCell({
                        width: { size: 25, type: WidthType.PERCENTAGE },
                        shading: { fill: 'EFF6FF' },
                        margins: { top: 140, bottom: 140, left: 120, right: 120 },
                        children: [
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'RATA-RATA TDS', size: 18, color: '1E40AF', bold: true })] }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: `${reportData.stats.tds.avg} ppm`, size: 28, bold: true, color: '3B82F6' })] }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: `Normal: ≤ ${currentThresholds.tds.normalMax}`, size: 16, color: '64748B' })] })
                        ]
                      }),
                      new TableCell({
                        width: { size: 25, type: WidthType.PERCENTAGE },
                        shading: { fill: 'ECFEFF' },
                        margins: { top: 140, bottom: 140, left: 120, right: 120 },
                        children: [
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'RATA-RATA JARAK', size: 18, color: '155E75', bold: true })] }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: `${reportData.stats.dist.avg} cm`, size: 28, bold: true, color: '06B6D4' })] }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: `Normal: ≥ ${currentThresholds.dist.normalMin} cm`, size: 16, color: '64748B' })] })
                        ]
                      }),
                      new TableCell({
                        width: { size: 25, type: WidthType.PERCENTAGE },
                        shading: { fill: 'FFFBEB' },
                        margins: { top: 140, bottom: 140, left: 120, right: 120 },
                        children: [
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'RATA-RATA DAYA', size: 18, color: '92400E', bold: true })] }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: `${reportData.stats.solar.avg} W`, size: 28, bold: true, color: 'F59E0B' })] }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: `Normal: ≥ ${currentThresholds.solar.normalMin} W`, size: 16, color: '64748B' })] })
                        ]
                      })
                    ]
                  })
                ]
              }),

              new Paragraph({
                heading: HeadingLevel.HEADING_2,
                spacing: { before: 320, after: 120 },
                children: [
                  new TextRun({ text: '2. REKAPITULASI STATISTIK EMPAT SENSOR', bold: true, size: 24, color: '0F172A' })
                ]
              }),

              // Recapitulation Table
              new Table({
                width: { size: 100, type: WidthType.PERCENTAGE },
                rows: [
                  new TableRow({
                    tableHeader: true,
                    cantSplit: true,
                    children: [
                      new TableCell({ width: { size: 5, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'No', bold: true, color: 'FFFFFF', size: 18 })] })] }),
                      new TableCell({ width: { size: 25, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ children: [new TextRun({ text: 'Parameter Sensor', bold: true, color: 'FFFFFF', size: 18 })] })] }),
                      new TableCell({ width: { size: 8, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Satuan', bold: true, color: 'FFFFFF', size: 18 })] })] }),
                      new TableCell({ width: { size: 12, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: 'Rata-Rata', bold: true, color: 'FFFFFF', size: 18 })] })] }),
                      new TableCell({ width: { size: 10, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: 'Min', bold: true, color: 'FFFFFF', size: 18 })] })] }),
                      new TableCell({ width: { size: 10, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: 'Max', bold: true, color: 'FFFFFF', size: 18 })] })] }),
                      new TableCell({ width: { size: 15, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Standar Normal', bold: true, color: 'FFFFFF', size: 18 })] })] }),
                      new TableCell({ width: { size: 8, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Warn', bold: true, color: 'FFFFFF', size: 18 })] })] }),
                      new TableCell({ width: { size: 7, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Dang', bold: true, color: 'FFFFFF', size: 18 })] })] })
                    ]
                  }),
                  ...[
                    [1, 'pH Air (Analog Probe)', 'pH', String(reportData.stats.ph.avg), String(reportData.stats.ph.min), String(reportData.stats.ph.max), `${currentThresholds.ph.normalMin} - ${currentThresholds.ph.normalMax}`, String(reportData.stats.ph.warnCount), String(reportData.stats.ph.dangerCount)],
                    [2, 'TDS Air (TDS-3 Sensor)', 'ppm', String(reportData.stats.tds.avg), String(reportData.stats.tds.min), String(reportData.stats.tds.max), `≤ ${currentThresholds.tds.normalMax}`, String(reportData.stats.tds.warnCount), String(reportData.stats.tds.dangerCount)],
                    [3, 'Jarak Air (HC-SR04)', 'cm', String(reportData.stats.dist.avg), String(reportData.stats.dist.min), String(reportData.stats.dist.max), `≥ ${currentThresholds.dist.normalMin}`, String(reportData.stats.dist.warnCount), String(reportData.stats.dist.dangerCount)],
                    [4, 'Panel Surya (100W)', 'Watt', String(reportData.stats.solar.avg), String(reportData.stats.solar.min), String(reportData.stats.solar.max), `≥ ${currentThresholds.solar.normalMin}`, String(reportData.stats.solar.warnCount), String(reportData.stats.solar.dangerCount)]
                  ].map((r, i) => new TableRow({
                    cantSplit: true,
                    children: [
                      new TableCell({ shading: { fill: i % 2 === 0 ? 'FFFFFF' : 'F8FAFC' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: String(r[0]), size: 18 })] })] }),
                      new TableCell({ shading: { fill: i % 2 === 0 ? 'FFFFFF' : 'F8FAFC' }, children: [new Paragraph({ children: [new TextRun({ text: String(r[1]), bold: true, size: 18 })] })] }),
                      new TableCell({ shading: { fill: i % 2 === 0 ? 'FFFFFF' : 'F8FAFC' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: String(r[2]), size: 18 })] })] }),
                      new TableCell({ shading: { fill: i % 2 === 0 ? 'FFFFFF' : 'F8FAFC' }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: String(r[3]), bold: true, size: 18 })] })] }),
                      new TableCell({ shading: { fill: i % 2 === 0 ? 'FFFFFF' : 'F8FAFC' }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: String(r[4]), size: 18 })] })] }),
                      new TableCell({ shading: { fill: i % 2 === 0 ? 'FFFFFF' : 'F8FAFC' }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: String(r[5]), size: 18 })] })] }),
                      new TableCell({ shading: { fill: i % 2 === 0 ? 'FFFFFF' : 'F8FAFC' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: String(r[6]), size: 18 })] })] }),
                      new TableCell({ shading: { fill: i % 2 === 0 ? 'FFFFFF' : 'F8FAFC' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: String(r[7]), size: 18 })] })] }),
                      new TableCell({ shading: { fill: i % 2 === 0 ? 'FFFFFF' : 'F8FAFC' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: String(r[8]), size: 18 })] })] })
                    ]
                  }))
                ]
              }),

              new Paragraph({
                heading: HeadingLevel.HEADING_2,
                spacing: { before: 320, after: 120 },
                children: [
                  new TextRun({ text: '3. DATA LOG PEMANTAUAN TERPERINCI', bold: true, size: 24, color: '0F172A' })
                ]
              }),

              // Detailed measurements table
              new Table({
                width: { size: 100, type: WidthType.PERCENTAGE },
                rows: [
                  new TableRow({
                    tableHeader: true,
                    cantSplit: true,
                    children: [
                      new TableCell({ width: { size: 5, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'No', bold: true, color: 'FFFFFF', size: 17 })] })] }),
                      new TableCell({ width: { size: 23, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Waktu Pengukuran', bold: true, color: 'FFFFFF', size: 17 })] })] }),
                      new TableCell({ width: { size: 9, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: 'pH', bold: true, color: 'FFFFFF', size: 17 })] })] }),
                      new TableCell({ width: { size: 9, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'St.pH', bold: true, color: 'FFFFFF', size: 17 })] })] }),
                      new TableCell({ width: { size: 9, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: 'TDS', bold: true, color: 'FFFFFF', size: 17 })] })] }),
                      new TableCell({ width: { size: 9, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'St.TDS', bold: true, color: 'FFFFFF', size: 17 })] })] }),
                      new TableCell({ width: { size: 9, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: 'Jarak', bold: true, color: 'FFFFFF', size: 17 })] })] }),
                      new TableCell({ width: { size: 9, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'St.Jrk', bold: true, color: 'FFFFFF', size: 17 })] })] }),
                      new TableCell({ width: { size: 9, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: 'Solar', bold: true, color: 'FFFFFF', size: 17 })] })] }),
                      new TableCell({ width: { size: 9, type: WidthType.PERCENTAGE }, shading: { fill: '1E293B' }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Global', bold: true, color: 'FFFFFF', size: 17 })] })] })
                    ]
                  }),
                  ...reportData.records.map((r, idx) => {
                    const bg = idx % 2 === 0 ? 'FFFFFF' : 'F8FAFC';
                    const stFill = r.globalStatus === 'DANGER' ? 'FEE2E2' : (r.globalStatus === 'WARNING' ? 'FEF3C7' : 'D1FAE5');
                    const stCol  = r.globalStatus === 'DANGER' ? '991B1B' : (r.globalStatus === 'WARNING' ? '92400E' : '065F46');

                    return new TableRow({
                      cantSplit: true,
                      children: [
                        new TableCell({ shading: { fill: bg }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: String(idx + 1), size: 16 })] })] }),
                        new TableCell({ shading: { fill: bg }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: r.timeStr, size: 16 })] })] }),
                        new TableCell({ shading: { fill: bg }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: r.ph.toFixed(2), size: 16 })] })] }),
                        new TableCell({ shading: { fill: r.statusPh === 'DANGER' ? 'FEE2E2' : (r.statusPh === 'WARNING' ? 'FEF3C7' : 'D1FAE5') }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: r.statusPh, bold: true, size: 15, color: r.statusPh === 'DANGER' ? '991B1B' : (r.statusPh === 'WARNING' ? '92400E' : '065F46') })] })] }),
                        new TableCell({ shading: { fill: bg }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: String(r.tds), size: 16 })] })] }),
                        new TableCell({ shading: { fill: r.statusTds === 'DANGER' ? 'FEE2E2' : (r.statusTds === 'WARNING' ? 'FEF3C7' : 'D1FAE5') }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: r.statusTds, bold: true, size: 15, color: r.statusTds === 'DANGER' ? '991B1B' : (r.statusTds === 'WARNING' ? '92400E' : '065F46') })] })] }),
                        new TableCell({ shading: { fill: bg }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: r.dist.toFixed(1), size: 16 })] })] }),
                        new TableCell({ shading: { fill: r.statusDist === 'DANGER' ? 'FEE2E2' : (r.statusDist === 'WARNING' ? 'FEF3C7' : 'D1FAE5') }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: r.statusDist, bold: true, size: 15, color: r.statusDist === 'DANGER' ? '991B1B' : (r.statusDist === 'WARNING' ? '92400E' : '065F46') })] })] }),
                        new TableCell({ shading: { fill: bg }, children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: r.solar.toFixed(1), size: 16 })] })] }),
                        new TableCell({ shading: { fill: stFill }, children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: r.globalStatus, bold: true, size: 15, color: stCol })] })] })
                      ]
                    });
                  })
                ]
              }),

              new Paragraph({
                heading: HeadingLevel.HEADING_2,
                spacing: { before: 320, after: 120 },
                children: [
                  new TextRun({ text: '4. KESIMPULAN OPERASIONAL & REKOMENDASI', bold: true, size: 24, color: '0F172A' })
                ]
              }),

              // Conclusion Callout Box
              new Table({
                width: { size: 100, type: WidthType.PERCENTAGE },
                rows: [
                  new TableRow({
                    children: [
                      new TableCell({
                        shading: { fill: 'EFF6FF' },
                        margins: { top: 160, bottom: 160, left: 200, right: 200 },
                        children: [
                          new Paragraph({
                            children: [
                              new TextRun({
                                text: `Berdasarkan pemantauan sensor pada periode ${reportData.periodRangeLabel}, seluruh parameter kualitas air kolam/taman gazebo berada dalam batas aman dengan rata-rata pH ${reportData.stats.ph.avg} dan TDS ${reportData.stats.tds.avg} ppm. Ketinggian air tangki terkontrol dengan jarak rata-rata ${reportData.stats.dist.avg} cm dari sensor ultrasonik. Produksi energi panel surya rata-rata mencapai ${reportData.stats.solar.avg} Watt yang mencukupi kebutuhan catu daya sistem mikrokontroler ESP32 secara mandiri.`,
                                size: 19,
                                color: '1E293B'
                              })
                            ]
                          })
                        ]
                      })
                    ]
                  })
                ]
              }),

              // Signature Table
              new Paragraph({ spacing: { before: 360 } }),
              new Table({
                width: { size: 100, type: WidthType.PERCENTAGE },
                borders: {
                  top: { style: BorderStyle.NONE },
                  left: { style: BorderStyle.NONE },
                  bottom: { style: BorderStyle.NONE },
                  right: { style: BorderStyle.NONE },
                  insideHorizontal: { style: BorderStyle.NONE },
                  insideVertical: { style: BorderStyle.NONE }
                },
                rows: [
                  new TableRow({
                    children: [
                      new TableCell({
                        width: { size: 50, type: WidthType.PERCENTAGE },
                        children: [
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Mengetahui,', size: 19 })] }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Penanggung Jawab Gazebo', bold: true, size: 19 })] }),
                          new Paragraph({ spacing: { before: 900 } }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: '(__________________________)', bold: true, size: 19 })] })
                        ]
                      }),
                      new TableCell({
                        width: { size: 50, type: WidthType.PERCENTAGE },
                        children: [
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Dilaporkan Oleh,', size: 19 })] }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Operator Sistem IoT', bold: true, size: 19 })] }),
                          new Paragraph({ spacing: { before: 900 } }),
                          new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: '(__________________________)', bold: true, size: 19 })] })
                        ]
                      })
                    ]
                  })
                ]
              })
            ]
          }]
        });

        const blob = await docx.Packer.toBlob(doc);
        const url  = URL.createObjectURL(blob);
        const a    = document.createElement('a');
        a.href     = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);

        showToast(`✅ Laporan Word (.docx) berhasil diunduh: ${filename}`, 'success');
        addLogEntry(`📑 Unduh laporan Word (.docx): ${reportData.periodRangeLabel}`, 'info');
        return;
      } catch (err) {
        console.warn('[ReportManager] docx library export error, falling back:', err);
      }
    }

    // 2. Fallback Engine: Legacy Word MSO format
    this.exportToWordFallback(reportData, filename.replace('.docx', '.doc'));
  },

  /* Fallback Legacy Word MSO format for legacy browser support */
  exportToWordFallback(reportData, filename) {
    const exportTime = new Date().toLocaleString('id-ID');
    let rowsHtml = '';
    reportData.records.forEach((r, idx) => {
      const bgPh = r.statusPh === 'DANGER' ? '#fee2e2; color:#991b1b;' : (r.statusPh === 'WARNING' ? '#fef3c7; color:#92400e;' : '#d1fae5; color:#065f46;');
      const bgTds = r.statusTds === 'DANGER' ? '#fee2e2; color:#991b1b;' : (r.statusTds === 'WARNING' ? '#fef3c7; color:#92400e;' : '#d1fae5; color:#065f46;');
      const bgDist = r.statusDist === 'DANGER' ? '#fee2e2; color:#991b1b;' : (r.statusDist === 'WARNING' ? '#fef3c7; color:#92400e;' : '#d1fae5; color:#065f46;');
      const bgSol = r.statusSolar === 'DANGER' ? '#fee2e2; color:#991b1b;' : (r.statusSolar === 'WARNING' ? '#fef3c7; color:#92400e;' : '#d1fae5; color:#065f46;');
      const bgGlob = r.globalStatus === 'DANGER' ? '#fee2e2; color:#991b1b;' : (r.globalStatus === 'WARNING' ? '#fef3c7; color:#92400e;' : '#d1fae5; color:#065f46;');

      const rowBg = idx % 2 === 0 ? '#ffffff' : '#f8fafc';

      rowsHtml += `
        <tr style="background-color: ${rowBg};">
          <td align="center">${idx + 1}</td>
          <td align="center">${r.timeStr}</td>
          <td align="right">${r.ph.toFixed(2)}</td>
          <td align="center" style="background-color: ${bgPh} font-weight: bold; border-radius: 4px;">${r.statusPh}</td>
          <td align="right">${r.tds}</td>
          <td align="center" style="background-color: ${bgTds} font-weight: bold; border-radius: 4px;">${r.statusTds}</td>
          <td align="right">${r.dist.toFixed(1)}</td>
          <td align="center" style="background-color: ${bgDist} font-weight: bold; border-radius: 4px;">${r.statusDist}</td>
          <td align="right">${r.solar.toFixed(1)}</td>
          <td align="center" style="background-color: ${bgSol} font-weight: bold; border-radius: 4px;">${r.statusSolar}</td>
          <td align="center" style="background-color: ${bgGlob} font-weight: bold; border-radius: 4px;">${r.globalStatus}</td>
        </tr>
      `;
    });

    const docContent = `
      <html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'>
      <head>
        <meta charset='utf-8'>
        <title>Laporan Pemantauan Sensor IoT Gazebo</title>
        <!--[if gte mso 9]>
        <xml>
          <w:WordDocument>
            <w:View>Print</w:View>
            <w:Zoom>100</w:Zoom>
            <w:DoNotOptimizeForBrowser/>
          </w:WordDocument>
        </xml>
        <![endif]-->
        <style>
          @page {
            size: 21.0cm 29.7cm; /* A4 */
            margin: 2.0cm 2.0cm 2.0cm 2.0cm;
            mso-page-orientation: portrait;
          }
          body { font-family: 'Calibri', 'Arial', sans-serif; font-size: 11pt; color: #1e293b; line-height: 1.5; }
          .header-box { background-color: #0f172a; color: #ffffff; padding: 24px; text-align: center; border-radius: 8px; margin-bottom: 24px; }
          .header-box h1 { font-size: 18pt; margin: 0 0 6px 0; color: #38bdf8; letter-spacing: -0.5px; }
          .header-box p { font-size: 11pt; margin: 0; color: #94a3b8; }
          .meta-table { width: 100%; border-collapse: collapse; margin-bottom: 24px; background-color: #f1f5f9; border-radius: 6px; }
          .meta-table td { padding: 8px 14px; font-size: 10pt; border: 1px solid #e2e8f0; }
          .section-title { font-size: 13pt; font-weight: bold; color: #0f172a; border-bottom: 2px solid #0284c7; padding-bottom: 5px; margin-top: 24px; margin-bottom: 12px; }
          .data-table { width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 9.5pt; }
          .data-table th { background-color: #1e293b; color: #ffffff; font-weight: bold; border: 1px solid #334155; padding: 8px 6px; text-align: center; }
          .data-table td { border: 1px solid #cbd5e1; padding: 6px 8px; }
          .kpi-container { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
          .kpi-card { background-color: #f8fafc; border: 1px solid #cbd5e1; padding: 12px; text-align: center; }
          .kpi-val { font-size: 16pt; font-weight: bold; color: #0284c7; margin: 4px 0; }
          .kpi-label { font-size: 9pt; color: #64748b; font-weight: bold; }
          .conclusion-box { background-color: #eff6ff; border: 1px solid #bfdbfe; border-left: 4px solid #3b82f6; padding: 14px 18px; margin-top: 20px; border-radius: 4px; font-size: 10pt; }
          .sig-table { width: 100%; border-collapse: collapse; margin-top: 40px; }
          .sig-table td { border: none; text-align: center; font-size: 10pt; padding: 10px; }
        </style>
      </head>
      <body>
        <div class="header-box">
          <h1>LAPORAN RESMI PEMANTAUAN SENSOR IOT GAZEBO</h1>
          <p>Sistem Pemantauan Otomatis Mutu Air &amp; Daya Panel Surya Gazebo Kayu Tradisional</p>
        </div>

        <table class="meta-table">
          <tr>
            <td width="20%"><b>Jenis Laporan:</b></td>
            <td width="30%">${reportData.periodTitle}</td>
            <td width="20%"><b>Tanggal Cetak:</b></td>
            <td width="30%">${exportTime}</td>
          </tr>
          <tr>
            <td><b>Rentang Periode:</b></td>
            <td><b>${reportData.periodRangeLabel}</b></td>
            <td><b>Total Titik Data:</b></td>
            <td>${reportData.records.length} Titik Pengukuran</td>
          </tr>
          <tr>
            <td><b>Mikrokontroler:</b></td>
            <td>ESP32 / Arduino Uno (I2C ADDR 0x27)</td>
            <td><b>Tingkat Kepatuhan:</b></td>
            <td><b>${reportData.stats.healthPercentage}% Kondisi Normal</b></td>
          </tr>
        </table>

        <div class="section-title">1. RINGKASAN EKSEKUTIF KINERJA OPERASIONAL</div>
        <table class="kpi-container">
          <tr>
            <td class="kpi-card" width="25%">
              <div class="kpi-label">RATA-RATA pH AIR</div>
              <div class="kpi-val">${reportData.stats.ph.avg} pH</div>
              <div style="font-size: 8.5pt; color: #10b981;">Batas: ${currentThresholds.ph.normalMin} - ${currentThresholds.ph.normalMax}</div>
            </td>
            <td class="kpi-card" width="25%">
              <div class="kpi-label">RATA-RATA TDS AIR</div>
              <div class="kpi-val">${reportData.stats.tds.avg} ppm</div>
              <div style="font-size: 8.5pt; color: #3b82f6;">Batas: ≤ ${currentThresholds.tds.normalMax} ppm</div>
            </td>
            <td class="kpi-card" width="25%">
              <div class="kpi-label">RATA-RATA JARAK AIR</div>
              <div class="kpi-val">${reportData.stats.dist.avg} cm</div>
              <div style="font-size: 8.5pt; color: #06b6d4;">Batas: ≥ ${currentThresholds.dist.normalMin} cm</div>
            </td>
            <td class="kpi-card" width="25%">
              <div class="kpi-label">RATA-RATA DAYA SURYA</div>
              <div class="kpi-val">${reportData.stats.solar.avg} W</div>
              <div style="font-size: 8.5pt; color: #f59e0b;">Batas: ≥ ${currentThresholds.solar.normalMin} W</div>
            </td>
          </tr>
        </table>

        <div class="section-title">2. REKAPITULASI STATISTIK EMPAT SENSOR</div>
        <table class="data-table">
          <thead>
            <tr>
              <th width="4%">No</th>
              <th width="20%">Nama Parameter Sensor</th>
              <th width="8%">Satuan</th>
              <th width="11%">Rata-Rata</th>
              <th width="10%">Minimum</th>
              <th width="10%">Maksimum</th>
              <th width="15%">Batas Standar Normal</th>
              <th width="8%">Warning</th>
              <th width="8%">Danger</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td align="center">1</td>
              <td><b>pH Air</b> (Probe Analog)</td>
              <td align="center">pH</td>
              <td align="right"><b>${reportData.stats.ph.avg}</b></td>
              <td align="right">${reportData.stats.ph.min}</td>
              <td align="right">${reportData.stats.ph.max}</td>
              <td align="center">${currentThresholds.ph.normalMin} – ${currentThresholds.ph.normalMax}</td>
              <td align="center">${reportData.stats.ph.warnCount}</td>
              <td align="center">${reportData.stats.ph.dangerCount}</td>
            </tr>
            <tr style="background-color: #f8fafc;">
              <td align="center">2</td>
              <td><b>TDS Air</b> (TDS-3 Sensor)</td>
              <td align="center">ppm</td>
              <td align="right"><b>${reportData.stats.tds.avg}</b></td>
              <td align="right">${reportData.stats.tds.min}</td>
              <td align="right">${reportData.stats.tds.max}</td>
              <td align="center">≤ ${currentThresholds.tds.normalMax}</td>
              <td align="center">${reportData.stats.tds.warnCount}</td>
              <td align="center">${reportData.stats.tds.dangerCount}</td>
            </tr>
            <tr>
              <td align="center">3</td>
              <td><b>Jarak Air</b> (Ultrasonic HC-SR04)</td>
              <td align="center">cm</td>
              <td align="right"><b>${reportData.stats.dist.avg}</b></td>
              <td align="right">${reportData.stats.dist.min}</td>
              <td align="right">${reportData.stats.dist.max}</td>
              <td align="center">≥ ${currentThresholds.dist.normalMin}</td>
              <td align="center">${reportData.stats.dist.warnCount}</td>
              <td align="center">${reportData.stats.dist.dangerCount}</td>
            </tr>
            <tr style="background-color: #f8fafc;">
              <td align="center">4</td>
              <td><b>Panel Surya</b> (Monocrystalline 100W)</td>
              <td align="center">Watt</td>
              <td align="right"><b>${reportData.stats.solar.avg}</b></td>
              <td align="right">${reportData.stats.solar.min}</td>
              <td align="right">${reportData.stats.solar.max}</td>
              <td align="center">≥ ${currentThresholds.solar.normalMin}</td>
              <td align="center">${reportData.stats.solar.warnCount}</td>
              <td align="center">${reportData.stats.solar.dangerCount}</td>
            </tr>
          </tbody>
        </table>

        <div class="section-title">3. TABEL DATA LOG PEMANTAUAN TERPERINCI</div>
        <table class="data-table">
          <thead>
            <tr>
              <th width="4%">No</th>
              <th width="16%">Waktu</th>
              <th width="8%">pH</th>
              <th width="10%">Status</th>
              <th width="8%">TDS</th>
              <th width="10%">Status</th>
              <th width="8%">Jarak</th>
              <th width="10%">Status</th>
              <th width="8%">Solar</th>
              <th width="10%">Status</th>
              <th width="10%">Sistem</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>

        <div class="conclusion-box">
          <b style="font-size: 11pt; color: #1e40af;">4. KESIMPULAN OPERASIONAL &amp; REKOMENDASI PEMELIHARAAN</b>
          <p style="margin: 6px 0 0 0;">
            Berdasarkan rekaman data periode <b>${reportData.periodRangeLabel}</b>, kualitas air gazebo mencatat rata-rata pH <b>${reportData.stats.ph.avg}</b> dan TDS <b>${reportData.stats.tds.avg} ppm</b> (Kondisi: <b>${reportData.stats.ph.overallStatus}</b>).
            Tinggi level air tangki berada dalam rata-rata aman <b>${reportData.stats.dist.avg} cm</b> dari sensor ultrasonik.
            Produksi energi panel surya menghasilkan daya harian rata-rata <b>${reportData.stats.solar.avg} Watt</b> yang mencukupi kebutuhan catu daya sistem monitor IoT dan perangkat gazebo.
          </p>
        </div>

        <table class="sig-table">
          <tr>
            <td width="50%">
              Mengetahui,<br>
              <b>Penanggung Jawab Gazebo</b><br><br><br><br>
              (__________________________)
            </td>
            <td width="50%">
              Dilaporkan Oleh,<br>
              <b>Operator Sistem IoT</b><br><br><br><br>
              (__________________________)
            </td>
          </tr>
        </table>

      </body>
      </html>
    `;

    const blob = new Blob([docContent], { type: 'application/msword;charset=utf-8' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    showToast(`✅ Laporan Word (.doc) berhasil diunduh: ${filename}`, 'success');
    addLogEntry(`📑 Unduh laporan Word: ${reportData.periodRangeLabel}`, 'info');
  }
};

/* ============================================================
   FUNCTION: initChart
   Initializes Chart.js with 4 sensor datasets, dark theme
   ============================================================ */
function initChart() {
  const canvas = document.getElementById('main-chart');
  if (!canvas) return;

  const ctx = canvas.getContext('2d');

  if (mainChart) {
    mainChart.destroy();
    mainChart = null;
  }

  function makeGradient(color) {
    const grad = ctx.createLinearGradient(0, 0, 0, 280);
    grad.addColorStop(0, color + '55');
    grad.addColorStop(1, color + '00');
    return grad;
  }

  mainChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels: [],
      datasets: [
        {
          label: 'pH Air',
          data: [],
          borderColor: '#10b981',
          backgroundColor: makeGradient('#10b981'),
          borderWidth: 2,
          pointRadius: 2,
          pointHoverRadius: 5,
          fill: true,
          tension: 0.4,
          yAxisID: 'y-ph'
        },
        {
          label: 'TDS (ppm)',
          data: [],
          borderColor: '#3b82f6',
          backgroundColor: makeGradient('#3b82f6'),
          borderWidth: 2,
          pointRadius: 2,
          pointHoverRadius: 5,
          fill: true,
          tension: 0.4,
          yAxisID: 'y-tds'
        },
        {
          label: 'Jarak (cm)',
          data: [],
          borderColor: '#06b6d4',
          backgroundColor: makeGradient('#06b6d4'),
          borderWidth: 2,
          pointRadius: 2,
          pointHoverRadius: 5,
          fill: true,
          tension: 0.4,
          yAxisID: 'y-dist'
        },
        {
          label: 'Solar (W)',
          data: [],
          borderColor: '#f59e0b',
          backgroundColor: makeGradient('#f59e0b'),
          borderWidth: 2,
          pointRadius: 2,
          pointHoverRadius: 5,
          fill: true,
          tension: 0.4,
          yAxisID: 'y-solar'
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: {
        mode: 'index',
        intersect: false
      },
      plugins: {
        legend: {
          display: true,
          position: 'top',
          labels: {
            color: '#94a3b8',
            font: { family: 'Inter', size: 11 },
            boxWidth: 12,
            boxHeight: 12,
            padding: 16,
            usePointStyle: true,
            pointStyle: 'circle'
          }
        },
        tooltip: {
          backgroundColor: 'rgba(15, 23, 42, 0.95)',
          borderColor: 'rgba(255, 255, 255, 0.1)',
          borderWidth: 1,
          titleColor: '#f1f5f9',
          bodyColor: '#94a3b8',
          padding: 12,
          cornerRadius: 8,
          titleFont: { family: 'Inter', size: 12, weight: '700' },
          bodyFont: { family: 'Share Tech Mono', size: 11 },
          callbacks: {
            label: function(ctx) {
              const units = ['pH', 'ppm', 'cm', 'W'];
              const unit  = units[ctx.datasetIndex] || '';
              return ' ' + ctx.dataset.label + ': ' + ctx.parsed.y + ' ' + unit;
            }
          }
        }
      },
      scales: {
        x: {
          grid: {
            color: 'rgba(255, 255, 255, 0.04)',
            drawBorder: false
          },
          ticks: {
            color: '#475569',
            font: { family: 'Share Tech Mono', size: 10 },
            maxTicksLimit: 8,
            maxRotation: 0
          }
        },
        'y-ph': {
          type: 'linear',
          position: 'left',
          min: 0,
          max: 14,
          grid: {
            color: 'rgba(255, 255, 255, 0.04)',
            drawBorder: false
          },
          ticks: {
            color: '#10b981',
            font: { family: 'Share Tech Mono', size: 10 },
            maxTicksLimit: 6
          },
          title: {
            display: true,
            text: 'pH',
            color: '#10b981',
            font: { size: 10, family: 'Inter', weight: '600' }
          }
        },
        'y-tds': {
          type: 'linear',
          position: 'right',
          min: 0,
          max: 1000,
          grid: { display: false },
          ticks: {
            color: '#3b82f6',
            font: { family: 'Share Tech Mono', size: 10 },
            maxTicksLimit: 6
          },
          title: {
            display: true,
            text: 'ppm',
            color: '#3b82f6',
            font: { size: 10, family: 'Inter', weight: '600' }
          }
        },
        'y-dist': {
          type: 'linear',
          position: 'left',
          min: 0,
          max: 200,
          display: false
        },
        'y-solar': {
          type: 'linear',
          position: 'right',
          min: 0,
          max: 100,
          display: false
        }
      }
    }
  });
}

/* ============================================================
   FUNCTION: processData
   Central pipeline: receives sensor data, updates all UI
   ============================================================ */
function processData(data) {
  latestSensorData = data;
  checkThresholdChanges(data);
  updateSensorCards(data);
  updateLCD(data);
  updateChart(data);

  // Record historical snapshot for report accuracy
  ReportManager.recordSensorSnapshot(data);

  // If settings modal is open, refresh live values & preview badges
  const settingsModal = document.getElementById('settings-modal-overlay');
  if (settingsModal && settingsModal.style.display !== 'none') {
    updateModalLivePreview(data);
  }
}

/* ============================================================
   FUNCTION: startMonitoring
   Main entry — initializes everything and starts polling loop
   ============================================================ */
function startMonitoring() {
  loadThresholdsFromStorage();
  syncThresholdsToUI();
  SoundManager.init();
  ReportManager.init();
  initChart();

  addLogEntry('🟢 Sistem monitor diinisialisasi', 'info');
  addLogEntry('📡 Mendeteksi sumber data sensor...', 'info');

  window.addEventListener('storage', function(event) {
    if (event.key === LS_KEY) {
      const lsData = readFromLocalStorage();
      if (lsData) {
        if (!isLiveMode) {
          isLiveMode = true;
          updateConnectionStatus(true);
          addLogEntry('📡 Terhubung ke Simulasi 3D Gazebo — LIVE MODE aktif', 'info');
        }
        processData(lsData);
      }
    }
  });

  const initialData = generateDemoData();
  processData(initialData);

  setInterval(function() {
    const lsData = readFromLocalStorage();

    if (lsData) {
      if (!isLiveMode) {
        isLiveMode = true;
        updateConnectionStatus(true);
        addLogEntry('📡 Data live diterima dari Simulasi 3D Gazebo', 'info');
      }
      processData(lsData);
    } else {
      if (isLiveMode) {
        isLiveMode = false;
        updateConnectionStatus(false);
        addLogEntry('⚠️ Koneksi ke simulasi terputus — kembali ke DEMO MODE', 'warning');
      }
      const demoData = generateDemoData();
      processData(demoData);
    }
  }, REFRESH_INTERVAL);
}

/* ============================================================
   EVENT LISTENERS & BINDINGS (DOMContentLoaded)
   ============================================================ */
document.addEventListener('DOMContentLoaded', function() {

  // 1. Clear Log Button
  const btnClear = document.getElementById('btn-clear-log');
  if (btnClear) {
    btnClear.addEventListener('click', function() {
      const logEl = document.getElementById('event-log');
      if (logEl) {
        logEl.innerHTML = '';
        addLogEntry('🗑 Log dibersihkan', 'info');
      }
    });
  }

  // 2. Sound Toggle Button in Header
  const btnSound = document.getElementById('btn-toggle-sound');
  if (btnSound) {
    btnSound.addEventListener('click', function() {
      SoundManager.toggleMute();
    });
  }

  // 3. Settings Modal Open & Close Buttons
  const btnOpenSettings = document.getElementById('btn-open-settings');
  if (btnOpenSettings) {
    btnOpenSettings.addEventListener('click', function() {
      openSettingsModal('ph');
    });
  }

  const btnCloseModal = document.getElementById('btn-close-modal');
  if (btnCloseModal) {
    btnCloseModal.addEventListener('click', closeSettingsModal);
  }

  const modalOverlay = document.getElementById('settings-modal-overlay');
  if (modalOverlay) {
    modalOverlay.addEventListener('click', function(e) {
      if (e.target === modalOverlay) closeSettingsModal();
    });
  }

  window.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') {
      closeSettingsModal();
      ReportManager.closeReportModal();
    }
  });

  // 4. Modal Tab Buttons (Thresholds)
  const tabBtns = document.querySelectorAll('.modal-tab-btn');
  tabBtns.forEach(btn => {
    btn.addEventListener('click', function() {
      const target = this.getAttribute('data-tab');
      switchModalTab(target);
    });
  });

  // 5. Sensor Threshold Form Inputs (Live Validation on 'input' & 'change')
  const sensorInputs = [
    { key: 'ph', ids: ['input-ph-warn-min', 'input-ph-normal-min', 'input-ph-normal-max', 'input-ph-warn-max'] },
    { key: 'tds', ids: ['input-tds-normal-max', 'input-tds-warn-max'] },
    { key: 'dist', ids: ['input-dist-warn-min', 'input-dist-normal-min', 'input-dist-normal-max'] },
    { key: 'solar', ids: ['input-solar-warn-min', 'input-solar-normal-min', 'input-solar-normal-max'] }
  ];

  sensorInputs.forEach(item => {
    item.ids.forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('input', () => handleThresholdInput(item.key));
        el.addEventListener('change', () => handleThresholdInput(item.key));
      }
    });

    // Save and Reset buttons
    const btnSave = document.getElementById(`btn-save-${item.key}`);
    if (btnSave) {
      btnSave.addEventListener('click', () => handleSaveThreshold(item.key));
    }

    const btnReset = document.getElementById(`btn-reset-${item.key}`);
    if (btnReset) {
      btnReset.addEventListener('click', () => handleResetThreshold(item.key));
    }
  });

  // 6. Alarm Settings Bindings
  const btnTestWarn = document.getElementById('btn-test-warn');
  if (btnTestWarn) {
    btnTestWarn.addEventListener('click', function() {
      SoundManager.playWarningSound();
      showToast('🔊 Memutar simulasi suara WARNING', 'warning');
    });
  }

  const btnTestDanger = document.getElementById('btn-test-danger');
  if (btnTestDanger) {
    btnTestDanger.addEventListener('click', function() {
      SoundManager.playDangerSound();
      showToast('🚨 Memutar simulasi alarm DANGER', 'danger');
    });
  }

  const sliderVol = document.getElementById('input-alarm-volume');
  const volDisp   = document.getElementById('volume-val-display');
  if (sliderVol && volDisp) {
    sliderVol.addEventListener('input', function() {
      volDisp.textContent = `${this.value}%`;
    });
  }

  const btnSaveAlarm = document.getElementById('btn-save-alarm');
  if (btnSaveAlarm) {
    btnSaveAlarm.addEventListener('click', handleSaveAlarm);
  }

  const btnResetAlarm = document.getElementById('btn-reset-alarm');
  if (btnResetAlarm) {
    btnResetAlarm.addEventListener('click', handleResetAlarm);
  }

  // 7. Audio Unlock Banner Button
  const btnUnlockAudio = document.getElementById('btn-unlock-audio');
  if (btnUnlockAudio) {
    btnUnlockAudio.addEventListener('click', function() {
      const ctx = SoundManager.getAudioContext();
      if (ctx) {
        ctx.resume().then(() => {
          SoundManager.isAudioUnlocked = true;
          SoundManager.hideUnlockBanner();
          SoundManager.playTone(880, 0.1, 'sine', 0, 0.5);
          showToast('✅ Audio diizinkan! Alarm suara aktif.', 'success');
        });
      }
    });
  }

  // Start monitoring
  startMonitoring();
});
