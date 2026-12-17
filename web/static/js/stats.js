// ===== Listening Stats Tracking & Wrapped Card =====
function pauseListenSession() {
    if (listenSession.lastResumeAt !== null) {
        const delta = (performance.now() - listenSession.lastResumeAt) / 1000;
        if (delta > 0 && delta < 3600) {
            listenSession.accumSec += delta;
        }
        listenSession.lastResumeAt = null;
    }
}

function resumeListenSession() {
    if (!currentFileId) return;
    if (listenSession.fileId !== currentFileId) {
        listenSession = {
            fileId: currentFileId,
            accumSec: 0,
            lastResumeAt: performance.now(),
            duration: Number(audio.duration) || 0,
        };
    } else if (listenSession.lastResumeAt === null) {
        listenSession.lastResumeAt = performance.now();
        if (audio.duration) listenSession.duration = audio.duration;
    }
}

function flushListenSession(keepalive = false) {
    pauseListenSession();
    const { fileId, accumSec, duration } = listenSession;
    listenSession = { fileId: null, accumSec: 0, lastResumeAt: null, duration: 0 };
    if (!fileId || !initData) return;

    const minThreshold = duration > 0 && duration < 60 ? Math.max(10, duration * 0.5) : 30;
    if (accumSec < minThreshold) return;

    const track = allTracks.find(t => t.file_id === fileId);
    const payload = JSON.stringify({
        file_id: fileId,
        listened_sec: Math.round(accumSec),
        title: track ? (track.title || track.name || '') : '',
        performer: track ? (track.performer || '') : '',
    });

    fetch('/api/stats/play', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: payload,
        keepalive,
    }).catch(() => {});
}

function formatListeningDuration(totalSec) {
    const mins = Math.floor(totalSec / 60);
    if (mins < 1) return totalSec > 0 ? '< 1 min' : '0 min';
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hours === 0) return `${mins} min`;
    return remMins > 0 ? `${hours} h ${remMins} min` : `${hours} h`;
}

