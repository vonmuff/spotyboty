// ===== Pinch-to-Zoom View Mode (List <-> 2x2 Grid) =====
const HUB_PREFS_KEY = 'spotyboty_hub_prefs_v1';

let hubViewMode = 'list'; // 'list' | 'mosaic'

try {
    const raw = localStorage.getItem(HUB_PREFS_KEY);
    if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && (parsed.viewMode === 'list' || parsed.viewMode === 'mosaic')) {
            hubViewMode = parsed.viewMode;
        }
    }
} catch (e) {}

function applyHubViewModeClass() {
    document.body.classList.toggle('view-bento-grid', hubViewMode === 'mosaic');
}

function setPinchViewMode(nextMode) {
    if (nextMode !== 'list' && nextMode !== 'mosaic') return false;
    if (hubViewMode === nextMode) return false;

    const listEl = document.getElementById('trackList');
    const reduced = typeof userSettings !== 'undefined' && userSettings.reducedMotion;

    // 1. Запоминаем текущие координаты видимых карточек для FLIP-перехода
    const beforeRects = new Map();
    if (listEl && !reduced) {
        const vh = window.innerHeight;
        listEl.querySelectorAll('.track-swipe-wrap').forEach((el) => {
            const fid = el.dataset.fileId;
            if (!fid) return;
            const r = el.getBoundingClientRect();
            if (r.bottom >= -120 && r.top <= vh + 120 && r.width > 0 && r.height > 0) {
                beforeRects.set(fid, r);
            }
        });
    }

    hubViewMode = nextMode;
    try {
        localStorage.setItem(HUB_PREFS_KEY, JSON.stringify({ viewMode: hubViewMode }));
    } catch (e) {}
    applyHubViewModeClass();
    if (typeof haptic === 'function') haptic('medium');
    if (typeof renderTracks === 'function') {
        renderTracks({ animateEntrance: false });
    }

    // 2. Анимируем перелёт каждой видимой карточки со старой позиции на новую
    if (listEl && beforeRects.size > 0 && !reduced) {
        const animated = [];
        listEl.querySelectorAll('.track-swipe-wrap').forEach((el) => {
            const oldR = beforeRects.get(el.dataset.fileId);
            if (!oldR) return;
            const newR = el.getBoundingClientRect();
            if (newR.width <= 0 || newR.height <= 0) return;

            const dx = oldR.left - newR.left;
            const dy = oldR.top - newR.top;
            const sx = oldR.width / newR.width;
            const sy = oldR.height / newR.height;

            el.style.transformOrigin = 'top left';
            el.style.transition = 'none';
            el.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
            animated.push(el);
        });

        if (animated.length) {
            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    for (const el of animated) {
                        el.style.transition = 'transform 0.38s cubic-bezier(0.22, 1, 0.36, 1)';
                        el.style.transform = 'translate3d(0, 0, 0) scale(1, 1)';
                    }
                    setTimeout(() => {
                        for (const el of animated) {
                            el.style.transition = '';
                            el.style.transform = '';
                            el.style.transformOrigin = '';
                        }
                    }, 410);
                });
            });
        }
    }
    return true;
}

function canPinchTrackList() {
    if (document.getElementById('introStage')) return false;
    if (typeof isFullPlayerOpen !== 'undefined' && isFullPlayerOpen) return false;
    if (document.body.classList.contains('settings-open')) return false;
    return true;
}

function getTouchDistance(t1, t2) {
    const dx = t1.clientX - t2.clientX;
    const dy = t1.clientY - t2.clientY;
    return Math.hypot(dx, dy);
}

