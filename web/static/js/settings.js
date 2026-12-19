// ===== Audio Fade & Sleep Timer =====
let audioFadeRafId = null;
let audioPauseDrainTimer = null;
let isAudioFadingOut = false;
let currentFadeLevel = 1; // 0..1 perceptual fade multiplier
let sleepMode = 'off'; // 'off' | '15' | '30' | '60' | 'track'
let sleepEndAt = 0;
let sleepIntervalId = null;
let sleepFadeStarted = false;

function applyEffectiveAudioLevel(fadeMult, targetVol) {
    const mult = Math.max(0, Math.min(1, Number(fadeMult) || 0));
    const vol = Math.max(0, Math.min(1, Number(targetVol) || 0));
    currentFadeLevel = mult;
    if (typeof setAudioFxFadeGain === 'function' && setAudioFxFadeGain(mult)) {
        try { audio.volume = vol; } catch (e) {}
    } else {
        try { audio.volume = vol * mult; } catch (e) {}
    }
}

function cancelAudioFade() {
    if (audioFadeRafId !== null) {
        cancelAnimationFrame(audioFadeRafId);
        audioFadeRafId = null;
    }
    if (audioPauseDrainTimer !== null) {
        clearTimeout(audioPauseDrainTimer);
        audioPauseDrainTimer = null;
    }
    isAudioFadingOut = false;
}

function fadeAudioVolume(fromVol, toVol, durationMs, onDone) {
    cancelAudioFade();
    const targetVol = Math.max(0.0001, getTargetVolume());
    const fromMult = Math.max(0, Math.min(1, fromVol / targetVol));
    const toMult = Math.max(0, Math.min(1, toVol / targetVol));

    if (!durationMs || durationMs <= 0) {
        applyEffectiveAudioLevel(toMult, getTargetVolume());
        if (onDone) onDone();
        return;
    }

    const start = performance.now();
    const fadingIn = toMult >= fromMult;
    applyEffectiveAudioLevel(fromMult, getTargetVolume());

    function step(now) {
        const p = Math.min(1, (now - start) / durationMs);
        // Логарифмически-близкая кривая: слух воспринимает громкость в дБ, а не линейно
        const eased = fadingIn ? Math.pow(p, 2.2) : (1 - Math.pow(1 - p, 2.2));
        const curMult = fromMult + (toMult - fromMult) * eased;
        applyEffectiveAudioLevel(curMult, getTargetVolume());
        if (p < 1) {
            audioFadeRafId = requestAnimationFrame(step);
        } else {
            audioFadeRafId = null;
            applyEffectiveAudioLevel(toMult, getTargetVolume());
            if (onDone) onDone();
        }
    }
    audioFadeRafId = requestAnimationFrame(step);
}

let isMuted = false;
let preMuteVolume = 1;

function getTargetVolume() {
    if (isMuted) return 0;
    const v = Number(userSettings.volume);
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
}

function applyVolumeUI(vol) {
    const clamped = Math.max(0, Math.min(1, vol));
    if (volumeSlider) {
        volumeSlider.value = String(clamped);
        volumeSlider.style.setProperty('--vol-pct', `${Math.round(clamped * 100)}%`);
    }
    const muted = clamped <= 0.001;
    if (volHighIcon) volHighIcon.style.display = muted ? 'none' : 'block';
    if (volMuteIcon) volMuteIcon.style.display = muted ? 'block' : 'none';
}

function setUserVolume(vol, save = true) {
    const clamped = Math.max(0, Math.min(1, Number(vol) || 0));
    isMuted = clamped <= 0.001;
    if (!isMuted) {
        userSettings.volume = clamped;
        preMuteVolume = clamped;
    } else {
        userSettings.volume = 0;
    }
    cancelAudioFade();
    applyEffectiveAudioLevel(1, clamped);
    applyVolumeUI(clamped);
    if (save) saveUserSettings();
}

if (volumeSlider) {
    volumeSlider.addEventListener('input', () => {
        setUserVolume(parseFloat(volumeSlider.value), false);
    });
    volumeSlider.addEventListener('change', () => {
        setUserVolume(parseFloat(volumeSlider.value), true);
    });
}

if (volumeMuteBtn) {
    volumeMuteBtn.addEventListener('click', () => {
        haptic('light');
        if (isMuted || getTargetVolume() <= 0.001) {
            const restore = preMuteVolume > 0.05 ? preMuteVolume : 0.8;
            setUserVolume(restore, true);
        } else {
            preMuteVolume = getTargetVolume();
            setUserVolume(0, true);
        }
    });
}

function playWithFade() {
    // Если <audio> уже в состоянии ошибки (например, протух токен или оборвалась сеть) —
    // перезапускаем трек целиком с авто-обновлением stream_url вместо мёртвого audio.play()
    if (
        typeof currentFileId === 'string' &&
        currentFileId &&
        typeof playTrackById === 'function' &&
        (audio.error || audio.networkState === HTMLMediaElement.NETWORK_NO_SOURCE || !audio.src)
    ) {
        playTrackById(currentFileId, false);
        return;
    }
    const wasFadingOut = isAudioFadingOut;
    const resumeFrom = wasFadingOut ? currentFadeLevel : 0;
    cancelAudioFade();
    if (typeof ensureAudioFxReady === 'function') ensureAudioFxReady();
    audio.playbackRate = Number(userSettings.playbackRate) || 1;
    const targetVol = getTargetVolume();
    if (!userSettings.audioFade || targetVol <= 0.02) {
        applyEffectiveAudioLevel(1, targetVol);
        const p = audio.play();
        if (p && typeof p.catch === 'function') {
            p.catch((err) => {
                if (err && err.name === 'AbortError') return;
                if (typeof currentFileId === 'string' && currentFileId && typeof playTrackById === 'function' && (!err || err.name !== 'NotAllowedError')) {
                    playTrackById(currentFileId, false);
                } else if (typeof updatePlayButtons === 'function') {
                    updatePlayButtons(false);
                }
            });
        }
        return;
    }
    const startVol = targetVol * resumeFrom;
    applyEffectiveAudioLevel(resumeFrom, targetVol);
    if (typeof updatePlayButtons === 'function') updatePlayButtons(true);
    if (wasFadingOut && !audio.paused) {
        fadeAudioVolume(startVol, targetVol, 420);
        return;
    }
    const p = audio.play();
    if (p && typeof p.then === 'function') {
        p.then(() => fadeAudioVolume(startVol, targetVol, 480)).catch((err) => {
            if (err && err.name === 'AbortError') return;
            applyEffectiveAudioLevel(1, targetVol);
            if (typeof currentFileId === 'string' && currentFileId && typeof playTrackById === 'function' && (!err || err.name !== 'NotAllowedError')) {
                playTrackById(currentFileId, false);
            } else if (typeof updatePlayButtons === 'function') {
                updatePlayButtons(false);
            }
        });
    } else {
        fadeAudioVolume(startVol, targetVol, 480);
    }
}

function pauseWithFade() {
    cancelAudioFade();
    const targetVol = getTargetVolume();
    if (!userSettings.audioFade || audio.paused) {
        audio.pause();
        return;
    }
    isAudioFadingOut = true;
    if (typeof updatePlayButtons === 'function') updatePlayButtons(false);
    const startVol = targetVol * currentFadeLevel;
    fadeAudioVolume(startVol, 0, 380, () => {
        // Даём аудио-буферу ~40 мс догореть в полной тишине перед audio.pause() и НЕ возвращаем gain обратно в 1
        audioPauseDrainTimer = setTimeout(() => {
            audioPauseDrainTimer = null;
            isAudioFadingOut = false;
            audio.pause();
        }, 40);
    });
}

if (audio) {
    audio.addEventListener('play', () => {
        // Страховка: если трек запустили напрямую (например из Jam-комнаты) после паузы в нуле
        if (!isAudioFadingOut && audioFadeRafId === null && currentFadeLevel < 0.05 && !userSettings.audioFade) {
            applyEffectiveAudioLevel(1, getTargetVolume());
        }
    });
}

function updateSleepBadge() {
    if (sleepMode === 'off') {
        sleepTimerBadge.textContent = '';
    } else if (sleepMode === 'track') {
        sleepTimerBadge.textContent = 'After track';
    } else {
        const remSec = Math.max(0, Math.ceil((sleepEndAt - Date.now()) / 1000));
        sleepTimerBadge.textContent = `${formatTime(remSec)} left`;
    }
}

function clearSleepTimer() {
    sleepMode = 'off';
    sleepEndAt = 0;
    sleepFadeStarted = false;
    if (sleepIntervalId !== null) {
        clearInterval(sleepIntervalId);
        sleepIntervalId = null;
    }
    updateSleepBadge();
    syncSettingsUI();
}

