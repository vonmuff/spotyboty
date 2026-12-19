// ===== Web Audio API: Spotify-Style 6-Band Curve Equalizer, Soft Limiter & ReplayGain (LUFS) =====
const EQ_BAND_FREQS = [60, 150, 400, 1000, 2400, 15000];
const EQ_BAND_LABELS = ['60Hz', '150Hz', '400Hz', '1KHz', '2.4KHz', '15KHz'];
const EQ_BAND_TYPES = ['lowshelf', 'peaking', 'peaking', 'peaking', 'peaking', 'highshelf'];
const EQ_TARGET_LUFS = -14.0;

const EQ_PRESETS = {
    flat:       [0, 0, 0, 0, 0, 0],
    bass:       [6.0, 4.0, 1.0, 0.0, 0.5, 1.5],
    vocal:      [-2.0, -0.5, 2.5, 4.0, 3.0, 1.0],
    electronic: [4.5, 2.5, 0.0, -1.0, 2.5, 4.5],
    rock:       [4.0, 2.0, -1.0, 0.5, 3.0, 4.0],
    acoustic:   [2.0, 1.0, 1.5, 2.0, 2.5, 1.5],
    night:      [2.5, 1.5, 1.0, 0.0, -1.5, -3.5],
};

// SVG coordinate space (360 x 148)
const EQ_SVG_W = 360;
const EQ_SVG_H = 148;
const EQ_Y_TOP = 12;
const EQ_Y_MID = 74;
const EQ_Y_BOT = 136;
const EQ_Y_SPAN = 62; // half-height for +-12 dB
const EQ_COL_W = EQ_SVG_W / EQ_BAND_FREQS.length; // 60

let audioFxCtx = null;
let audioFxSource = null;
let audioFxPreGain = null;
let audioFxFilters = [];
let audioFxLimiter = null;
let audioFxFadeGain = null;
let audioFxAnalyser = null;
let audioFxFreqData = null;
let audioFxActiveTrackLufs = null;
const loudnessFetchedIds = new Set();

let coverBeatRafId = null;
let coverBeatAvg = 0.25;
let coverBeatEnergy = 0;

let eqActiveDragIdx = -1;
let eqActivePointerId = null;
let eqDotEls = [];

const optAudioEq = document.getElementById('optAudioEq');
const optLoudnessNorm = document.getElementById('optLoudnessNorm');
const optCoverBeat = document.getElementById('optCoverBeat');
const fpArtBeat = document.getElementById('fpArtBeat');
const eqPanel = document.getElementById('eqPanel');
const eqPresetSelect = document.getElementById('eqPresetSelect');
const eqResetBtn = document.getElementById('eqResetBtn');
const eqLoudnessBadge = document.getElementById('eqLoudnessBadge');
const eqGraphWrap = document.getElementById('eqGraphWrap');
const eqGridLines = document.getElementById('eqGridLines');
const eqAreaPath = document.getElementById('eqAreaPath');
const eqCurvePath = document.getElementById('eqCurvePath');
const eqDotsLayer = document.getElementById('eqDotsLayer');
const eqTooltip = document.getElementById('eqTooltip');

function getNormalizedEqBands() {
    const raw = Array.isArray(userSettings.eqBands) ? userSettings.eqBands : null;
    if (!raw || raw.length !== EQ_BAND_FREQS.length) {
        const preset = EQ_PRESETS[userSettings.eqPreset];
        return preset ? [...preset] : EQ_BAND_FREQS.map(() => 0);
    }
    return EQ_BAND_FREQS.map((_, idx) => {
        const v = Number(raw[idx]);
        if (!Number.isFinite(v)) return 0;
        return Math.max(-12, Math.min(12, Math.round(v * 2) / 2));
    });
}

function formatDbLabel(val) {
    const rounded = Math.round(val * 10) / 10;
    if (Math.abs(rounded) < 0.05) return '0 dB';
    return `${rounded > 0 ? '+' : ''}${rounded} dB`;
}

function eqBandX(idx) {
    return (idx + 0.5) * EQ_COL_W;
}

function eqDbToY(db) {
    return EQ_Y_MID - (db / 12) * EQ_Y_SPAN;
}

function eqClientYToDb(clientY) {
    if (!eqGraphWrap) return 0;
    const rect = eqGraphWrap.getBoundingClientRect();
    if (!rect.height) return 0;
    const normY = (clientY - rect.top) / rect.height; // 0..1
    const svgY = normY * EQ_SVG_H;
    const rawDb = ((EQ_Y_MID - svgY) / EQ_Y_SPAN) * 12;
    const clamped = Math.max(-12, Math.min(12, rawDb));
    return Math.round(clamped * 2) / 2;
}