function renderStatsContent(data) {
    if (!data || data.total_plays === 0) {
        statsBody.innerHTML = `
            <div class="stats-empty">
                Listen to a few tracks (30+ seconds each),<br>and your personal stats will appear here
            </div>
        `;
        return;
    }

    const periodLabels = {
        all: 'All time',
        '30d': 'Last 30 days',
        '7d': 'Last 7 days',
    };

    const maxArtistPlays = data.top_artists.length > 0 ? Math.max(1, data.top_artists[0].plays) : 1;

    const artistsHtml = data.top_artists.length > 0
        ? `
            <div class="stats-card">
                <div class="stats-card-title">Top Artists</div>
                <div class="stats-artist-list">
                    ${data.top_artists.map((a, i) => {
                        const ratio = Math.max(0.12, Math.min(1, a.plays / maxArtistPlays));
                        return `
                            <div class="stats-artist-row clickable" data-stats-artist="${escapeHtml(a.performer)}">
                                <div class="stats-artist-head">
                                    <span class="stats-artist-name">${i + 1}. ${escapeHtml(a.performer)}</span>
                                    <span class="stats-artist-count">${a.plays} ${a.plays === 1 ? 'play' : 'plays'}</span>
                                </div>
                                <div class="stats-bar-track">
                                    <div class="stats-bar-fill" style="transform:scaleX(${ratio.toFixed(3)})"></div>
                                </div>
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        `
        : '';

    const noteFallbackSvg = '<svg class="ph-icon ph-duotone-always" width="19" height="19" viewBox="0 0 256 256" fill="none" stroke="currentColor" stroke-width="18" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle class="ph-tone" cx="180" cy="172" r="28" fill="currentColor" stroke="none"/><circle class="ph-tone" cx="52" cy="204" r="28" fill="currentColor" stroke="none"/><circle cx="180" cy="172" r="28"/><circle cx="52" cy="204" r="28"/><line x1="208" y1="80" x2="80" y2="112"/><polyline points="80 204 80 64 208 32 208 172"/></svg>';
    const tracksHtml = data.top_tracks.length > 0
        ? `
            <div class="stats-card">
                <div class="stats-card-title">Top Tracks</div>
                <div class="stats-track-list">
                    ${data.top_tracks.map((t, i) => `
                        <div class="stats-track-row ${t.in_library ? '' : 'unavailable'}" data-stats-fid="${escapeHtml(t.file_id)}" data-in-lib="${t.in_library ? '1' : '0'}">
                            <span class="stats-track-rank">${i + 1}</span>
                            <div class="stats-track-cover">
                                ${t.cover_url
                                    ? `<img src="${t.cover_url}&w=128" alt="" loading="lazy" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';"><span class="cover-fallback" style="display:none;">${noteFallbackSvg}</span>`
                                    : `<span class="cover-fallback">${noteFallbackSvg}</span>`}
                            </div>
                            <div class="stats-track-info">
                                <div class="stats-track-title">${escapeHtml(t.title)}</div>
                                <div class="stats-track-artist">${escapeHtml(t.performer)}</div>
                            </div>
                            <span class="stats-track-badge">×${t.plays}</span>
                        </div>
                    `).join('')}
                </div>
            </div>
        `
        : '';

    statsBody.innerHTML = `
        <div class="stats-hero">
            <svg class="stats-hero-wave" width="56" height="44" viewBox="0 0 56 44" fill="currentColor" aria-hidden="true">
                <rect x="0" y="14" width="7" height="16" rx="3.5"/>
                <rect x="12" y="6" width="7" height="32" rx="3.5"/>
                <rect x="24" y="0" width="7" height="44" rx="3.5"/>
                <rect x="36" y="8" width="7" height="28" rx="3.5"/>
                <rect x="48" y="15" width="7" height="14" rx="3.5"/>
            </svg>
            <div class="stats-hero-label">${periodLabels[data.period] || periodLabels.all}</div>
            <div class="stats-hero-value">${formatListeningDuration(data.total_seconds)}</div>
            <div class="stats-hero-metrics">
                <div class="stats-metric">
                    <span class="stats-metric-num">${data.total_plays}</span>
                    <span class="stats-metric-lbl">${data.total_plays === 1 ? 'play' : 'plays'}</span>
                </div>
                <div class="stats-metric-sep" aria-hidden="true"></div>
                <div class="stats-metric">
                    <span class="stats-metric-num">${data.unique_tracks}</span>
                    <span class="stats-metric-lbl">unique</span>
                </div>
            </div>
        </div>
        ${artistsHtml}
        ${tracksHtml}
    `;

    statsBody.querySelectorAll('.stats-artist-row[data-stats-artist]').forEach((row) => {
        row.addEventListener('click', () => {
            const name = row.dataset.statsArtist;
            if (name && typeof openArtistTopTracks === 'function') {
                openArtistTopTracks(name);
            }
        });
    });

    statsBody.querySelectorAll('.stats-track-row[data-in-lib="1"]').forEach((row) => {
        row.addEventListener('click', () => {
            const fid = row.dataset.statsFid;
            if (!fid) return;
            haptic('light');
            closeStats();
            playTrackById(fid, true);
            if (userSettings.autoOpenPlayer) openFullPlayer();
        });
    });
}

const statsCache = new Map();
let statsFetchSeq = 0;

async function fetchStatsPeriod(period) {
    const res = await fetch(`/api/stats?period=${encodeURIComponent(period)}`, {
        headers: authHeaders(),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    statsCache.set(period, { data, ts: Date.now() });
    return data;
}

async function loadAndRenderStats(period = statsPeriod, forceRefresh = false) {
    statsPeriod = period;
    const seq = ++statsFetchSeq;

    statsPeriodSegment.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.period === period);
    });

    const cached = !forceRefresh ? statsCache.get(period) : null;
    if (cached && (Date.now() - cached.ts) < 30000) {
        statsBody.classList.remove('loading');
        renderStatsContent(cached.data);
        return;
    }

    const hasContent = statsBody.children.length > 0 && !statsBody.querySelector('.stats-empty');
    let loadingDelayTimer = null;
    if (hasContent) {
        // Показываем приглушение только если запрос реально долгий (>180 мс), чтобы не было «блика»
        loadingDelayTimer = setTimeout(() => {
            if (seq === statsFetchSeq) statsBody.classList.add('loading');
        }, 180);
    } else {
        statsBody.innerHTML = `<div class="stats-empty">Loading stats...</div>`;
    }

    try {
        const data = await fetchStatsPeriod(period);
        if (loadingDelayTimer) clearTimeout(loadingDelayTimer);
        if (seq === statsFetchSeq && period === statsPeriod) {
            renderStatsContent(data);
            statsBody.classList.remove('loading');
        }
    } catch (e) {
        if (loadingDelayTimer) clearTimeout(loadingDelayTimer);
        if (seq === statsFetchSeq) {
            statsBody.classList.remove('loading');
            if (!hasContent) {
                statsBody.innerHTML = `<div class="stats-empty">Failed to load stats</div>`;
            }
        }
    }
}