function setSleepTimer(mode) {
    if (sleepIntervalId !== null) {
        clearInterval(sleepIntervalId);
        sleepIntervalId = null;
    }
    sleepMode = mode;
    sleepFadeStarted = false;

    if (mode === 'off' || mode === 'track') {
        sleepEndAt = 0;
        updateSleepBadge();
        syncSettingsUI();
        return;
    }

    const minutes = parseInt(mode, 10);
    if (!minutes || isNaN(minutes)) {
        clearSleepTimer();
        return;
    }

    sleepEndAt = Date.now() + minutes * 60 * 1000;
    updateSleepBadge();
    syncSettingsUI();

    sleepIntervalId = setInterval(() => {
        const remMs = sleepEndAt - Date.now();
        updateSleepBadge();
        if (remMs <= 5000 && !sleepFadeStarted && !audio.paused) {
            sleepFadeStarted = true;
            const curVol = typeof audio.volume === 'number' ? audio.volume : 1;
            fadeAudioVolume(curVol, 0, Math.max(400, remMs), () => {
                audio.pause();
                try { audio.volume = 1; } catch (e) {}
                clearSleepTimer();
            });
        } else if (remMs <= 0) {
            audio.pause();
            try { audio.volume = 1; } catch (e) {}
            clearSleepTimer();
        }
    }, 500);
}

function applyPlaybackRate() {
    try {
        audio.playbackRate = Number(userSettings.playbackRate) || 1;
    } catch (e) {}
}

function syncSettingsUI() {
    accentPalette.querySelectorAll('.accent-swatch').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.accent === userSettings.accent);
    });
    const accentToneSegEl = document.getElementById('accentToneSegment');
    if (accentToneSegEl) {
        accentToneSegEl.querySelectorAll('.seg-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.accentTone === (userSettings.accentTone || 'cool'));
        });
    }
    const accentFgSegEl = document.getElementById('accentFgSegment');
    if (accentFgSegEl) {
        accentFgSegEl.querySelectorAll('.seg-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.accentFg === (userSettings.accentFgMode || 'auto'));
        });
    }
    const fontSegEl = document.getElementById('fontSegment');
    if (fontSegEl) {
        fontSegEl.querySelectorAll('.seg-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.font === (FONT_PRESETS[userSettings.fontFamily] ? userSettings.fontFamily : 'manrope'));
        });
    }
    fpThemeSegment.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.fpTheme === userSettings.fpTheme);
    });
    sortSegment.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.sort === userSettings.sortOrder);
    });
    densitySegment.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.density === userSettings.density);
    });
    const listStyleSegEl = document.getElementById('listStyleSegment');
    if (listStyleSegEl) {
        listStyleSegEl.querySelectorAll('.seg-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.listStyle === (userSettings.listStyle || 'flat'));
        });
    }
    swipeModeSegment.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.swipeMode === (userSettings.swipeMode || 'playlists'));
    });
    coverStyleSegment.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.coverStyle === userSettings.coverStyle);
    });
    ambientStyleSegment.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.ambientStyle === (userSettings.ambientStyle || 'mesh'));
    });
    ambientMotionSegment.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.ambientMotion === (userSettings.ambientMotion || 'medium'));
    });
    sleepSegment.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.sleep === sleepMode);
    });
    speedSegment.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', Number(btn.dataset.speed) === Number(userSettings.playbackRate));
    });
    optAudioFade.checked = Boolean(userSettings.audioFade);
    optAutoNext.checked = Boolean(userSettings.autoNext);
    optEqualizer.checked = Boolean(userSettings.equalizer);
    optAmbientBg.checked = Boolean(userSettings.ambientBg);
    optCoverHalo.checked = Boolean(userSettings.coverHalo);
    optHideSendBtn.checked = Boolean(userSettings.hideSendBtn);
    optHideDeleteBtn.checked = Boolean(userSettings.hideDeleteBtn);
    optDragReorder.checked = Boolean(userSettings.dragReorder);
    optAutoOpenPlayer.checked = Boolean(userSettings.autoOpenPlayer);
    optRememberLast.checked = Boolean(userSettings.rememberLastTrack);
    optAutoScroll.checked = Boolean(userSettings.autoScroll);
    optMarquee.checked = Boolean(userSettings.marquee);
    optReducedMotion.checked = Boolean(userSettings.reducedMotion);
    optHaptic.checked = Boolean(userSettings.haptic);
    if (optMobileFullscreen) optMobileFullscreen.checked = Boolean(userSettings.mobileFullscreen);
    const optWaveformSeekEl = document.getElementById('optWaveformSeek');
    if (optWaveformSeekEl) optWaveformSeekEl.checked = Boolean(userSettings.waveformSeek);
    const wfStyleSec = document.getElementById('waveformStyleSection');
    if (wfStyleSec) wfStyleSec.classList.toggle('hidden', !userSettings.waveformSeek);
    const wfStyleSeg = document.getElementById('waveformStyleSegment');
    if (wfStyleSeg) {
        const curWfStyle = userSettings.waveformStyle || 'ribbon';
        wfStyleSeg.querySelectorAll('.seg-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.wfStyle === curWfStyle);
        });
    }
    if (typeof syncAudioFxUI === 'function') syncAudioFxUI();
}

function openSettings() {
    if (isSettingsOpen) return;
    isSettingsOpen = true;
    syncSettingsUI();
    settingsSheet.style.transform = '';
    settingsSheet.classList.remove('dragging');
    document.body.classList.add('settings-open');
    settingsBackdrop.classList.add('open');
    settingsBackdrop.setAttribute('aria-hidden', 'false');
    haptic('light');
    syncTelegramBackButton();
}

function closeSettings() {
    if (!isSettingsOpen) return;
    isSettingsOpen = false;
    settingsSheet.style.transform = '';
    settingsSheet.classList.remove('dragging');
    document.body.classList.remove('settings-open');
    settingsBackdrop.classList.remove('open');
    settingsBackdrop.setAttribute('aria-hidden', 'true');
    syncTelegramBackButton();
}

settingsBtn.addEventListener('click', openSettings);
settingsCloseBtn.addEventListener('click', closeSettings);
settingsBackdrop.addEventListener('click', (e) => {
    if (e.target === settingsBackdrop) closeSettings();
});

const settingsTabsEl = document.getElementById('settingsTabs');
const settingsBodyEl = document.getElementById('settingsBody');
const getSettingsScrollEl = () => settingsBodyEl || settingsSheet;
const SETTINGS_TAB_ORDER = ['player', 'audio', 'appearance', 'system'];
let activeSettingsTab = 'player';
let settingsTabSwitchTimer = null;

function applyActiveSettingsTabDOM(targetTab) {
    activeSettingsTab = targetTab;
    if (settingsTabsEl) {
        settingsTabsEl.querySelectorAll('.seg-btn').forEach((b) => {
            b.classList.toggle('active', b.dataset.settingsTab === targetTab);
        });
    }
    settingsSheet.querySelectorAll('.settings-tab-panel').forEach((panel) => {
        panel.classList.toggle('active', panel.dataset.settingsPanel === targetTab);
    });
    getSettingsScrollEl().scrollTop = 0;
}

// 2-фазная анимация переключения вкладок 1-в-1 как у плейлистов (slide-out -> swap -> slide-in)
function animateSettingsTabSwitch(targetTab, direction, dragOffsetPx = 0) {
    // direction: -1 (свайп влево -> следующая вкладка), +1 (свайп вправо -> предыдущая вкладка)
    if (!SETTINGS_TAB_ORDER.includes(targetTab) || targetTab === activeSettingsTab) return;
    if (settingsTabSwitchTimer) {
        clearTimeout(settingsTabSwitchTimer);
        settingsTabSwitchTimer = null;
    }

    if (!settingsBodyEl || userSettings.reducedMotion) {
        applyActiveSettingsTabDOM(targetTab);
        haptic('light');
        return;
    }

    const currentOffset = Math.min(130, Math.abs(dragOffsetPx) * 0.65);
    const exitX = direction * Math.max(72, currentOffset + 42);

    settingsBodyEl.classList.remove('swiping');
    settingsBodyEl.classList.add('swipe-out');
    settingsBodyEl.style.transform = `translate3d(${exitX}px, 0, 0)`;
    settingsBodyEl.style.opacity = '0';
    haptic('light');

    settingsTabSwitchTimer = setTimeout(() => {
        settingsTabSwitchTimer = null;
        applyActiveSettingsTabDOM(targetTab);

        settingsBodyEl.classList.remove('swipe-out');
        settingsBodyEl.classList.add('swiping');
        settingsBodyEl.style.transform = `translate3d(${-direction * 26}px, 0, 0)`;
        settingsBodyEl.style.opacity = '0';

        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                settingsBodyEl.classList.remove('swiping');
                settingsBodyEl.style.transform = '';
                settingsBodyEl.style.opacity = '';
            });
        });
    }, 155);
}

function switchSettingsTab(targetTab, swipeDir = 0, dragOffsetPx = 0) {
    if (!SETTINGS_TAB_ORDER.includes(targetTab) || targetTab === activeSettingsTab) return;
    const prevIdx = SETTINGS_TAB_ORDER.indexOf(activeSettingsTab);
    const nextIdx = SETTINGS_TAB_ORDER.indexOf(targetTab);
    const dir = swipeDir !== 0 ? swipeDir : (nextIdx > prevIdx ? -1 : 1);
    animateSettingsTabSwitch(targetTab, dir, dragOffsetPx);
}

