// ===== Web Audio API: 5-Band Equalizer, Soft Limiter & ReplayGain (LUFS) =====
const EQ_BAND_FREQS = [60, 230, 910, 3600, 12000];
const EQ_BAND_TYPES = ['lowshelf', 'peaking', 'peaking', 'peaking', 'highshelf'];
const EQ_TARGET_LUFS = -14.0;

const EQ_PRESETS = {
    flat:       [0, 0, 0, 0, 0],
    bass:       [5.5, 3.0, 0.0, 0.5, 1.5],
    vocal:      [-1.5, 0.5, 3.5, 3.0, 1.0],
    electronic: [4.5, 1.5, -1.0, 2.5, 4.0],
    rock:       [3.5, 1.5, -1.0, 2.5, 3.5],
    night:      [2.5, 1.5, 1.0, -1.5, -3.0],
};

let audioFxCtx = null;
let audioFxSource = null;
let audioFxPreGain = null;
let audioFxFilters = [];
let audioFxLimiter = null;
let audioFxActiveTrackLufs = null;
const loudnessFetchedIds = new Set();

const optAudioEq = document.getElementById('optAudioEq');
const optLoudnessNorm = document.getElementById('optLoudnessNorm');
const eqPanel = document.getElementById('eqPanel');
const eqPresetsRow = document.getElementById('eqPresetsRow');
const eqLoudnessBadge = document.getElementById('eqLoudnessBadge');
const eqSliders = [
    document.getElementById('eqBand0'),
    document.getElementById('eqBand1'),
    document.getElementById('eqBand2'),
    document.getElementById('eqBand3'),
    document.getElementById('eqBand4'),
];
const eqValueLabels = [
    document.getElementById('eqVal0'),
    document.getElementById('eqVal1'),
    document.getElementById('eqVal2'),
    document.getElementById('eqVal3'),
    document.getElementById('eqVal4'),
];

function getNormalizedEqBands() {
    const raw = Array.isArray(userSettings.eqBands) ? userSettings.eqBands : [0, 0, 0, 0, 0];
    return EQ_BAND_FREQS.map((_, idx) => {
        const v = Number(raw[idx]);
        if (!Number.isFinite(v)) return 0;
        return Math.max(-12, Math.min(12, Math.round(v * 2) / 2));
    });
}

function formatDbLabel(val) {
    const rounded = Math.round(val * 10) / 10;
    if (Math.abs(rounded) < 0.05) return '0';
    return `${rounded > 0 ? '+' : ''}${rounded}`;
}

function initAudioFxGraph() {
    if (audioFxCtx) return true;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx || !audio) return false;
    try {
        audioFxCtx = new AudioCtx();
        audioFxSource = audioFxCtx.createMediaElementSource(audio);
        audioFxPreGain = audioFxCtx.createGain();
        audioFxPreGain.gain.value = 1.0;

        audioFxFilters = EQ_BAND_FREQS.map((freq, idx) => {
            const filter = audioFxCtx.createBiquadFilter();
            filter.type = EQ_BAND_TYPES[idx];
            filter.frequency.value = freq;
            if (filter.type === 'peaking') {
                filter.Q.value = 1.1;
            }
            filter.gain.value = 0;
            return filter;
        });

        audioFxLimiter = audioFxCtx.createDynamicsCompressor();
        audioFxLimiter.threshold.value = -2.0;
        audioFxLimiter.knee.value = 6.0;
        audioFxLimiter.ratio.value = 8.0;
        audioFxLimiter.attack.value = 0.003;
        audioFxLimiter.release.value = 0.12;

        let node = audioFxSource;
        node.connect(audioFxPreGain);
        node = audioFxPreGain;
        for (const f of audioFxFilters) {
            node.connect(f);
            node = f;
        }
        node.connect(audioFxLimiter);
        audioFxLimiter.connect(audioFxCtx.destination);
        return true;
    } catch (e) {
        audioFxCtx = null;
        return false;
    }
}