function openStats() {
    if (isStatsOpen) return;
    isStatsOpen = true;
    statsCache.clear();
    statsSheet.style.transform = '';
    statsSheet.classList.remove('dragging');
    document.body.classList.add('settings-open');
    statsBackdrop.classList.add('open');
    statsBackdrop.setAttribute('aria-hidden', 'false');
    haptic('light');
    syncTelegramBackButton();
    loadAndRenderStats(statsPeriod, true);
    // Фоном сразу прогреваем остальные 2 периода, чтобы переключение вкладок было мгновенным (0 мс) без блика
    ['all', '30d', '7d'].forEach((p) => {
        if (p !== statsPeriod) {
            fetchStatsPeriod(p).catch(() => {});
        }
    });
}

function closeStats() {
    if (!isStatsOpen) return;
    isStatsOpen = false;
    statsSheet.style.transform = '';
    statsSheet.classList.remove('dragging');
    statsBackdrop.classList.remove('open');
    statsBackdrop.setAttribute('aria-hidden', 'true');
    if (!isSettingsOpen && !isPlModalOpen && !isAddTracksModalOpen && !isPlActionsOpen && !isTrackPlaylistsModalOpen && !isTrackActionsOpen) {
        document.body.classList.remove('settings-open');
    }
    syncTelegramBackButton();
}

statsBtn.addEventListener('click', openStats);
statsCloseBtn.addEventListener('click', closeStats);
statsBackdrop.addEventListener('click', (e) => {
    if (e.target === statsBackdrop) closeStats();
});
statsPeriodSegment.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    haptic('light');
    loadAndRenderStats(btn.dataset.period || 'all');
});

// 60fps swipe-down gesture to close stats sheet (mobile touch + PC touchpad at top)
let statsSwipeStartY = 0;
let statsSwipeStartTime = 0;
let statsSwipeDeltaY = 0;
let statsSwipeActive = false;
let statsSwipeDragging = false;
let statsSwipeRafId = null;

function renderStatsSwipeFrame() {
    statsSwipeRafId = null;
    if (!statsSwipeDragging) return;
    const dy = Math.max(0, statsSwipeDeltaY);
    statsSheet.style.transform = `translate3d(0, ${dy}px, 0)`;
}

statsSheet.addEventListener('touchstart', (e) => {
    if (!isStatsOpen || e.touches.length !== 1) return;
    if (statsSheet.scrollTop > 0) return;
    statsSwipeStartY = e.touches[0].clientY;
    statsSwipeStartTime = Date.now();
    statsSwipeDeltaY = 0;
    statsSwipeActive = true;
    statsSwipeDragging = false;
}, { passive: true });