function buildSmoothSplinePath(points) {
    if (!points.length) return '';
    if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;

    // Monotone cubic Hermite spline (Fritsch-Carlson) — плавная кривая без выбросов за ±12 dB
    const n = points.length;
    const dxs = [];
    const dys = [];
    const ms = [];
    for (let i = 0; i < n - 1; i++) {
        const dx = points[i + 1].x - points[i].x;
        const dy = points[i + 1].y - points[i].y;
        dxs.push(dx);
        dys.push(dy);
        ms.push(dy / dx);
    }

    const c1s = [ms[0]];
    for (let i = 0; i < dxs.length - 1; i++) {
        const m = ms[i];
        const mNext = ms[i + 1];
        if (m * mNext <= 0) {
            c1s.push(0);
        } else {
            const dx = dxs[i];
            const dxNext = dxs[i + 1];
            const common = dx + dxNext;
            c1s.push((3 * common) / ((common + dxNext) / m + (common + dx) / mNext));
        }
    }
    c1s.push(ms[ms.length - 1]);

    let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
    for (let i = 0; i < n - 1; i++) {
        const p0 = points[i];
        const p1 = points[i + 1];
        const dx = dxs[i] / 3;
        const cp1x = p0.x + dx;
        const cp1y = Math.max(EQ_Y_TOP, Math.min(EQ_Y_BOT, p0.y + c1s[i] * dx));
        const cp2x = p1.x - dx;
        const cp2y = Math.max(EQ_Y_TOP, Math.min(EQ_Y_BOT, p1.y - c1s[i + 1] * dx));
        d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
    }
    return d;
}

function initEqGraphElements() {
    if (eqGridLines && !eqGridLines.innerHTML) {
        const lines = [];
        // Горизонтальная нулевая линия (0 dB)
        lines.push(`<line x1="6" y1="${EQ_Y_MID}" x2="${EQ_SVG_W - 6}" y2="${EQ_Y_MID}" class="eq-grid-zero" />`);
        // 6 вертикальных линий по частотам
        for (let i = 0; i < EQ_BAND_FREQS.length; i++) {
            const x = eqBandX(i);
            lines.push(`<line x1="${x}" y1="${EQ_Y_TOP}" x2="${x}" y2="${EQ_Y_BOT}" class="eq-grid-v" />`);
        }
        eqGridLines.innerHTML = lines.join('');
    }

    if (eqDotsLayer && eqDotEls.length === 0) {
        eqDotsLayer.innerHTML = '';
        eqDotEls = EQ_BAND_FREQS.map((_, idx) => {
            const dot = document.createElement('button');
            dot.type = 'button';
            dot.className = 'eq-dot';
            dot.dataset.bandIdx = String(idx);
            dot.setAttribute('aria-label', `${EQ_BAND_LABELS[idx]} equalizer band`);
            dot.style.left = `${(eqBandX(idx) / EQ_SVG_W) * 100}%`;
            dot.style.top = '50%';
            eqDotsLayer.appendChild(dot);
            return dot;
        });
    }
}

function renderEqGraph(bands) {
    initEqGraphElements();
    const pts = bands.map((db, idx) => ({
        x: eqBandX(idx),
        y: eqDbToY(db),
    }));

    const curveD = buildSmoothSplinePath(pts);
    if (eqCurvePath) eqCurvePath.setAttribute('d', curveD);

    if (eqAreaPath && pts.length > 1) {
        const firstX = pts[0].x.toFixed(1);
        const lastX = pts[pts.length - 1].x.toFixed(1);
        const areaD = `${curveD} L ${lastX} ${EQ_Y_BOT} L ${firstX} ${EQ_Y_BOT} Z`;
        eqAreaPath.setAttribute('d', areaD);
    }

    eqDotEls.forEach((dot, idx) => {
        const yPct = (pts[idx].y / EQ_SVG_H) * 100;
        dot.style.top = `${yPct}%`;
        dot.classList.toggle('dragging', idx === eqActiveDragIdx);
    });
}

