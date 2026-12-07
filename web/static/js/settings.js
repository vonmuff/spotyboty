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
    const wasFadingOut = isAudioFadingOut;
    const resumeFrom = wasFadingOut ? currentFadeLevel : 0;
    cancelAudioFade();
    if (typeof ensureAudioFxReady === 'function') ensureAudioFxReady();
    audio.playbackRate = Number(userSettings.playbackRate) || 1;
    const targetVol = getTargetVolume();
    if (!userSettings.audioFade || targetVol <= 0.02) {
        applyEffectiveAudioLevel(1, targetVol);
        audio.play().catch(() => {});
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
        p.then(() => fadeAudioVolume(startVol, targetVol, 480)).catch(() => {
            applyEffectiveAudioLevel(1, targetVol);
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
        sleepTimerBadge.textContent = 'После трека';
    } else {
        const remSec = Math.max(0, Math.ceil((sleepEndAt - Date.now()) / 1000));
        sleepTimerBadge.textContent = `Осталось ${formatTime(remSec)}`;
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
const fpWaveform = document.getElementById('fpWaveform');
const WAVEFORM_BARS = 64;
const waveformCache = new Map();
let waveformBaseBars = [];
let waveformFillBars = [];
let waveformActiveFileId = null;
let waveformFetchSeq = 0;

function initWaveformBars() {
    if (!fpWaveform || waveformBaseBars.length === WAVEFORM_BARS) return;
    fpWaveform.innerHTML = '';
    const baseLayer = document.createElement('div');
    baseLayer.className = 'fp-waveform-layer fp-waveform-base';
    const fillLayer = document.createElement('div');
    fillLayer.className = 'fp-waveform-layer fp-waveform-fill';

    waveformBaseBars = [];
    waveformFillBars = [];
    for (let i = 0; i < WAVEFORM_BARS; i++) {
        const h = `${Math.round(18 + 26 * Math.abs(Math.sin((i / WAVEFORM_BARS) * Math.PI * 3.5)))}%`;
        const b1 = document.createElement('span');
        b1.className = 'wf-bar';
        b1.style.height = h;
        baseLayer.appendChild(b1);
        waveformBaseBars.push(b1);

        const b2 = document.createElement('span');
        b2.className = 'wf-bar';
        b2.style.height = h;
        fillLayer.appendChild(b2);
        waveformFillBars.push(b2);
    }
    fpWaveform.appendChild(baseLayer);
    fpWaveform.appendChild(fillLayer);
}

function applyWaveformPeaks(peaks, isPlaceholder = false) {
    if (!fpWaveform) return;
    initWaveformBars();
    fpWaveform.classList.toggle('wf-loading', Boolean(isPlaceholder));
    const count = waveformBaseBars.length;
    for (let i = 0; i < count; i++) {
        const val = Array.isArray(peaks) && peaks.length > 0
            ? peaks[Math.min(peaks.length - 1, Math.floor((i / count) * peaks.length))]
            : Math.round(18 + 28 * Math.abs(Math.sin((i / count) * Math.PI * 3.5)));
        const h = `${Math.max(8, Math.min(100, Number(val) || 12))}%`;
        waveformBaseBars[i].style.height = h;
        waveformFillBars[i].style.height = h;
    }
}

function updateWaveformProgress(pct) {
    if (!fpWaveform) return;
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    fpWaveform.style.setProperty('--wf-progress', `${clamped.toFixed(3)}%`);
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