function ensureAudioFxReady() {
    if (!userSettings.eqEnabled && !userSettings.loudnessNorm) {
        if (audioFxCtx && audioFxCtx.state === 'suspended') {
            audioFxCtx.resume().catch(() => {});
        }
        return;
    }
    if (!audioFxCtx) {
        if (!initAudioFxGraph()) return;
    }
    if (audioFxCtx && audioFxCtx.state === 'suspended') {
        audioFxCtx.resume().catch(() => {});
    }
    applyAudioFxParams();
}

function applyAudioFxParams() {
    if (!audioFxCtx || !audioFxPreGain || audioFxFilters.length !== 5) return;
    const now = audioFxCtx.currentTime;
    const bands = getNormalizedEqBands();
    const eqOn = Boolean(userSettings.eqEnabled);
    const normOn = Boolean(userSettings.loudnessNorm);

    let maxBoost = 0;
    for (let i = 0; i < 5; i++) {
        const targetDb = eqOn ? bands[i] : 0;
        if (targetDb > maxBoost) maxBoost = targetDb;
        try {
            audioFxFilters[i].gain.setTargetAtTime(targetDb, now, 0.02);
        } catch (e) {
            audioFxFilters[i].gain.value = targetDb;
        }
    }

    let normDb = 0;
    if (normOn && typeof audioFxActiveTrackLufs === 'number' && Number.isFinite(audioFxActiveTrackLufs)) {
        normDb = Math.max(-12, Math.min(6, EQ_TARGET_LUFS - audioFxActiveTrackLufs));
    }

    // Мягкий headroom-запас при подъёме полос EQ + защита лимитером от клиппинга
    const headroomDb = eqOn && maxBoost > 0 ? -maxBoost * 0.45 : 0;
    const totalDb = normDb + headroomDb;
    const linearGain = Math.pow(10, totalDb / 20);

    try {
        audioFxPreGain.gain.setTargetAtTime(linearGain, now, 0.025);
    } catch (e) {
        audioFxPreGain.gain.value = linearGain;
    }

    if (eqLoudnessBadge) {
        if (!normOn) {
            eqLoudnessBadge.textContent = '';
        } else if (typeof audioFxActiveTrackLufs === 'number' && Number.isFinite(audioFxActiveTrackLufs)) {
            const sign = normDb >= 0 ? '+' : '';
            eqLoudnessBadge.textContent = `${audioFxActiveTrackLufs.toFixed(1)} LUFS (${sign}${normDb.toFixed(1)} дБ)`;
        } else {
            eqLoudnessBadge.textContent = 'Автолимитер';
        }
    }
}

function applyAudioFxForTrack(track) {
    if (!track) {
        audioFxActiveTrackLufs = null;
        applyAudioFxParams();
        return;
    }
    audioFxActiveTrackLufs = (typeof track.loudness_lufs === 'number' && Number.isFinite(track.loudness_lufs))
        ? track.loudness_lufs
        : null;

    if (userSettings.eqEnabled || userSettings.loudnessNorm) {
        ensureAudioFxReady();
    } else if (audioFxCtx) {
        applyAudioFxParams();
    }

    if (
        userSettings.loudnessNorm &&
        audioFxActiveTrackLufs === null &&
        track.file_id &&
        !loudnessFetchedIds.has(track.file_id) &&
        !(typeof isOfflineMode !== 'undefined' && isOfflineMode)
    ) {
        const targetId = track.file_id;
        loudnessFetchedIds.add(targetId);
        // Небольшая пауза, чтобы media_go успел сохранить файл на диск при первом проигрывании
        setTimeout(() => {
            fetch(`/api/track/loudness?file_id=${encodeURIComponent(targetId)}`, {
                headers: authHeaders(),
            })
                .then((res) => (res.ok ? res.json() : null))
                .then((data) => {
                    if (!data || typeof data.loudness_lufs !== 'number') return;
                    const t = allTracks.find((x) => x.file_id === targetId);
                    if (t) t.loudness_lufs = data.loudness_lufs;
                    if (currentFileId === targetId) {
                        audioFxActiveTrackLufs = data.loudness_lufs;
                        applyAudioFxParams();
                    }
                })
                .catch(() => {});
        }, 900);
    }
}