function stepSettingsTab(delta, dragOffsetPx = 0) {
    const idx = SETTINGS_TAB_ORDER.indexOf(activeSettingsTab);
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= SETTINGS_TAB_ORDER.length) return false;
    // delta +1 (следующая вкладка) = свайп влево (direction -1)
    animateSettingsTabSwitch(SETTINGS_TAB_ORDER[nextIdx], delta > 0 ? -1 : 1, dragOffsetPx);
    return true;
}

if (settingsTabsEl) {
    settingsTabsEl.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn || !btn.dataset.settingsTab) return;
        switchSettingsTab(btn.dataset.settingsTab);
    });
}

// Horizontal touch swipe on mobile to switch settings tabs (identical feel to playlist swipe)
let stTabTouchX = 0;
let stTabTouchY = 0;
let stTabTouchAt = 0;
let stTabTouchDx = 0;
let stTabTouchMode = null; // null | 'h' | 'v'
let stTabTouchRaf = null;

function renderSettingsTabDrag() {
    stTabTouchRaf = null;
    if (stTabTouchMode !== 'h' || !settingsBodyEl) return;
    const idx = SETTINGS_TAB_ORDER.indexOf(activeSettingsTab);
    const atBoundary = (idx === 0 && stTabTouchDx > 0) || (idx === SETTINGS_TAB_ORDER.length - 1 && stTabTouchDx < 0);
    const offset = atBoundary
        ? stTabTouchDx * 0.22
        : Math.max(-130, Math.min(130, stTabTouchDx * 0.65));
    const op = atBoundary ? 1 : Math.max(0.55, 1 - Math.abs(offset) / 260);
    settingsBodyEl.style.transform = `translate3d(${offset.toFixed(1)}px, 0, 0)`;
    settingsBodyEl.style.opacity = `${op.toFixed(3)}`;
}

if (settingsBodyEl) {
    settingsBodyEl.addEventListener('touchstart', (e) => {
        if (!isSettingsOpen || e.touches.length !== 1) return;
        if (e.target && e.target.closest && e.target.closest('input[type="range"], .eq-graph-wrap, select')) return;
        stTabTouchX = e.touches[0].clientX;
        stTabTouchY = e.touches[0].clientY;
        stTabTouchAt = Date.now();
        stTabTouchDx = 0;
        stTabTouchMode = null;
    }, { passive: true });

    settingsBodyEl.addEventListener('touchmove', (e) => {
        if (!isSettingsOpen || e.touches.length !== 1) return;
        if (stTabTouchMode === 'v') return;
        const dx = e.touches[0].clientX - stTabTouchX;
        const dy = e.touches[0].clientY - stTabTouchY;
        if (!stTabTouchMode) {
            if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
            if (Math.abs(dx) > Math.abs(dy) * 1.35) {
                stTabTouchMode = 'h';
                stSwipeActive = false;
                settingsBodyEl.classList.remove('swipe-out');
                settingsBodyEl.classList.add('swiping');
            } else {
                stTabTouchMode = 'v';
                return;
            }
        }
        if (e.cancelable) e.preventDefault();
        stTabTouchDx = dx;
        if (stTabTouchRaf === null) {
            stTabTouchRaf = requestAnimationFrame(renderSettingsTabDrag);
        }
    }, { passive: false });

    const endSettingsTabTouch = () => {
        if (stTabTouchRaf !== null) {
            cancelAnimationFrame(stTabTouchRaf);
            stTabTouchRaf = null;
        }
        if (stTabTouchMode !== 'h') {
            stTabTouchMode = null;
            return;
        }
        const dx = stTabTouchDx;
        const elapsed = Math.max(1, Date.now() - stTabTouchAt);
        const vx = Math.abs(dx) / elapsed;
        const idx = SETTINGS_TAB_ORDER.indexOf(activeSettingsTab);
        const triggered = Math.abs(dx) > 55 || vx > 0.42;
        stTabTouchMode = null;
        stTabTouchDx = 0;

        if (triggered && dx < 0 && idx < SETTINGS_TAB_ORDER.length - 1) {
            animateSettingsTabSwitch(SETTINGS_TAB_ORDER[idx + 1], -1, dx);
        } else if (triggered && dx > 0 && idx > 0) {
            animateSettingsTabSwitch(SETTINGS_TAB_ORDER[idx - 1], 1, dx);
        } else {
            settingsBodyEl.classList.remove('swiping', 'swipe-out');
            settingsBodyEl.style.transform = '';
            settingsBodyEl.style.opacity = '';
        }
    };

    settingsBodyEl.addEventListener('touchend', endSettingsTabTouch);
    settingsBodyEl.addEventListener('touchcancel', endSettingsTabTouch);
}

// Two-finger horizontal touchpad swipe on PC to switch settings tabs
let settingsWheelX = 0;
let settingsWheelXResetTimer = null;
let settingsWheelXLockedUntil = 0;

settingsSheet.addEventListener('wheel', (e) => {
    if (!isSettingsOpen || e.ctrlKey) return;
    if (e.target && e.target.closest && e.target.closest('.eq-graph-wrap')) return;
    const absX = Math.abs(e.deltaX);
    const absY = Math.abs(e.deltaY);
    if (absX < 6 || absX <= absY * 1.35) return;

    if (e.cancelable) e.preventDefault();

    if (settingsWheelXResetTimer) clearTimeout(settingsWheelXResetTimer);
    settingsWheelXResetTimer = setTimeout(() => {
        settingsWheelX = 0;
        settingsWheelXResetTimer = null;
    }, 220);

    const now = Date.now();
    if (now < settingsWheelXLockedUntil) return;

    settingsWheelX += e.deltaX;
    if (Math.abs(settingsWheelX) < 65) return;

    const dir = settingsWheelX > 0 ? 1 : -1;
    settingsWheelX = 0;
    settingsWheelXLockedUntil = now + 420;
    stepSettingsTab(dir);
}, { passive: false });

// 60fps swipe-down gesture to close settings sheet
let stSwipeStartY = 0;
let stSwipeStartTime = 0;
let stSwipeDeltaY = 0;
let stSwipeActive = false;
let stSwipeDragging = false;
let stSwipeRafId = null;

function renderSettingsSwipeFrame() {
    stSwipeRafId = null;
    if (!stSwipeDragging) return;
    const dy = Math.max(0, stSwipeDeltaY);
    settingsSheet.style.transform = `translate3d(0, ${dy}px, 0)`;
}

settingsSheet.addEventListener('touchstart', (e) => {
    if (!isSettingsOpen || e.touches.length !== 1) return;
    if (e.target && e.target.closest && e.target.closest('input[type="range"], .eq-graph-wrap')) return;
    const onHeaderOrHandle = Boolean(e.target.closest('.settings-header, .settings-handle, .settings-tabs'));
    if (!onHeaderOrHandle && getSettingsScrollEl().scrollTop > 0) return;
    stSwipeStartY = e.touches[0].clientY;
    stSwipeStartTime = Date.now();
    stSwipeDeltaY = 0;
    stSwipeActive = true;
    stSwipeDragging = false;
}, { passive: true });

settingsSheet.addEventListener('touchmove', (e) => {
    if (!stSwipeActive) return;
    const dy = e.touches[0].clientY - stSwipeStartY;
    if (!stSwipeDragging) {
        if (dy < 8) {
            if (dy < -8) stSwipeActive = false;
            return;
        }
        const onHeaderOrHandle = Boolean(e.target.closest('.settings-header, .settings-handle, .settings-tabs'));
        if (!onHeaderOrHandle && getSettingsScrollEl().scrollTop > 0) {
            stSwipeActive = false;
            return;
        }
        stSwipeDragging = true;
        settingsSheet.classList.add('dragging');
    }
    if (e.cancelable) e.preventDefault();
    stSwipeDeltaY = Math.max(0, dy);
    if (stSwipeRafId === null) {
        stSwipeRafId = requestAnimationFrame(renderSettingsSwipeFrame);
    }
}, { passive: false });

function endSettingsSwipe() {
    if (!stSwipeActive) return;
    stSwipeActive = false;
    if (stSwipeRafId !== null) {
        cancelAnimationFrame(stSwipeRafId);
        stSwipeRafId = null;
    }
    if (!stSwipeDragging) return;
    stSwipeDragging = false;
    settingsSheet.classList.remove('dragging');

    const elapsed = Math.max(1, Date.now() - stSwipeStartTime);
    const vy = stSwipeDeltaY / elapsed;
    if (stSwipeDeltaY > 80 || vy > 0.5) {
        haptic('light');
        closeSettings();
    } else {
        settingsSheet.style.transform = '';
    }
}

settingsSheet.addEventListener('touchend', endSettingsSwipe);
settingsSheet.addEventListener('touchcancel', endSettingsSwipe);

// Автоопределение тачпада (natural scrolling) vs колёсика мыши (классический скролл)
let _wheelGestureDevice = null;
let _wheelGestureDeviceAt = 0;