function updateEqTooltip(idx, db) {
    if (!eqTooltip) return;
    if (idx < 0 || idx >= EQ_BAND_FREQS.length) {
        eqTooltip.classList.remove('visible');
        return;
    }
    const xPct = (eqBandX(idx) / EQ_SVG_W) * 100;
    const yPct = (eqDbToY(db) / EQ_SVG_H) * 100;
    eqTooltip.textContent = formatDbLabel(db);
    eqTooltip.style.left = `${xPct}%`;
    eqTooltip.style.top = `${yPct}%`;
    eqTooltip.classList.add('visible');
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
                filter.Q.value = 1.2;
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

        audioFxFadeGain = audioFxCtx.createGain();
        audioFxFadeGain.gain.value = 1.0;

        audioFxAnalyser = audioFxCtx.createAnalyser();
        audioFxAnalyser.fftSize = 512;
        audioFxAnalyser.smoothingTimeConstant = 0.72;
        audioFxFreqData = new Uint8Array(audioFxAnalyser.frequencyBinCount);

        let node = audioFxSource;
        node.connect(audioFxPreGain);
        node = audioFxPreGain;
        for (const f of audioFxFilters) {
            node.connect(f);
            node = f;
        }
        node.connect(audioFxLimiter);
        audioFxLimiter.connect(audioFxFadeGain);
        audioFxFadeGain.connect(audioFxAnalyser);
        audioFxAnalyser.connect(audioFxCtx.destination);
        return true;
    } catch (e) {
        audioFxCtx = null;
        return false;
    }
}

function setAudioFxFadeGain(mult) {
    if (!audioFxCtx || !audioFxFadeGain) return false;
    const clamped = Math.max(0, Math.min(1, Number(mult) || 0));
    try {
        const now = audioFxCtx.currentTime;
        audioFxFadeGain.gain.cancelScheduledValues(now);
        // 8 мс де-зиппер сглаживание убирает щелчки/хлопки при резкой смене громкости
        audioFxFadeGain.gain.setTargetAtTime(clamped, now, 0.008);
        return true;
    } catch (e) {
        audioFxFadeGain.gain.value = clamped;
        return true;
    }
}