statsSheet.addEventListener('touchmove', (e) => {
    if (!statsSwipeActive) return;
    const dy = e.touches[0].clientY - statsSwipeStartY;
    if (!statsSwipeDragging) {
        if (dy < 8) {
            if (dy < -8) statsSwipeActive = false;
            return;
        }
        if (statsSheet.scrollTop > 0) {
            statsSwipeActive = false;
            return;
        }
        statsSwipeDragging = true;
        statsSheet.classList.add('dragging');
    }
    if (e.cancelable) e.preventDefault();
    statsSwipeDeltaY = Math.max(0, dy);
    if (statsSwipeRafId === null) {
        statsSwipeRafId = requestAnimationFrame(renderStatsSwipeFrame);
    }
}, { passive: false });

function endStatsSwipe() {
    if (!statsSwipeActive) return;
    statsSwipeActive = false;
    if (statsSwipeRafId !== null) {
        cancelAnimationFrame(statsSwipeRafId);
        statsSwipeRafId = null;
    }
    if (!statsSwipeDragging) return;
    statsSwipeDragging = false;
    statsSheet.classList.remove('dragging');
    const elapsed = Math.max(1, Date.now() - statsSwipeStartTime);
    const vy = statsSwipeDeltaY / elapsed;
    if (statsSwipeDeltaY > 85 || vy > 0.5) {
        haptic('light');
        closeStats();
    } else {
        statsSheet.style.transform = '';
    }
}

statsSheet.addEventListener('touchend', endStatsSwipe);
statsSheet.addEventListener('touchcancel', endStatsSwipe);

// Two-finger touchpad vertical swipe on PC to close stats sheet (same behavior as settings)
let statsWheelAccumY = 0;
let statsWheelResetTimer = null;
let statsLastScrollAt = 0;

statsSheet.addEventListener('scroll', () => {
    statsLastScrollAt = Date.now();
    statsWheelAccumY = 0;
}, { passive: true });

statsBackdrop.addEventListener('wheel', (e) => {
    if (!isStatsOpen || e.ctrlKey) return;
    const insideSheet = Boolean(e.target.closest('#statsSheet'));
    if (!insideSheet && e.cancelable) e.preventDefault();

    const absX = Math.abs(e.deltaX);
    const absY = Math.abs(e.deltaY);
    if (absY < 4 || absY <= absX * 1.35) return;

    const { isTouchpad, isDown } = getWheelGesture(e);
    const onHeaderOrHandle = Boolean(e.target.closest('.settings-header, .settings-handle'));
    const canScroll = statsSheet.scrollHeight > statsSheet.clientHeight + 2;
    const atEdge = isTouchpad
        ? (statsSheet.scrollTop <= 1)
        : (statsSheet.scrollTop + statsSheet.clientHeight >= statsSheet.scrollHeight - 2);

    // Закрываем свайпом ВНИЗ на тачпаде или колёсиком ВНИЗ на мышке
    if (!isDown) {
        statsWheelAccumY = 0;
        return;
    }
    if (insideSheet && !onHeaderOrHandle && canScroll && (!atEdge || (Date.now() - statsLastScrollAt) < 380)) {
        statsWheelAccumY = 0;
        return;
    }

    if (e.cancelable) e.preventDefault();

    if (statsWheelResetTimer) clearTimeout(statsWheelResetTimer);
    statsWheelResetTimer = setTimeout(() => {
        statsWheelAccumY = 0;
        wheelLocked = false;
        statsWheelResetTimer = null;
    }, 200);

    if (wheelLocked) {
        if (Date.now() - wheelLockedAt < 560) return;
        wheelLocked = false;
        statsWheelAccumY = 0;
    }

    statsWheelAccumY += e.deltaY;
    if (Math.abs(statsWheelAccumY) < 130) return;

    statsWheelAccumY = 0;
    wheelLocked = true;
    wheelLockedAt = Date.now();
    suppressTouchpadMomentum(550);
    haptic('light');
    closeStats();
}, { passive: false });

bindMouseSheetDrag(statsSheet, () => isStatsOpen, closeStats);

function hideLayerInstantly(el) {
    el.style.transition = 'none';
    el.classList.remove('visible');
    void el.offsetWidth;
    el.style.transition = '';
}