function getWheelGesture(e) {
    const now = Date.now();
    if (now - _wheelGestureDeviceAt > 260) {
        _wheelGestureDevice = null;
    }
    _wheelGestureDeviceAt = now;

    const absY = Math.abs(e.deltaY);
    const looksTouchpad = e.deltaMode === 0 && (absY < 40 || !Number.isInteger(e.deltaY) || e.deltaX !== 0);
    if (looksTouchpad) {
        _wheelGestureDevice = 'touchpad';
    } else if (!_wheelGestureDevice) {
        _wheelGestureDevice = 'mouse';
    }

    const isTouchpad = _wheelGestureDevice === 'touchpad';
    const isDown = isTouchpad ? (e.deltaY < 0) : (e.deltaY > 0);
    const isUp = isTouchpad ? (e.deltaY > 0) : (e.deltaY < 0);
    return { isTouchpad, isDown, isUp };
}

// Two-finger touchpad / mouse wheel vertical gesture on PC to close settings sheet
let settingsWheelAccumY = 0;
let settingsWheelResetTimer = null;
let settingsLastScrollAt = 0;

getSettingsScrollEl().addEventListener('scroll', () => {
    settingsLastScrollAt = Date.now();
    settingsWheelAccumY = 0;
}, { passive: true });

settingsBackdrop.addEventListener('wheel', (e) => {
    if (!isSettingsOpen || e.ctrlKey) return;
    const insideSheet = Boolean(e.target.closest('#settingsSheet'));
    if (!insideSheet && e.cancelable) e.preventDefault();

    const absX = Math.abs(e.deltaX);
    const absY = Math.abs(e.deltaY);
    if (absY < 4 || absY <= absX * 1.35) return;

    const { isTouchpad, isDown } = getWheelGesture(e);
    const onHeaderOrHandle = Boolean(e.target.closest('.settings-header, .settings-handle, .settings-tabs'));
    const scrollEl = getSettingsScrollEl();
    const canScroll = scrollEl.scrollHeight > scrollEl.clientHeight + 2;
    const atEdge = isTouchpad
        ? (scrollEl.scrollTop <= 1)
        : (scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 2);

    // Закрываем свайпом ВНИЗ на тачпаде или колёсиком ВНИЗ на мышке
    if (!isDown) {
        settingsWheelAccumY = 0;
        if (!insideSheet || onHeaderOrHandle || !canScroll) {
            if (e.cancelable) e.preventDefault();
        }
        return;
    }
    if (insideSheet && !onHeaderOrHandle && canScroll && (!atEdge || (Date.now() - settingsLastScrollAt) < 380)) {
        settingsWheelAccumY = 0;
        return;
    }

    if (e.cancelable) e.preventDefault();

    if (settingsWheelResetTimer) clearTimeout(settingsWheelResetTimer);
    settingsWheelResetTimer = setTimeout(() => {
        settingsWheelAccumY = 0;
        wheelLocked = false;
        settingsWheelResetTimer = null;
    }, 200);

    if (wheelLocked) {
        if (Date.now() - wheelLockedAt < 560) return;
        wheelLocked = false;
        settingsWheelAccumY = 0;
    }

    settingsWheelAccumY += e.deltaY;
    if (Math.abs(settingsWheelAccumY) < 130) return;

    settingsWheelAccumY = 0;
    wheelLocked = true;
    wheelLockedAt = Date.now();
    suppressTouchpadMomentum(550);
    haptic('light');
    closeSettings();
}, { passive: false });

// Перетаскивание мышкой за верхнюю ручку/шапку на ПК для закрытия шторок (Настройки, Статистика)
function bindMouseSheetDrag(sheetEl, isOpenFn, closeFn) {
    let dragging = false;
    let startY = 0;
    let startTime = 0;
    let deltaY = 0;

    sheetEl.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || !isOpenFn()) return;
        if (!e.target.closest('.settings-handle, .settings-header') || e.target.closest('button')) return;
        dragging = true;
        startY = e.clientY;
        startTime = Date.now();
        deltaY = 0;
        sheetEl.classList.add('dragging');
        e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        deltaY = Math.max(0, e.clientY - startY);
        sheetEl.style.transform = `translate3d(0, ${deltaY}px, 0)`;
    });

    window.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        sheetEl.classList.remove('dragging');
        const elapsed = Math.max(1, Date.now() - startTime);
        const vy = deltaY / elapsed;
        if (deltaY > 80 || vy > 0.5) {
            closeFn();
        } else {
            sheetEl.style.transform = '';
        }
    });
}

bindMouseSheetDrag(settingsSheet, () => isSettingsOpen, closeSettings);

accentPalette.addEventListener('click', (e) => {
    const btn = e.target.closest('.accent-swatch');
    if (!btn) return;
    userSettings.accent = btn.dataset.accent;
    saveUserSettings();
    applyUserSettings();
    syncSettingsUI();
    haptic('light');
});

fpThemeSegment.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    userSettings.fpTheme = btn.dataset.fpTheme;
    saveUserSettings();
    applyUserSettings();
    syncSettingsUI();
    haptic('light');
});

sortSegment.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    userSettings.sortOrder = btn.dataset.sort;
    saveUserSettings();
    syncSettingsUI();
    applySearchFilter();
    haptic('light');
});

densitySegment.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    userSettings.density = btn.dataset.density;
    saveUserSettings();
    applyUserSettings();
    syncSettingsUI();
    haptic('light');
});

swipeModeSegment.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    userSettings.swipeMode = btn.dataset.swipeMode === 'tracks' ? 'tracks' : 'playlists';
    saveUserSettings();
    syncSettingsUI();
    haptic('light');
});

coverStyleSegment.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    userSettings.coverStyle = btn.dataset.coverStyle;
    saveUserSettings();
    applyUserSettings();
    syncSettingsUI();
    haptic('light');
});

ambientStyleSegment.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    userSettings.ambientStyle = btn.dataset.ambientStyle || 'mesh';
    if (!userSettings.ambientBg) {
        userSettings.ambientBg = true;
    }
    saveUserSettings();
    applyUserSettings();
    syncSettingsUI();
    haptic('light');
});

ambientMotionSegment.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const mode = btn.dataset.ambientMotion;
    userSettings.ambientMotion = mode;
    if (mode !== 'off' && !userSettings.ambientBg) {
        userSettings.ambientBg = true;
    }
    saveUserSettings();
    applyUserSettings();
    syncSettingsUI();
    haptic('light');
});

sleepSegment.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    setSleepTimer(btn.dataset.sleep);
    haptic('light');
});

speedSegment.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    userSettings.playbackRate = Number(btn.dataset.speed) || 1;
    saveUserSettings();
    applyPlaybackRate();
    syncSettingsUI();
    haptic('light');
});

optAudioFade.addEventListener('change', () => {
    userSettings.audioFade = optAudioFade.checked;
    saveUserSettings();
    haptic('light');
});

optAutoNext.addEventListener('change', () => {
    userSettings.autoNext = optAutoNext.checked;
    saveUserSettings();
    haptic('light');
});

optEqualizer.addEventListener('change', () => {
    userSettings.equalizer = optEqualizer.checked;
    saveUserSettings();
    applyUserSettings();
    haptic('light');
});

optAmbientBg.addEventListener('change', () => {
    userSettings.ambientBg = optAmbientBg.checked;
    saveUserSettings();
    applyUserSettings();
    haptic('light');
});

optCoverHalo.addEventListener('change', () => {
    userSettings.coverHalo = optCoverHalo.checked;
    saveUserSettings();
    applyUserSettings();
    haptic('light');
});

optHideSendBtn.addEventListener('change', () => {
    userSettings.hideSendBtn = optHideSendBtn.checked;
    saveUserSettings();
    applyUserSettings();
    haptic('light');
});

optHideDeleteBtn.addEventListener('change', () => {
    userSettings.hideDeleteBtn = optHideDeleteBtn.checked;
    saveUserSettings();
    applyUserSettings();
    haptic('light');
});

optDragReorder.addEventListener('change', () => {
    userSettings.dragReorder = optDragReorder.checked;
    saveUserSettings();
    renderTracks();
    haptic('light');
});

optAutoOpenPlayer.addEventListener('change', () => {
    userSettings.autoOpenPlayer = optAutoOpenPlayer.checked;
    saveUserSettings();
    haptic('light');
});

optRememberLast.addEventListener('change', () => {
    userSettings.rememberLastTrack = optRememberLast.checked;
    saveUserSettings();
    if (!userSettings.rememberLastTrack) {
        try { localStorage.removeItem(LAST_TRACK_STORAGE_KEY); } catch (e) {}
    } else if (currentFileId) {
        saveLastTrackState(true);
    }
    haptic('light');
});

optAutoScroll.addEventListener('change', () => {
    userSettings.autoScroll = optAutoScroll.checked;
    saveUserSettings();
    haptic('light');
});

optMarquee.addEventListener('change', () => {
    userSettings.marquee = optMarquee.checked;
    saveUserSettings();
    applyUserSettings();
    if (userSettings.marquee) refreshAllMarquees();
    haptic('light');
});