function ensureAudioFxReady() {
    if (!userSettings.eqEnabled && !userSettings.loudnessNorm && !userSettings.coverBeat) {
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

function resetCoverBeatVisual() {
    coverBeatEnergy = 0;
    if (fpArtBeat) fpArtBeat.style.transform = 'scale3d(1, 1, 1)';
    if (typeof fullPlayer !== 'undefined' && fullPlayer) {
        fullPlayer.style.setProperty('--beat-energy', '0');
    }
}

function stopCoverBeatRuntime() {
    if (coverBeatRafId !== null) {
        cancelAnimationFrame(coverBeatRafId);
        coverBeatRafId = null;
    }
    resetCoverBeatVisual();
}

function syncCoverBeatRuntime() {
    const enabled = Boolean(userSettings.coverBeat) && !userSettings.reducedMotion;
    const active = enabled && isFullPlayerOpen && !audio.paused && !document.hidden;
    if (!active) {
        stopCoverBeatRuntime();
        return;
    }

    ensureAudioFxReady();
    if (!audioFxAnalyser || !audioFxFreqData) {
        stopCoverBeatRuntime();
        return;
    }

    if (coverBeatRafId !== null) return;

    const tick = () => {
        const stillActive = Boolean(userSettings.coverBeat) && !userSettings.reducedMotion &&
            isFullPlayerOpen && !audio.paused && !document.hidden && audioFxAnalyser && audioFxFreqData;
        if (!stillActive) {
            stopCoverBeatRuntime();
            return;
        }

        audioFxAnalyser.getByteFrequencyData(audioFxFreqData);
        // Берём низкие и нижне-средние частоты (суб-бас + бочка ≈ 0..360 Гц)
        const bassRaw = (
            audioFxFreqData[0] * 0.65 +
            audioFxFreqData[1] * 1.25 +
            audioFxFreqData[2] * 1.15 +
            audioFxFreqData[3] * 0.85
        ) / (3.9 * 255);

        // Адаптивное скользящее среднее — чтобы тихие и громкие треки пульсировали одинаково красиво
        coverBeatAvg = coverBeatAvg * 0.96 + bassRaw * 0.04;
        const punch = Math.max(0, (bassRaw - coverBeatAvg * 0.86) * 2.5);
        const target = Math.max(0, Math.min(1, punch + bassRaw * 0.22));

        // Быстрая атака на удар бочки и мягкий плавный спад
        const smooth = target > coverBeatEnergy ? 0.36 : 0.13;
        coverBeatEnergy += (target - coverBeatEnergy) * smooth;

        const scale = 1 + coverBeatEnergy * 0.058;
        if (fpArtBeat) {
            fpArtBeat.style.transform = `scale3d(${scale.toFixed(4)}, ${scale.toFixed(4)}, 1)`;
        }
        if (typeof fullPlayer !== 'undefined' && fullPlayer) {
            fullPlayer.style.setProperty('--beat-energy', coverBeatEnergy.toFixed(3));
        }

        coverBeatRafId = requestAnimationFrame(tick);
    };

    coverBeatRafId = requestAnimationFrame(tick);
}

function applyAudioFxParams() {
    if (!audioFxCtx || !audioFxPreGain || audioFxFilters.length !== EQ_BAND_FREQS.length) return;
    const now = audioFxCtx.currentTime;
    const bands = getNormalizedEqBands();
    const eqOn = Boolean(userSettings.eqEnabled);
    const normOn = Boolean(userSettings.loudnessNorm);

    let maxBoost = 0;
    for (let i = 0; i < EQ_BAND_FREQS.length; i++) {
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
            eqLoudnessBadge.textContent = `${audioFxActiveTrackLufs.toFixed(1)} LUFS (${sign}${normDb.toFixed(1)} dB)`;
        } else {
            eqLoudnessBadge.textContent = 'Auto-limiter';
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

    if (userSettings.eqEnabled || userSettings.loudnessNorm || userSettings.coverBeat) {
        ensureAudioFxReady();
    } else if (audioFxCtx) {
        if (audioFxCtx.state === 'suspended') {
            audioFxCtx.resume().catch(() => {});
        }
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
        const fetchLufs = (attempt) => {
            if (currentFileId !== targetId || !userSettings.loudnessNorm) return;
            fetch(`/api/track/loudness?file_id=${encodeURIComponent(targetId)}`, {
                headers: authHeaders(),
                credentials: 'same-origin',
            })
                .then((res) => (res.ok ? res.json() : null))
                .then((data) => {
                    if (data && typeof data.loudness_lufs === 'number' && Number.isFinite(data.loudness_lufs)) {
                        loudnessFetchedIds.add(targetId);
                        const t = allTracks.find((x) => x.file_id === targetId);
                        if (t) t.loudness_lufs = data.loudness_lufs;
                        if (currentFileId === targetId) {
                            audioFxActiveTrackLufs = data.loudness_lufs;
                            ensureAudioFxReady();
                            applyAudioFxParams();
                        }
                    } else if (attempt === 1) {
                        // Если трек только начал стримиться и ещё не успел лечь в audio_cache — повторяем через 2.5с
                        setTimeout(() => fetchLufs(2), 2500);
                    }
                })
                .catch(() => {});
        };
        setTimeout(() => fetchLufs(1), 600);
    }
}

function syncAudioFxUI() {
    const eqOn = Boolean(userSettings.eqEnabled);
    const normOn = Boolean(userSettings.loudnessNorm);
    const bands = getNormalizedEqBands();
    const activePreset = userSettings.eqPreset || 'flat';

    if (optAudioEq) optAudioEq.checked = eqOn;
    if (optLoudnessNorm) optLoudnessNorm.checked = normOn;
    if (optCoverBeat) optCoverBeat.checked = Boolean(userSettings.coverBeat);
    if (eqPanel) eqPanel.classList.toggle('eq-disabled', !eqOn);
    if (eqPresetSelect) {
        eqPresetSelect.value = (activePreset === 'custom' || EQ_PRESETS[activePreset]) ? activePreset : 'flat';
        eqPresetSelect.disabled = !eqOn;
    }
    if (eqResetBtn) {
        eqResetBtn.disabled = !eqOn;
    }

    renderEqGraph(bands);

    if (audioFxCtx) {
        applyAudioFxParams();
    } else if (eqLoudnessBadge && !normOn) {
        eqLoudnessBadge.textContent = '';
    }
}

function setEqBandValue(idx, db, save = false) {
    if (!userSettings.eqEnabled) return;
    const bands = getNormalizedEqBands();
    bands[idx] = Math.max(-12, Math.min(12, Math.round(db * 2) / 2));
    userSettings.eqBands = bands;
    userSettings.eqPreset = 'custom';
    if (eqPresetSelect) eqPresetSelect.value = 'custom';
    renderEqGraph(bands);
    updateEqTooltip(idx, bands[idx]);
    ensureAudioFxReady();
    applyAudioFxParams();
    if (save) saveUserSettings();
}

if (eqGraphWrap) {
    eqGraphWrap.addEventListener('pointerdown', (e) => {
        if (!userSettings.eqEnabled) return;
        if (e.button !== undefined && e.button !== 0) return;
        const rect = eqGraphWrap.getBoundingClientRect();
        if (!rect.width) return;

        let idx = -1;
        const dotEl = e.target && e.target.closest ? e.target.closest('.eq-dot') : null;
        if (dotEl && dotEl.dataset.bandIdx !== undefined) {
            idx = parseInt(dotEl.dataset.bandIdx, 10);
        } else {
            const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            idx = Math.max(0, Math.min(EQ_BAND_FREQS.length - 1, Math.floor(relX * EQ_BAND_FREQS.length)));
        }
        if (idx < 0 || idx >= EQ_BAND_FREQS.length) return;

        eqActiveDragIdx = idx;
        eqActivePointerId = e.pointerId;
        try { eqGraphWrap.setPointerCapture(e.pointerId); } catch (err) {}
        if (e.cancelable) e.preventDefault();

        const db = eqClientYToDb(e.clientY);
        setEqBandValue(idx, db, false);
        haptic('light');
    });

    eqGraphWrap.addEventListener('pointermove', (e) => {
        if (eqActiveDragIdx === -1) return;
        if (eqActivePointerId !== null && e.pointerId !== eqActivePointerId) return;
        if (e.cancelable) e.preventDefault();
        const db = eqClientYToDb(e.clientY);
        setEqBandValue(eqActiveDragIdx, db, false);
    });

    const endEqDrag = (e) => {
        if (eqActiveDragIdx === -1) return;
        if (eqActivePointerId !== null && e.pointerId !== eqActivePointerId) return;
        const finishedIdx = eqActiveDragIdx;
        eqActiveDragIdx = -1;
        eqActivePointerId = null;
        try { eqGraphWrap.releasePointerCapture(e.pointerId); } catch (err) {}
        updateEqTooltip(-1, 0);
        renderEqGraph(getNormalizedEqBands());
        if (finishedIdx >= 0) saveUserSettings();
    };

    eqGraphWrap.addEventListener('pointerup', endEqDrag);
    eqGraphWrap.addEventListener('pointercancel', endEqDrag);

    // Двойной клик по точке — сброс этой полосы в 0 dB
    eqGraphWrap.addEventListener('dblclick', (e) => {
        if (!userSettings.eqEnabled) return;
        const dotEl = e.target && e.target.closest ? e.target.closest('.eq-dot') : null;
        if (!dotEl || dotEl.dataset.bandIdx === undefined) return;
        const idx = parseInt(dotEl.dataset.bandIdx, 10);
        if (idx < 0 || idx >= EQ_BAND_FREQS.length) return;
        setEqBandValue(idx, 0, true);
        updateEqTooltip(-1, 0);
        haptic('light');
    });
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

if (eqPresetSelect) {
    eqPresetSelect.addEventListener('change', () => {
        if (!userSettings.eqEnabled) return;
        const preset = eqPresetSelect.value;
        if (!EQ_PRESETS[preset]) return;
        userSettings.eqPreset = preset;
        userSettings.eqBands = [...EQ_PRESETS[preset]];
        saveUserSettings();
        ensureAudioFxReady();
        syncAudioFxUI();
        haptic('light');
    });
}

if (eqResetBtn) {
    eqResetBtn.addEventListener('click', () => {
        if (!userSettings.eqEnabled) return;
        userSettings.eqPreset = 'flat';
        userSettings.eqBands = [...EQ_PRESETS.flat];
        saveUserSettings();
        syncAudioFxUI();
        if (audioFxCtx) applyAudioFxParams();
        haptic('light');
    });
}

if (optCoverBeat) {
    optCoverBeat.addEventListener('change', () => {
        userSettings.coverBeat = optCoverBeat.checked;
        saveUserSettings();
        applyUserSettings();
        if (userSettings.coverBeat) {
            ensureAudioFxReady();
        }
        syncCoverBeatRuntime();
        haptic('light');
    });
}

if (audio) {
    audio.addEventListener('play', () => {
        if (userSettings.eqEnabled || userSettings.loudnessNorm || userSettings.coverBeat) {
            ensureAudioFxReady();
            if (userSettings.loudnessNorm && audioFxActiveTrackLufs === null && currentFileId) {
                const curTrack = allTracks.find((t) => t.file_id === currentFileId);
                if (curTrack) applyAudioFxForTrack(curTrack);
            }
        } else if (audioFxCtx && audioFxCtx.state === 'suspended') {
            audioFxCtx.resume().catch(() => {});
        }
        syncCoverBeatRuntime();
    });
}

syncAudioFxUI();