(function initPinchViewSwitch() {
    const listEl = document.getElementById('trackList');
    if (!listEl) return;

    let pinchStartDist = 0;
    let pinchTriggered = false;
    let wheelAccum = 0;
    let wheelResetTimer = null;
    let pinchCooldownUntil = 0;

    function resetVisualScale() {
        listEl.style.transition = 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)';
        listEl.style.transform = '';
        setTimeout(() => {
            listEl.style.transition = '';
        }, 230);
    }

    listEl.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 2 || !canPinchTrackList()) return;
        pinchStartDist = getTouchDistance(e.touches[0], e.touches[1]);
        pinchTriggered = false;
        listEl.style.transition = 'none';
    }, { passive: true });

    listEl.addEventListener('touchmove', (e) => {
        if (e.touches.length !== 2 || !pinchStartDist || !canPinchTrackList()) return;
        const dist = getTouchDistance(e.touches[0], e.touches[1]);
        const ratio = dist / pinchStartDist;

        // Предотвращаем нативный зум страницы во время щипка по трекам
        if (e.cancelable) e.preventDefault();

        // Мягкий визуальный отклик за пальцами (0.94..1.06)
        const clamped = Math.max(0.94, Math.min(1.06, 1 + (ratio - 1) * 0.22));
        listEl.style.transform = `scale(${clamped.toFixed(3)})`;

        if (!pinchTriggered) {
            if (ratio >= 1.22 && hubViewMode !== 'mosaic') {
                pinchTriggered = true;
                setPinchViewMode('mosaic');
                resetVisualScale();
            } else if (ratio <= 0.80 && hubViewMode !== 'list') {
                pinchTriggered = true;
                setPinchViewMode('list');
                resetVisualScale();
            }
        }
    }, { passive: false });

    listEl.addEventListener('touchend', (e) => {
        if (pinchStartDist && e.touches.length < 2) {
            pinchStartDist = 0;
            pinchTriggered = false;
            resetVisualScale();
        }
    }, { passive: true });

    listEl.addEventListener('touchcancel', () => {
        if (pinchStartDist) {
            pinchStartDist = 0;
            pinchTriggered = false;
            resetVisualScale();
        }
    }, { passive: true });

    // Поддержка щипка на тачпаде (Linux Telegram Desktop / Qt WebEngine / macOS / Ctrl+колесо)
    // Вешаем на window в capture-фазе, чтобы перехватить зум WebView до того, как он приблизит страницу
    window.addEventListener('wheel', (e) => {
        if (!e.ctrlKey || !canPinchTrackList()) return;
        e.preventDefault();

        const now = performance.now();
        if (now < pinchCooldownUntil) return;

        wheelAccum += e.deltaY;
        if (wheelResetTimer) clearTimeout(wheelResetTimer);
        wheelResetTimer = setTimeout(() => { wheelAccum = 0; }, 360);

        // На Linux libinput deltaY при pinch часто мелкий (0.5..3), поэтому порог 12
        if (wheelAccum <= -12 && hubViewMode !== 'mosaic') {
            wheelAccum = 0;
            pinchCooldownUntil = now + 450;
            setPinchViewMode('mosaic');
        } else if (wheelAccum >= 12 && hubViewMode !== 'list') {
            wheelAccum = 0;
            pinchCooldownUntil = now + 450;
            setPinchViewMode('list');
        }
    }, { passive: false, capture: true });

    // Фолбэк для WebKitGTK / Safari gesture-событий (тачпадный щипок без ctrl+wheel)
    let gestureTriggered = false;
    window.addEventListener('gesturestart', (e) => {
        if (!canPinchTrackList()) return;
        e.preventDefault();
        gestureTriggered = false;
    }, { passive: false });

    window.addEventListener('gesturechange', (e) => {
        if (!canPinchTrackList()) return;
        e.preventDefault();
        if (gestureTriggered || typeof e.scale !== 'number') return;
        if (e.scale >= 1.18 && hubViewMode !== 'mosaic') {
            gestureTriggered = true;
            setPinchViewMode('mosaic');
        } else if (e.scale <= 0.84 && hubViewMode !== 'list') {
            gestureTriggered = true;
            setPinchViewMode('list');
        }
    }, { passive: false });

    window.addEventListener('gestureend', (e) => {
        if (!canPinchTrackList()) return;
        e.preventDefault();
        gestureTriggered = false;
    }, { passive: false });
})();

applyHubViewModeClass();