optReducedMotion.addEventListener('change', () => {
    userSettings.reducedMotion = optReducedMotion.checked;
    saveUserSettings();
    applyUserSettings();
    haptic('light');
});

optHaptic.addEventListener('change', () => {
    userSettings.haptic = optHaptic.checked;
    saveUserSettings();
    if (userSettings.haptic) haptic('light');
});

const accentToneSegment = document.getElementById('accentToneSegment');
if (accentToneSegment) {
    accentToneSegment.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn) return;
        userSettings.accentTone = btn.dataset.accentTone || 'cool';
        saveUserSettings();
        applyUserSettings();
        syncSettingsUI();
        haptic('light');
    });
}

const fontSegment = document.getElementById('fontSegment');
if (fontSegment) {
    fontSegment.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn) return;
        userSettings.fontFamily = btn.dataset.font || 'manrope';
        saveUserSettings();
        applyUserSettings();
        syncSettingsUI();
        if (typeof refreshAllMarquees === 'function') {
            setTimeout(refreshAllMarquees, 250);
        }
        haptic('light');
    });
}

const accentFgSegment = document.getElementById('accentFgSegment');
if (accentFgSegment) {
    accentFgSegment.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn) return;
        userSettings.accentFgMode = btn.dataset.accentFg || 'auto';
        saveUserSettings();
        applyUserSettings();
        syncSettingsUI();
        haptic('light');
    });
}

const listStyleSegment = document.getElementById('listStyleSegment');
if (listStyleSegment) {
    listStyleSegment.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn) return;
        userSettings.listStyle = btn.dataset.listStyle || 'flat';
        saveUserSettings();
        applyUserSettings();
        syncSettingsUI();
        haptic('light');
    });
}

if (optMobileFullscreen) {
    optMobileFullscreen.addEventListener('change', () => {
        userSettings.mobileFullscreen = optMobileFullscreen.checked;
        saveUserSettings();
        syncTelegramMobileFullscreen();
        haptic('light');
    });
}

const optWaveformSeek = document.getElementById('optWaveformSeek');
const waveformStyleSection = document.getElementById('waveformStyleSection');
const waveformStyleSegment = document.getElementById('waveformStyleSegment');
const fpWaveform = document.getElementById('fpWaveform');
const WAVEFORM_POINTS = 96;
const waveformCache = new Map();
let waveformCanvas = null;
let waveformCtx = null;
let waveformResizeObserver = null;
let waveformActiveFileId = null;
let waveformFetchSeq = 0;
let waveformProgressPct = 0;
let waveformRafId = null;
let waveformLiveEnergy = 0;
let waveformScrubAmount = 0;
let waveformDisplayPeaks = new Float32Array(WAVEFORM_POINTS);
let waveformTargetPeaks = new Float32Array(WAVEFORM_POINTS);
let waveformSharpDisplayPeaks = new Float32Array(WAVEFORM_POINTS);
let waveformSharpTargetPeaks = new Float32Array(WAVEFORM_POINTS);
let waveformLastAccent = '';
let waveformAccentRgb = [29, 185, 84];

function _parseCssColorToRgb(colorStr) {
    if (!colorStr) return [29, 185, 84];
    const s = colorStr.trim();
    if (s.startsWith('#')) {
        let hex = s.slice(1);
        if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
        if (hex.length === 6) {
            const n = parseInt(hex, 16);
            if (!Number.isNaN(n)) return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
        }
    }
    const m = s.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
    if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
    return [29, 185, 84];
}

function _getWaveformAccentRgb() {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    if (raw && raw !== waveformLastAccent) {
        waveformLastAccent = raw;
        waveformAccentRgb = _parseCssColorToRgb(raw);
    }
    return waveformAccentRgb;
}

function _buildPlaceholderPeaks() {
    const out = new Float32Array(WAVEFORM_POINTS);
    for (let i = 0; i < WAVEFORM_POINTS; i++) {
        const t = i / (WAVEFORM_POINTS - 1);
        const env = Math.sin(t * Math.PI);
        const wave = 0.25 + 0.55 * Math.abs(Math.sin(t * Math.PI * 4.5 + 0.4));
        out[i] = Math.max(0.1, Math.min(0.95, wave * (0.45 + 0.55 * env)));
    }
    return out;
}

function _processWaveformPeaks(rawPeaks) {
    if (!Array.isArray(rawPeaks) || rawPeaks.length === 0) {
        const ph = _buildPlaceholderPeaks();
        return { smooth: ph, sharp: ph };
    }

    const srcLen = rawPeaks.length;
    const isLegacyCompressed = srcLen <= 64;
    const linear = new Float32Array(WAVEFORM_POINTS);

    // Линейный ресэмплинг в WAVEFORM_POINTS (96) + декомпрессия старого 64-барного кэша (pow 0.72)
    for (let i = 0; i < WAVEFORM_POINTS; i++) {
        const pos = (i / Math.max(1, WAVEFORM_POINTS - 1)) * Math.max(0, srcLen - 1);
        const i0 = Math.floor(pos);
        const i1 = Math.min(srcLen - 1, i0 + 1);
        const t = pos - i0;
        const v0 = Math.max(0, Math.min(100, Number(rawPeaks[i0]) || 0));
        const v1 = Math.max(0, Math.min(100, Number(rawPeaks[i1]) || 0));
        const v = v0 * (1 - t) + v1 * t;
        const norm01 = Math.max(0, Math.min(1, (v - 8) / 92));
        linear[i] = isLegacyCompressed ? Math.pow(norm01, 1 / 0.72) : norm01;
    }

    // 1. Глобальный контраст (5-й..98-й перцентиль трека: сохраняет тихие интро/куплеты и мощные припевы)
    const sorted = Array.from(linear).sort((a, b) => a - b);
    const pLow = sorted[Math.floor(sorted.length * 0.05)] || 0;
    const pHigh = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.98))] || 1;
    const gSpan = Math.max(0.08, pHigh - pLow);

    const globalNorm = new Float32Array(WAVEFORM_POINTS);
    for (let i = 0; i < WAVEFORM_POINTS; i++) {
        globalNorm[i] = Math.max(0, Math.min(1, (linear[i] - pLow) / gSpan));
    }

    // 2. Локальный контраст (окно ±6 точек: проявляет акценты и переходы даже внутри громкого припева)
    const win = 6;
    const localNorm = new Float32Array(WAVEFORM_POINTS);
    for (let i = 0; i < WAVEFORM_POINTS; i++) {
        let sum = 0;
        let cnt = 0;
        let maxDev = 0.04;
        const start = Math.max(0, i - win);
        const end = Math.min(WAVEFORM_POINTS - 1, i + win);
        for (let j = start; j <= end; j++) {
            sum += linear[j];
            cnt++;
        }
        const mean = sum / Math.max(1, cnt);
        for (let j = start; j <= end; j++) {
            const d = Math.abs(linear[j] - mean);
            if (d > maxDev) maxDev = d;
        }
        const rel = 0.5 + ((linear[i] - mean) / (maxDev * 2.1));
        localNorm[i] = Math.max(0, Math.min(1, rel));
    }

    // 3. Смешиваем 62% глобальной динамики + 38% локальной и пропускаем через мягкую S-кривую
    const sharp = new Float32Array(WAVEFORM_POINTS);
    const blended = new Float32Array(WAVEFORM_POINTS);
    for (let i = 0; i < WAVEFORM_POINTS; i++) {
        // Не раздуваем почти полную тишину (интро/аутро) локальным контрастом
        const localWeight = 0.38 * Math.min(1, globalNorm[i] * 2.6);
        const x = Math.max(0, Math.min(1, globalNorm[i] * (1 - localWeight) + localNorm[i] * localWeight));
        // Smoothstep S-кривая для равномерного и выразительного распределения
        const sCurve = x * x * (3 - 2 * x);
        sharp[i] = Math.max(0.1, Math.min(1, 0.1 + 0.9 * (0.55 * sCurve + 0.45 * Math.pow(x, 1.35))));
        blended[i] = Math.max(0.08, Math.min(1, 0.08 + 0.92 * sCurve));
    }

    // 4. Лёгкое сглаживание только для плавного силуэта/линий
    const smooth = new Float32Array(WAVEFORM_POINTS);
    for (let i = 0; i < WAVEFORM_POINTS; i++) {
        const prev = blended[Math.max(0, i - 1)];
        const cur = blended[i];
        const next = blended[Math.min(WAVEFORM_POINTS - 1, i + 1)];
        let val = prev * 0.2 + cur * 0.6 + next * 0.2;
        if (i === 0 || i === WAVEFORM_POINTS - 1) val *= 0.45;
        else if (i === 1 || i === WAVEFORM_POINTS - 2) val *= 0.75;
        smooth[i] = Math.max(0.06, Math.min(1, val));
    }
    return { smooth, sharp };
}

function _resizeWaveformCanvas() {
    if (!waveformCanvas || !fpWaveform) return;
    const rect = fpWaveform.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (waveformCanvas.width !== targetW || waveformCanvas.height !== targetH) {
        waveformCanvas.width = targetW;
        waveformCanvas.height = targetH;
    }
}