function syncAudioFxUI() {
    const eqOn = Boolean(userSettings.eqEnabled);
    const normOn = Boolean(userSettings.loudnessNorm);
    const bands = getNormalizedEqBands();
    const activePreset = userSettings.eqPreset || 'flat';

    if (optAudioEq) optAudioEq.checked = eqOn;
    if (optLoudnessNorm) optLoudnessNorm.checked = normOn;
    if (eqPanel) eqPanel.classList.toggle('eq-disabled', !eqOn);

    if (eqPresetsRow) {
        eqPresetsRow.querySelectorAll('.eq-preset-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.eqPreset === activePreset);
        });
    }

    for (let i = 0; i < 5; i++) {
        if (eqSliders[i]) eqSliders[i].value = String(bands[i]);
        if (eqValueLabels[i]) eqValueLabels[i].textContent = formatDbLabel(bands[i]);
    }

    if (audioFxCtx) {
        applyAudioFxParams();
    } else if (eqLoudnessBadge && !normOn) {
        eqLoudnessBadge.textContent = '';
    }
}

if (optAudioEq) {
    optAudioEq.addEventListener('change', () => {
        userSettings.eqEnabled = optAudioEq.checked;
        saveUserSettings();
        if (userSettings.eqEnabled) {
            ensureAudioFxReady();
        } else if (audioFxCtx) {
            applyAudioFxParams();
        }
        syncAudioFxUI();
        haptic('light');
    });
}

if (optLoudnessNorm) {
    optLoudnessNorm.addEventListener('change', () => {
        userSettings.loudnessNorm = optLoudnessNorm.checked;
        saveUserSettings();
        if (userSettings.loudnessNorm) {
            ensureAudioFxReady();
            const curTrack = allTracks.find((t) => t.file_id === currentFileId);
            if (curTrack) applyAudioFxForTrack(curTrack);
        } else if (audioFxCtx) {
            applyAudioFxParams();
        }
        syncAudioFxUI();
        haptic('light');
    });
}

if (eqPresetsRow) {
    eqPresetsRow.addEventListener('click', (e) => {
        const btn = e.target.closest('.eq-preset-btn');
        if (!btn) return;
        const preset = btn.dataset.eqPreset;
        if (!preset || !EQ_PRESETS[preset]) return;
        userSettings.eqPreset = preset;
        userSettings.eqBands = [...EQ_PRESETS[preset]];
        if (!userSettings.eqEnabled) {
            userSettings.eqEnabled = true;
        }
        saveUserSettings();
        ensureAudioFxReady();
        syncAudioFxUI();
        haptic('light');
    });
}

eqSliders.forEach((slider, idx) => {
    if (!slider) return;
    slider.addEventListener('input', () => {
        const val = Math.max(-12, Math.min(12, parseFloat(slider.value) || 0));
        const bands = getNormalizedEqBands();
        bands[idx] = val;
        userSettings.eqBands = bands;
        userSettings.eqPreset = 'custom';
        if (!userSettings.eqEnabled) {
            userSettings.eqEnabled = true;
        }
        if (eqValueLabels[idx]) eqValueLabels[idx].textContent = formatDbLabel(val);
        if (eqPanel) eqPanel.classList.remove('eq-disabled');
        if (optAudioEq) optAudioEq.checked = true;
        if (eqPresetsRow) {
            eqPresetsRow.querySelectorAll('.eq-preset-btn').forEach((b) => b.classList.remove('active'));
        }
        ensureAudioFxReady();
        applyAudioFxParams();
    });
    slider.addEventListener('change', () => {
        saveUserSettings();
        haptic('light');
    });
});

if (audio) {
    audio.addEventListener('play', () => {
        if (userSettings.eqEnabled || userSettings.loudnessNorm) {
            ensureAudioFxReady();
        } else if (audioFxCtx && audioFxCtx.state === 'suspended') {
            audioFxCtx.resume().catch(() => {});
        }
    });
}

syncAudioFxUI();