function _sampleLiveWaveformEnergy(nowMs) {
    if (typeof audio === 'undefined' || audio.paused || userSettings.reducedMotion) {
        return 0;
    }
    if (typeof audioFxAnalyser !== 'undefined' && audioFxAnalyser && typeof audioFxFreqData !== 'undefined' && audioFxFreqData) {
        try {
            audioFxAnalyser.getByteFrequencyData(audioFxFreqData);
            let sum = 0;
            const bins = Math.min(28, audioFxFreqData.length);
            for (let i = 1; i < bins; i++) sum += audioFxFreqData[i];
            const avg = sum / (Math.max(1, bins - 1) * 255);
            return Math.min(1, Math.pow(avg * 1.45, 1.3));
        } catch (_) {
            // fallback ниже
        }
    }
    return 0.18 + 0.14 * Math.sin(nowMs * 0.0055);
}

function _samplePeakAt(peaks, frac) {
    const pos = Math.max(0, Math.min(1, frac)) * (WAVEFORM_POINTS - 1);
    const i0 = Math.floor(pos);
    const i1 = Math.min(WAVEFORM_POINTS - 1, i0 + 1);
    const t = pos - i0;
    return peaks[i0] * (1 - t) + peaks[i1] * t;
}

function _drawRibbonWave(ctx, xStart, xEnd, midY, maxAmp, freq, phase, ampScale, peaks, playX, liveEnergy, scrubAmt) {
    if (xEnd <= xStart + 0.5) return;
    const span = xEnd - xStart;
    const steps = Math.max(24, Math.min(160, Math.round(span / 2.2)));
    const totalW = Math.max(1, ctx._wfUsableW || span);
    const padX = ctx._wfPadX || 0;

    ctx.beginPath();
    for (let s = 0; s <= steps; s++) {
        const u = s / steps;
        const x = xStart + u * span;
        const globalFrac = Math.max(0, Math.min(1, (x - padX) / totalW));

        // Мягкое затухание у левого и правого краёв проигранного отрезка
        const edgeFade = Math.sin(Math.min(1, globalFrac * 14) * Math.PI * 0.5);
        const headFade = Math.sin(Math.min(1, (1 - u) * 18) * Math.PI * 0.5);
        const envelope = Math.min(edgeFade, 0.35 + 0.65 * headFade);

        // Рельеф трека + живая модуляция в такт музыке (с жёстким зажимом внутри границ canvas + glow)
        const peak = _samplePeakAt(peaks, globalFrac);
        const distToHead = Math.abs(x - playX);
        const headBoost = Math.exp(-(distToHead * distToHead) / 1400) * (liveEnergy * 0.35 + scrubAmt * 0.3);
        const rawAmp = maxAmp * ampScale * envelope * (0.28 + 0.72 * peak) * (0.55 + 0.42 * liveEnergy + headBoost);
        const dynamicAmp = Math.min(maxAmp, rawAmp);

        const y = midY + Math.sin(x * freq + phase) * dynamicAmp;
        if (s === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    }
    ctx.stroke();
}

function _traceSmoothCurve(ctx, pts, baselineY, mirrorScale) {
    const n = pts.length;
    if (n < 2) return;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, baselineY);
    ctx.lineTo(pts[0].x, baselineY - pts[0].amp * mirrorScale);
    for (let i = 0; i < n - 1; i++) {
        const p0 = pts[i];
        const p1 = pts[i + 1];
        const midX = (p0.x + p1.x) * 0.5;
        const y0 = baselineY - p0.amp * mirrorScale;
        const y1 = baselineY - p1.amp * mirrorScale;
        ctx.quadraticCurveTo(p0.x, y0, midX, (y0 + y1) * 0.5);
    }
    const last = pts[n - 1];
    ctx.lineTo(last.x, baselineY - last.amp * mirrorScale);
    ctx.lineTo(last.x, baselineY);
    ctx.closePath();
}

function _strokeSmoothTop(ctx, pts, baselineY) {
    const n = pts.length;
    if (n < 2) return;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, baselineY - pts[0].amp);
    for (let i = 0; i < n - 1; i++) {
        const p0 = pts[i];
        const p1 = pts[i + 1];
        const midX = (p0.x + p1.x) * 0.5;
        const y0 = baselineY - p0.amp;
        const y1 = baselineY - p1.amp;
        ctx.quadraticCurveTo(p0.x, y0, midX, (y0 + y1) * 0.5);
    }
    const last = pts[n - 1];
    ctx.lineTo(last.x, baselineY - last.amp);
    ctx.stroke();
}

function _drawRoundedRect(ctx, x, y, width, height, radius) {
    const r = Math.min(radius, width * 0.5, height * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
    ctx.fill();
}

function _renderWaveformBarsStyle(ctx, w, h, playFrac, nowMs, rgb, isLight) {
    const [ar, ag, ab] = rgb;
    const padX = 3;
    const usableW = Math.max(1, w - padX * 2);
    const baselineY = h * 0.66;
    const maxTopAmp = baselineY - 4;
    const maxReflAmp = Math.max(4, h - baselineY - 4);
    const playX = padX + playFrac * usableW;
    const count = WAVEFORM_POINTS;
    const step = usableW / count;
    const barW = Math.max(1.4, Math.min(2.6, step * 0.56));
    const playIdx = playFrac * (count - 1);
    const phase = (nowMs || 0) * 0.0065;

    const topFillGrad = ctx.createLinearGradient(0, baselineY - maxTopAmp, 0, baselineY);
    topFillGrad.addColorStop(0, `rgba(${ar}, ${ag}, ${ab}, 1)`);
    topFillGrad.addColorStop(1, `rgba(${ar}, ${ag}, ${ab}, 0.62)`);

    const baseColor = isLight ? 'rgba(15, 23, 42, 0.22)' : 'rgba(255, 255, 255, 0.22)';
    const baseReflColor = isLight ? 'rgba(15, 23, 42, 0.09)' : 'rgba(255, 255, 255, 0.09)';
    const fillReflColor = `rgba(${ar}, ${ag}, ${ab}, 0.30)`;

    for (let i = 0; i < count; i++) {
        const cx = padX + (i + 0.5) * step;
        const bx = cx - barW * 0.5;
        const dist = i - playIdx;
        let val = waveformSharpDisplayPeaks[i];

        if (waveformLiveEnergy > 0.004) {
            const localMask = Math.exp(-(dist * dist) / 14);
            const ripple = 0.55 + 0.45 * Math.sin(phase - dist * 0.8);
            val += localMask * waveformLiveEnergy * 0.28 * ripple;
        }
        if (waveformScrubAmount > 0.01) {
            const dome = Math.exp(-(dist * dist) / 16);
            val = val * (1 + 0.34 * dome * waveformScrubAmount) + 0.08 * dome * waveformScrubAmount;
        }

        const topH = Math.max(2.5, Math.min(maxTopAmp, val * maxTopAmp));
        const reflH = Math.max(1.5, Math.min(maxReflAmp, topH * 0.44));
        const isPlayed = cx <= playX;

        ctx.fillStyle = isPlayed ? topFillGrad : baseColor;
        _drawRoundedRect(ctx, bx, baselineY - topH, barW, topH, barW * 0.5);

        ctx.fillStyle = isPlayed ? fillReflColor : baseReflColor;
        _drawRoundedRect(ctx, bx, baselineY + 1.5, barW, reflH, barW * 0.5);
    }

    // Светящийся Playhead
    ctx.save();
    ctx.strokeStyle = `rgba(${ar}, ${ag}, ${ab}, 0.96)`;
    ctx.lineWidth = 2 + waveformScrubAmount * 0.6;
    ctx.lineCap = 'round';
    ctx.shadowColor = `rgba(${ar}, ${ag}, ${ab}, 0.85)`;
    ctx.shadowBlur = 10 + waveformScrubAmount * 6;
    ctx.beginPath();
    ctx.moveTo(playX, 3);
    ctx.lineTo(playX, h - 3);
    ctx.stroke();
    ctx.restore();
}

function _renderWaveformMountainStyle(ctx, w, h, playFrac, nowMs, rgb, isLight) {
    const [ar, ag, ab] = rgb;
    const padX = 2;
    const usableW = Math.max(1, w - padX * 2);
    const baselineY = h * 0.65;
    const maxTopAmp = baselineY - 4;
    const playX = padX + playFrac * usableW;
    const playIdx = playFrac * (WAVEFORM_POINTS - 1);
    const phase = (nowMs || 0) * 0.006;

    const pts = new Array(WAVEFORM_POINTS);
    for (let i = 0; i < WAVEFORM_POINTS; i++) {
        const x = padX + (i / (WAVEFORM_POINTS - 1)) * usableW;
        const dist = i - playIdx;
        let val = waveformDisplayPeaks[i];

        if (waveformLiveEnergy > 0.004) {
            const localMask = Math.exp(-(dist * dist) / 14);
            const ripple = 0.55 + 0.45 * Math.sin(phase - dist * 0.7);
            val += localMask * waveformLiveEnergy * 0.28 * ripple;
        }
        if (waveformScrubAmount > 0.01) {
            const dome = Math.exp(-(dist * dist) / 18);
            val = val * (1 + 0.32 * dome * waveformScrubAmount) + 0.08 * dome * waveformScrubAmount;
        }
        pts[i] = { x, amp: Math.min(maxTopAmp, Math.max(2, val * maxTopAmp)) };
    }

    ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.10)' : 'rgba(255, 255, 255, 0.10)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padX, baselineY + 0.5);
    ctx.lineTo(w - padX, baselineY + 0.5);
    ctx.stroke();

    // Непроигранная часть
    ctx.save();
    ctx.beginPath();
    ctx.rect(playX, 0, Math.max(0, w - playX), h);
    ctx.clip();

    const baseTopGrad = ctx.createLinearGradient(0, baselineY - maxTopAmp, 0, baselineY);
    baseTopGrad.addColorStop(0, isLight ? 'rgba(15, 23, 42, 0.26)' : 'rgba(255, 255, 255, 0.26)');
    baseTopGrad.addColorStop(1, isLight ? 'rgba(15, 23, 42, 0.06)' : 'rgba(255, 255, 255, 0.06)');
    _traceSmoothCurve(ctx, pts, baselineY, 1);
    ctx.fillStyle = baseTopGrad;
    ctx.fill();

    const baseReflGrad = ctx.createLinearGradient(0, baselineY + 1.5, 0, h);
    baseReflGrad.addColorStop(0, isLight ? 'rgba(15, 23, 42, 0.12)' : 'rgba(255, 255, 255, 0.12)');
    baseReflGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    _traceSmoothCurve(ctx, pts, baselineY + 1.5, -0.42);
    ctx.fillStyle = baseReflGrad;
    ctx.fill();

    ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.32)' : 'rgba(255, 255, 255, 0.30)';
    ctx.lineWidth = 1.25;
    _strokeSmoothTop(ctx, pts, baselineY);
    ctx.restore();

    // Проигранная часть
    if (playX > padX + 0.5) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, playX, h);
        ctx.clip();

        const fillTopGrad = ctx.createLinearGradient(0, baselineY - maxTopAmp, 0, baselineY);
        fillTopGrad.addColorStop(0, `rgba(${ar}, ${ag}, ${ab}, 0.88)`);
        fillTopGrad.addColorStop(0.65, `rgba(${ar}, ${ag}, ${ab}, 0.42)`);
        fillTopGrad.addColorStop(1, `rgba(${ar}, ${ag}, ${ab}, 0.14)`);
        _traceSmoothCurve(ctx, pts, baselineY, 1);
        ctx.fillStyle = fillTopGrad;
        ctx.fill();

        const fillReflGrad = ctx.createLinearGradient(0, baselineY + 1.5, 0, h);
        fillReflGrad.addColorStop(0, `rgba(${ar}, ${ag}, ${ab}, 0.34)`);
        fillReflGrad.addColorStop(1, `rgba(${ar}, ${ag}, ${ab}, 0)`);
        _traceSmoothCurve(ctx, pts, baselineY + 1.5, -0.42);
        ctx.fillStyle = fillReflGrad;
        ctx.fill();

        ctx.strokeStyle = `rgba(${ar}, ${ag}, ${ab}, 1)`;
        ctx.lineWidth = 1.75;
        ctx.shadowColor = `rgba(${ar}, ${ag}, ${ab}, 0.55)`;
        ctx.shadowBlur = 6;
        _strokeSmoothTop(ctx, pts, baselineY);
        ctx.restore();
    }

    // Playhead
    const idxFloor = Math.min(WAVEFORM_POINTS - 1, Math.max(0, Math.floor(playIdx)));
    const idxCeil = Math.min(WAVEFORM_POINTS - 1, idxFloor + 1);
    const localT = playIdx - idxFloor;
    const playAmp = pts[idxFloor].amp * (1 - localT) + pts[idxCeil].amp * localT;
    const headTop = Math.max(2, baselineY - playAmp - 3 - waveformScrubAmount * 3);
    const headBottom = Math.min(h - 2, baselineY + playAmp * 0.42 + 2 + waveformScrubAmount * 2);

    ctx.save();
    ctx.strokeStyle = `rgba(${ar}, ${ag}, ${ab}, 0.96)`;
    ctx.lineWidth = 2 + waveformScrubAmount * 0.6;
    ctx.lineCap = 'round';
    ctx.shadowColor = `rgba(${ar}, ${ag}, ${ab}, 0.85)`;
    ctx.shadowBlur = 10 + waveformScrubAmount * 6;
    ctx.beginPath();
    ctx.moveTo(playX, headTop);
    ctx.lineTo(playX, headBottom);
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(playX, baselineY, 2.2 + waveformScrubAmount * 1.1, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
}

function _renderWaveformFrame(nowMs) {
    waveformRafId = null;
    if (!waveformCanvas || !waveformCtx || !userSettings.waveformSeek) return;

    _resizeWaveformCanvas();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = waveformCanvas.width / dpr;
    const h = waveformCanvas.height / dpr;
    if (w <= 2 || h <= 2) return;

    const ctx = waveformCtx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    // Плавная интерполяция пиков (гладких и резких), энергии и скраббинга
    let maxDelta = 0;
    for (let i = 0; i < WAVEFORM_POINTS; i++) {
        const diff = waveformTargetPeaks[i] - waveformDisplayPeaks[i];
        if (Math.abs(diff) > 0.002) {
            waveformDisplayPeaks[i] += diff * 0.18;
            if (Math.abs(diff) > maxDelta) maxDelta = Math.abs(diff);
        } else {
            waveformDisplayPeaks[i] = waveformTargetPeaks[i];
        }

        const sDiff = waveformSharpTargetPeaks[i] - waveformSharpDisplayPeaks[i];
        if (Math.abs(sDiff) > 0.002) {
            waveformSharpDisplayPeaks[i] += sDiff * 0.2;
            if (Math.abs(sDiff) > maxDelta) maxDelta = Math.abs(sDiff);
        } else {
            waveformSharpDisplayPeaks[i] = waveformSharpTargetPeaks[i];
        }
    }

    const isScrubbing = Boolean(
        typeof fpSeekWrapper !== 'undefined' && fpSeekWrapper && fpSeekWrapper.classList.contains('seeking')
    );
    const scrubTarget = isScrubbing ? 1 : 0;
    waveformScrubAmount += (scrubTarget - waveformScrubAmount) * 0.24;
    if (Math.abs(scrubTarget - waveformScrubAmount) < 0.005) waveformScrubAmount = scrubTarget;

    const rawEnergy = _sampleLiveWaveformEnergy(nowMs || performance.now());
    waveformLiveEnergy += (rawEnergy - waveformLiveEnergy) * 0.2;
    if (rawEnergy === 0 && waveformLiveEnergy < 0.005) waveformLiveEnergy = 0;

    const playFrac = Math.max(0, Math.min(1, waveformProgressPct / 100));
    const rgb = _getWaveformAccentRgb();
    const isLight = document.documentElement.dataset.fpTheme === 'light';
    const style = userSettings.waveformStyle || 'ribbon';

    if (style === 'bars') {
        _renderWaveformBarsStyle(ctx, w, h, playFrac, nowMs, rgb, isLight);
    } else if (style === 'mountain') {
        _renderWaveformMountainStyle(ctx, w, h, playFrac, nowMs, rgb, isLight);
    } else {
        const [ar, ag, ab] = rgb;
        const padX = 6;
        const usableW = Math.max(1, w - padX * 2);
        const midY = h * 0.5;
        const maxAmp = Math.max(4, midY - 7);
        const playX = padX + playFrac * usableW;
        const tSec = (nowMs || 0) * 0.001;

        ctx._wfUsableW = usableW;
        ctx._wfPadX = padX;

        if (playX < w - padX) {
            ctx.save();
            ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.20)' : 'rgba(255, 255, 255, 0.20)';
            ctx.lineWidth = 2;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(playX, midY);
            ctx.lineTo(w - padX, midY);
            ctx.stroke();
            ctx.restore();
        }

        if (playX > padX + 1) {
            ctx.save();
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';

            ctx.strokeStyle = `rgba(${ar}, ${ag}, ${ab}, 0.24)`;
            ctx.lineWidth = 1.25;
            _drawRibbonWave(ctx, padX, playX, midY, maxAmp, 0.095, -tSec * 2.1 + 2.1, 0.78, waveformDisplayPeaks, playX, waveformLiveEnergy, waveformScrubAmount);

            ctx.strokeStyle = `rgba(${ar}, ${ag}, ${ab}, 0.48)`;
            ctx.lineWidth = 1.6;
            _drawRibbonWave(ctx, padX, playX, midY, maxAmp, 0.135, -tSec * 3.2 + 0.9, 0.92, waveformDisplayPeaks, playX, waveformLiveEnergy, waveformScrubAmount);

            ctx.strokeStyle = `rgba(${ar}, ${ag}, ${ab}, 0.98)`;
            ctx.lineWidth = 2.3;
            ctx.shadowColor = `rgba(${ar}, ${ag}, ${ab}, 0.65)`;
            ctx.shadowBlur = 8;
            _drawRibbonWave(ctx, padX, playX, midY, maxAmp, 0.115, -tSec * 4.4, 1.0, waveformDisplayPeaks, playX, waveformLiveEnergy, waveformScrubAmount);
            ctx.restore();
        }

        const dotR = 4.2 + waveformScrubAmount * 2.2 + waveformLiveEnergy * 0.9;
        ctx.save();
        ctx.shadowColor = `rgba(${ar}, ${ag}, ${ab}, 0.9)`;
        ctx.shadowBlur = 12 + waveformScrubAmount * 6;
        ctx.fillStyle = `rgba(${ar}, ${ag}, ${ab}, 1)`;
        ctx.beginPath();
        ctx.arc(playX, midY, dotR, 0, Math.PI * 2);
        ctx.fill();

        ctx.shadowBlur = 0;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.beginPath();
        ctx.arc(playX, midY, dotR * 0.42, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
    }

    ctx.restore();

    const isPlayingVisible =
        typeof isFullPlayerOpen !== 'undefined' &&
        isFullPlayerOpen &&
        typeof audio !== 'undefined' &&
        !audio.paused &&
        !document.hidden &&
        !userSettings.reducedMotion;

    if (
        isPlayingVisible ||
        isScrubbing ||
        maxDelta > 0.002 ||
        waveformLiveEnergy > 0.005 ||
        Math.abs(scrubTarget - waveformScrubAmount) > 0.005
    ) {
        waveformRafId = requestAnimationFrame(_renderWaveformFrame);
    }
}

function scheduleWaveformFrame() {
    if (!waveformCanvas || !userSettings.waveformSeek) return;
    if (waveformRafId === null) {
        waveformRafId = requestAnimationFrame(_renderWaveformFrame);
    }
}

function initWaveformBars() {
    if (!fpWaveform || waveformCanvas) return;
    fpWaveform.innerHTML = '';

    waveformCanvas = document.createElement('canvas');
    waveformCanvas.className = 'fp-waveform-canvas';
    waveformCtx = waveformCanvas.getContext('2d');
    fpWaveform.appendChild(waveformCanvas);

    const initial = _buildPlaceholderPeaks();
    waveformDisplayPeaks.set(initial);
    waveformTargetPeaks.set(initial);
    waveformSharpDisplayPeaks.set(initial);
    waveformSharpTargetPeaks.set(initial);

    if (typeof ResizeObserver !== 'undefined') {
        waveformResizeObserver = new ResizeObserver(() => {
            _resizeWaveformCanvas();
            scheduleWaveformFrame();
        });
        waveformResizeObserver.observe(fpWaveform);
    }

    if (typeof audio !== 'undefined' && audio) {
        audio.addEventListener('play', scheduleWaveformFrame);
        audio.addEventListener('pause', scheduleWaveformFrame);
    }
    if (typeof fpSeekSlider !== 'undefined' && fpSeekSlider) {
        fpSeekSlider.addEventListener('input', scheduleWaveformFrame);
        fpSeekSlider.addEventListener('change', scheduleWaveformFrame);
    }

    scheduleWaveformFrame();
}

function applyWaveformPeaks(peaks, isPlaceholder = false) {
    if (!fpWaveform) return;
    initWaveformBars();
    fpWaveform.classList.toggle('wf-loading', Boolean(isPlaceholder));
    const processed = _processWaveformPeaks(peaks);
    waveformTargetPeaks = processed.smooth;
    waveformSharpTargetPeaks = processed.sharp;
    scheduleWaveformFrame();
}

function updateWaveformProgress(pct) {
    if (!fpWaveform) return;
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    waveformProgressPct = clamped;
    fpWaveform.style.setProperty('--wf-progress', `${clamped.toFixed(3)}%`);
    scheduleWaveformFrame();
}

function loadWaveformForTrack(track) {
    if (!fpWaveform || !userSettings.waveformSeek) return;
    initWaveformBars();
    if (!track || !track.file_id || !track.stream_url) {
        waveformActiveFileId = null;
        applyWaveformPeaks(null, false);
        return;
    }

    const fileId = track.file_id;
    waveformActiveFileId = fileId;

    if (waveformCache.has(fileId)) {
        applyWaveformPeaks(waveformCache.get(fileId), false);
        return;
    }

    applyWaveformPeaks(null, true);
    if (typeof isOfflineMode !== 'undefined' && isOfflineMode) return;

    const wfUrl = track.stream_url.replace('/api/stream', '/api/waveform');
    const reqSeq = ++waveformFetchSeq;

    fetch(wfUrl, { headers: authHeaders(), credentials: 'same-origin' })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
            if (!data || !Array.isArray(data.peaks) || data.peaks.length === 0) return;
            if (typeof data.loudness_lufs === 'number' && Number.isFinite(data.loudness_lufs)) {
                const t = allTracks.find((x) => x.file_id === fileId);
                if (t) t.loudness_lufs = data.loudness_lufs;
                if (currentFileId === fileId && typeof applyAudioFxForTrack === 'function') {
                    applyAudioFxForTrack(t || { file_id: fileId, loudness_lufs: data.loudness_lufs });
                }
            }
            if (waveformCache.size >= 300) {
                waveformCache.delete(waveformCache.keys().next().value);
            }
            waveformCache.set(fileId, data.peaks);
            if (waveformActiveFileId === fileId && reqSeq === waveformFetchSeq) {
                applyWaveformPeaks(data.peaks, false);
            }
        })
        .catch(() => {
            if (waveformActiveFileId === fileId) {
                fpWaveform.classList.remove('wf-loading');
            }
        });
}

if (optWaveformSeek) {
    optWaveformSeek.addEventListener('change', () => {
        userSettings.waveformSeek = optWaveformSeek.checked;
        saveUserSettings();
        applyUserSettings();
        if (waveformStyleSection) {
            waveformStyleSection.classList.toggle('hidden', !userSettings.waveformSeek);
        }
        if (userSettings.waveformSeek && currentFileId) {
            const cur = allTracks.find((t) => t.file_id === currentFileId);
            if (cur) loadWaveformForTrack(cur);
            if (audio.duration > 0) {
                updateWaveformProgress((audio.currentTime / audio.duration) * 100);
            }
        }
        haptic('light');
    });
}

if (waveformStyleSegment) {
    waveformStyleSegment.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn) return;
        userSettings.waveformStyle = btn.dataset.wfStyle || 'ribbon';
        saveUserSettings();
        syncSettingsUI();
        scheduleWaveformFrame();
        haptic('light');
    });
}

initWaveformBars();

settingsResetBtn.addEventListener('click', () => {
    userSettings = { ...DEFAULT_SETTINGS };
    saveUserSettings();
    clearSleepTimer();
    applyPlaybackRate();
    applyUserSettings();
    syncSettingsUI();
    if (allTracks.length > 0) applySearchFilter();
    haptic('medium');
});

applyUserSettings();
applyPlaybackRate();
syncTelegramMobileFullscreen();
{
    const initVol = getTargetVolume();
    isMuted = initVol <= 0.001;
    if (initVol > 0.05) preMuteVolume = initVol;
    try { audio.volume = initVol; } catch (e) {}
    applyVolumeUI(initVol);
}

let progressRafId = null;
let progressResetTimer = null;
let pendingDelete = null;

function clearSmoothProgressReset() {
    if (progressResetTimer) {
        clearTimeout(progressResetTimer);
        progressResetTimer = null;
    }
    seekWrapper.classList.remove('seek-resetting');
    fpSeekWrapper.classList.remove('seek-resetting');
}

function resetProgressSmoothly() {
    clearSmoothProgressReset();
    if (!userSettings.reducedMotion) {
        seekWrapper.classList.add('seek-resetting');
        fpSeekWrapper.classList.add('seek-resetting');
        progressResetTimer = setTimeout(() => {
            progressResetTimer = null;
            seekWrapper.classList.remove('seek-resetting');
            fpSeekWrapper.classList.remove('seek-resetting');
        }, 300);
    }
    seekSlider.value = 0;
    fpSeekSlider.value = 0;
    setProgressVisual(0, 0);
}

function setProgressVisual(current, duration) {
    const pct = duration > 0 ? Math.max(0, Math.min(100, (current / duration) * 100)) : 0;
    const formattedCurrent = formatTime(current);
    const formattedTotal = duration > 0 ? formatTime(duration) : '0:00';

    seekFill.style.width = `${pct}%`;
    seekThumb.style.left = `${pct}%`;
    currentTimeEl.textContent = formattedCurrent;
    totalTimeEl.textContent = formattedTotal;

    fpSeekFill.style.width = `${pct}%`;
    fpSeekThumb.style.left = `${pct}%`;
    if (userSettings.waveformSeek) {
        updateWaveformProgress(pct);
    }
    fpCurrentTime.textContent = formattedCurrent;
    fpTotalTime.textContent = formattedTotal;

    if (duration > 0) {
        seekSlider.max = duration;
        fpSeekSlider.max = duration;
        if (!isSeeking) {
            seekSlider.value = current;
            fpSeekSlider.value = current;
        }
    }
}

