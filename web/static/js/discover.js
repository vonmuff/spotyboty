// ===== In-App Music Search & Download (Live Progress via Elixir UserChannel) =====
const discoverBtn = document.getElementById('discoverBtn');
const discoverBackdrop = document.getElementById('discoverBackdrop');
const discoverSheet = document.getElementById('discoverSheet');
const discoverCloseBtn = document.getElementById('discoverCloseBtn');
const discoverInput = document.getElementById('discoverInput');
const discoverClearBtn = document.getElementById('discoverClearBtn');
const discoverTargetHint = document.getElementById('discoverTargetHint');
const discoverResults = document.getElementById('discoverResults');
const discoverVibeBar = document.getElementById('discoverVibeBar');
const discoverRecRefreshBtn = document.getElementById('discoverRecRefreshBtn');
const downloadBanner = document.getElementById('downloadBanner');
const downloadBannerFill = document.getElementById('downloadBannerFill');
const downloadBannerPct = document.getElementById('downloadBannerPct');

let isDiscoverOpen = false;
let discoverDebounceTimer = null;
let discoverSearchSeq = 0;
let discoverItems = [];
let discoverCollection = null;
let discoverArtistMeta = null;
let discoverActiveVibe = 'for_you';
let discoverIsShowingRecs = false;
// url -> { jobId, status: 'queued'|'running'|'done'|'error', stage, text, fileId, title, performer, pct }
const discoverJobStates = new Map();
let discoverPollTimer = null;
let downloadBannerHideTimer = null;
let dlBannerRafId = null;
let dlBannerLastTs = 0;
let dlVisualPct = 0;
let dlTargetPct = 0;
let dlCeilingPct = 0;
let dlBannerMode = 'idle'; // 'idle' | 'active' | 'done' | 'error'

function getDownloadStageRange(stage, status, explicitPct = null) {
    if (status === 'done' || status === 'error') return { floor: 100, ceil: 100 };
    if (typeof explicitPct === 'number' && Number.isFinite(explicitPct)) {
        const floor = Math.max(2, Math.min(98, explicitPct));
        const ceil = Math.min(98, floor + Math.max(3, Math.min(12, (100 - floor) * 0.35)));
        return { floor, ceil };
    }
    if (stage === 'uploading') return { floor: 80, ceil: 96 };
    if (stage === 'downloading') return { floor: 46, ceil: 78 };
    if (stage === 'searching') return { floor: 20, ceil: 44 };
    return { floor: 6, ceil: 18 };
}

function stopDownloadBannerAnim() {
    if (dlBannerRafId !== null) {
        cancelAnimationFrame(dlBannerRafId);
        dlBannerRafId = null;
    }
    dlBannerLastTs = 0;
}

function applyDownloadBannerVisual(pct, isError = false) {
    const clamped = Math.max(0, Math.min(100, pct));
    if (downloadBannerFill) downloadBannerFill.style.width = `${clamped.toFixed(2)}%`;
    if (downloadBannerPct) {
        downloadBannerPct.textContent = isError ? '!' : `${Math.round(clamped)}%`;
    }
}

function tickDownloadBanner(ts) {
    dlBannerRafId = null;
    if (dlBannerMode === 'idle') return;

    const dt = dlBannerLastTs ? Math.min(0.05, (ts - dlBannerLastTs) / 1000) : 0.016;
    dlBannerLastTs = ts;

    if (dlBannerMode === 'done' || dlBannerMode === 'error') {
        const diff = 100 - dlVisualPct;
        if (diff < 0.35) {
            dlVisualPct = 100;
            applyDownloadBannerVisual(100, dlBannerMode === 'error');
            return;
        }
        dlVisualPct += diff * Math.min(1, dt * 14);
        applyDownloadBannerVisual(dlVisualPct, dlBannerMode === 'error');
        dlBannerRafId = requestAnimationFrame(tickDownloadBanner);
        return;
    }

    // Active download: fast ease toward real stage floor, then gentle asymptotic trickle toward stage ceiling
    if (dlVisualPct < dlTargetPct) {
        dlVisualPct += (dlTargetPct - dlVisualPct) * Math.min(1, dt * 7.5);
        if (dlTargetPct - dlVisualPct < 0.15) dlVisualPct = dlTargetPct;
    } else if (dlVisualPct < dlCeilingPct) {
        const remaining = dlCeilingPct - dlVisualPct;
        dlVisualPct += Math.max(0.25, remaining * 0.42) * dt;
        if (dlVisualPct > dlCeilingPct) dlVisualPct = dlCeilingPct;
    }

    applyDownloadBannerVisual(dlVisualPct, false);
    dlBannerRafId = requestAnimationFrame(tickDownloadBanner);
}

function startDownloadBannerAnim() {
    if (dlBannerRafId === null) {
        dlBannerLastTs = 0;
        dlBannerRafId = requestAnimationFrame(tickDownloadBanner);
    }
}

function renderDownloadBanner(completedEntry = null) {
    if (!downloadBanner) return;

    const activeEntries = [];
    for (const st of discoverJobStates.values()) {
        if (st.status === 'queued' || st.status === 'running') {
            activeEntries.push(st);
        }
    }

    if (activeEntries.length > 0) {
        if (downloadBannerHideTimer) {
            clearTimeout(downloadBannerHideTimer);
            downloadBannerHideTimer = null;
        }
        const wasIdle = dlBannerMode !== 'active';
        let floorSum = 0;
        let ceilSum = 0;
        for (const st of activeEntries) {
            const range = getDownloadStageRange(st.stage, st.status, st.pct);
            floorSum += range.floor;
            ceilSum += range.ceil;
        }
        const avgFloor = floorSum / activeEntries.length;
        const avgCeil = ceilSum / activeEntries.length;

        if (wasIdle) {
            dlVisualPct = Math.min(avgFloor, 4);
        }
        dlTargetPct = Math.max(dlTargetPct, avgFloor);
        dlCeilingPct = Math.max(dlTargetPct, avgCeil);
        dlBannerMode = 'active';

        downloadBanner.classList.add('visible', 'is-active');
        downloadBanner.classList.remove('is-done', 'is-error');
        applyDownloadBannerVisual(dlVisualPct, false);
        startDownloadBannerAnim();
        return;
    }

    if (completedEntry && !isDiscoverOpen) {
        if (downloadBannerHideTimer) clearTimeout(downloadBannerHideTimer);
        const isErr = completedEntry.status === 'error';
        dlBannerMode = isErr ? 'error' : 'done';
        dlTargetPct = 100;
        dlCeilingPct = 100;

        downloadBanner.classList.add('visible');
        downloadBanner.classList.remove('is-active');
        downloadBanner.classList.toggle('is-done', !isErr);
        downloadBanner.classList.toggle('is-error', isErr);
        startDownloadBannerAnim();

        downloadBannerHideTimer = setTimeout(() => {
            downloadBannerHideTimer = null;
            stopDownloadBannerAnim();
            dlBannerMode = 'idle';
            dlVisualPct = 0;
            dlTargetPct = 0;
            dlCeilingPct = 0;
            downloadBanner.classList.remove('visible', 'is-active', 'is-done', 'is-error');
        }, isErr ? 2200 : 1200);
        return;
    }

    if (!downloadBannerHideTimer) {
        stopDownloadBannerAnim();
        dlBannerMode = 'idle';
        dlVisualPct = 0;
        dlTargetPct = 0;
        dlCeilingPct = 0;
        downloadBanner.classList.remove('visible', 'is-active', 'is-done', 'is-error');
    }
}

function updateDiscoverTargetHint() {
    if (!discoverTargetHint) return;
    const activePl = typeof getActiveCustomPlaylist === 'function' ? getActiveCustomPlaylist() : null;
    if (activePl) {
        discoverTargetHint.textContent = `Tracks will be added to "${activePl.emoji || '🎧'} ${activePl.name}" and "All"`;
        discoverTargetHint.style.display = 'block';
    } else {
        discoverTargetHint.style.display = 'none';
    }
}

function resetDiscoverSearchState() {
    if (discoverDebounceTimer) {
        clearTimeout(discoverDebounceTimer);
        discoverDebounceTimer = null;
    }
    discoverSearchSeq++;
    discoverItems = [];
    discoverCollection = null;
    discoverArtistMeta = null;
    if (discoverInput) discoverInput.value = '';
    if (discoverClearBtn) discoverClearBtn.style.display = 'none';
    renderDiscoverResults();
}

function openDiscoverModal() {
    if (!discoverBackdrop || isDiscoverOpen) return;
    isDiscoverOpen = true;
    resetDiscoverSearchState();
    updateDiscoverTargetHint();
    if (discoverSheet) {
        discoverSheet.style.transform = '';
        discoverSheet.classList.remove('dragging');
    }
    document.body.classList.add('settings-open');
    discoverBackdrop.classList.add('open');
    discoverBackdrop.setAttribute('aria-hidden', 'false');
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }
    haptic('light');
    if (typeof syncTelegramBackButton === 'function') syncTelegramBackButton();
    loadDiscoverRecommendations(discoverActiveVibe, false);
}

function closeDiscoverModal() {
    if (!discoverBackdrop || !isDiscoverOpen) return;
    isDiscoverOpen = false;
    if (discoverSheet) {
        discoverSheet.style.transform = '';
        discoverSheet.classList.remove('dragging');
    }
    discoverBackdrop.classList.remove('open');
    discoverBackdrop.setAttribute('aria-hidden', 'true');
    if (!isSettingsOpen && !isStatsOpen && !isPlModalOpen && !isAddTracksModalOpen && !isRoomModalOpen) {
        document.body.classList.remove('settings-open');
    }
    if (discoverInput) discoverInput.blur();
    resetDiscoverSearchState();
    renderDownloadBanner();
    if (typeof syncTelegramBackButton === 'function') syncTelegramBackButton();
}

function getDiscoverButtonMeta(item) {
    const job = discoverJobStates.get(item.url);
    if (job) {
        if (job.status === 'done') {
            return { label: '▶ Play', cls: 'done', disabled: false, fileId: job.fileId || item.file_id };
        }
        if (job.status === 'queued' || job.status === 'running') {
            return { label: job.text || '⬇️ Downloading...', cls: 'busy', disabled: true, fileId: null };
        }
        if (job.status === 'error') {
            return { label: '↻ Retry', cls: 'error', disabled: false, fileId: null };
        }
    }
    if (item.in_playlist && item.file_id) {
        return { label: '▶ Play', cls: 'done', disabled: false, fileId: item.file_id };
    }
    if (item.cached) {
        return { label: 'Add', cls: 'cached', disabled: false, fileId: item.file_id };
    }
    return { label: 'Download', cls: '', disabled: false, fileId: null };
}

async function startCollectionImport(mode, targetPlaylistId = null) {
    if (!discoverCollection || !discoverItems.length) return;
    if (typeof isOfflineMode !== 'undefined' && isOfflineMode) return;
    haptic('medium');

    const title = discoverCollection.title || 'Spotify Playlist';
    const tracksPayload = discoverItems.map((it) => ({
        url: it.url,
        title: it.title,
        performer: it.performer,
        duration_sec: it.duration_sec || 0,
        cover_url: it.cover_url || '',
        thumb_url: it.thumb_url || '',
        isrc: it.isrc || null,
        album: it.album || null,
    }));

    const btns = discoverResults ? discoverResults.querySelectorAll('.discover-col-btn') : [];
    btns.forEach((b) => { b.disabled = true; });

    try {
        const res = await fetch('/api/discover/import_collection', {
            method: 'POST',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({
                title,
                mode,
                playlist_id: targetPlaylistId,
                tracks: tracksPayload,
            }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            btns.forEach((b) => { b.disabled = false; });
            if (data.error && tg.showAlert) tg.showAlert(data.error);
            return;
        }

        const jobId = data.job_id;
        const jobKey = `collection:${jobId}`;
        discoverJobStates.set(jobKey, {
            jobId,
            status: 'running',
            stage: 'running',
            pct: 2,
            text: 'Loading...',
            title,
            performer: '',
        });

        closeDiscoverModal();
        renderDownloadBanner();
        scheduleDiscoverStatusPoll();

        if (typeof refreshPlaylistSilently === 'function') {
            await refreshPlaylistSilently(null, true);
            if (data.playlist_id && typeof selectPlaylistTab === 'function') {
                selectPlaylistTab(data.playlist_id, false);
            }
        }
    } catch (e) {
        btns.forEach((b) => { b.disabled = false; });
    }
}

function renderDiscoverResults() {
    if (!discoverResults) return;
    if (!discoverItems.length) {
        const q = (discoverInput?.value || '').trim();
        discoverResults.innerHTML = q.length >= 2
            ? '<div class="discover-empty">Nothing found. Try another query or paste a direct link.</div>'
            : '<div class="discover-empty">Enter a track or artist name, or paste a Spotify / YouTube / SoundCloud link</div>';
        return;
    }

    discoverResults.innerHTML = '';

    if (discoverArtistMeta) {
        const artCard = document.createElement('div');
        artCard.className = 'discover-artist-card discover-card-enter';
        const fansNum = Number(discoverArtistMeta.fans || 0);
        const fansText = fansNum >= 1000000
            ? `${(fansNum / 1000000).toFixed(1)}M fans`
            : (fansNum >= 1000 ? `${Math.round(fansNum / 1000)}K fans` : '');
        const subText = `Top ${discoverItems.length} tracks${fansText ? ' · ' + fansText : ''}`;
        const picHtml = discoverArtistMeta.picture
            ? `<img class="discover-artist-avatar" src="${escapeHtml(discoverArtistMeta.picture)}" alt="" loading="eager">`
            : `<span class="discover-artist-avatar discover-artist-avatar-fb">${escapeHtml((discoverArtistMeta.name || 'A').charAt(0).toUpperCase())}</span>`;
        artCard.innerHTML = `
            ${picHtml}
            <div class="discover-artist-info">
                <div class="discover-artist-name">${escapeHtml(discoverArtistMeta.name || '')}</div>
                <div class="discover-artist-sub">${escapeHtml(subText)}</div>
            </div>
            <button type="button" class="discover-artist-back" aria-label="Back to picks">Picks</button>
        `;
        const backBtn = artCard.querySelector('.discover-artist-back');
        if (backBtn) {
            backBtn.addEventListener('click', () => {
                haptic('light');
                discoverArtistMeta = null;
                loadDiscoverRecommendations(discoverActiveVibe, false);
            });
        }
        discoverResults.appendChild(artCard);
    }

    if (discoverCollection) {
        const colCard = document.createElement('div');
        colCard.className = 'discover-collection-card discover-card-enter';
        const kindLabel = discoverCollection.type === 'album' ? 'Album' : 'Playlist';
        const loaded = discoverCollection.loaded_tracks || discoverItems.length;
        const batchSize = discoverCollection.batch_size || 25;
        const totalTxt = discoverCollection.total_tracks > loaded
            ? `${loaded} of ${discoverCollection.total_tracks} available`
            : `${loaded} ${loaded === 1 ? 'track' : 'tracks'}`;
        const cachedTxt = discoverCollection.cached_count > 0 ? ` · ${discoverCollection.cached_count} cached` : '';
        const embedTxt = discoverCollection.source === 'embed' && discoverCollection.total_tracks >= 100
            ? ' · max 100 (Embed)'
            : '';

        const hasExistingPl = Boolean(discoverCollection.existing_playlist_id);
        const existingMissing = typeof discoverCollection.existing_playlist_missing_count === 'number'
            ? discoverCollection.existing_playlist_missing_count
            : loaded;
        const missingAll = typeof discoverCollection.missing_all_count === 'number'
            ? discoverCollection.missing_all_count
            : loaded;

        let primaryMode = 'new_playlist';
        let primaryPlId = '';
        let primaryLabel = loaded > batchSize
            ? `New playlist (+${batchSize} of ${loaded})`
            : 'New playlist';
        let primaryDisabled = false;

        if (hasExistingPl) {
            primaryMode = 'existing_playlist';
            primaryPlId = String(discoverCollection.existing_playlist_id);
            if (existingMissing <= 0) {
                primaryLabel = 'All tracks already in playlist';
                primaryDisabled = true;
            } else {
                const take = Math.min(batchSize, existingMissing);
                primaryLabel = existingMissing > batchSize
                    ? `Download +${take} of ${existingMissing}`
                    : `Download +${take} to playlist`;
            }
        }

        let allLabel = 'Add to "All" only';
        let allDisabled = false;
        if (missingAll <= 0) {
            allLabel = 'Already in "All"';
            allDisabled = true;
        } else if (missingAll > batchSize) {
            allLabel = `To "All" (+${batchSize} of ${missingAll})`;
        } else if (missingAll < loaded) {
            allLabel = `Download to "All" (+${missingAll})`;
        }

        colCard.innerHTML = `
            <div class="discover-col-head">
                ${discoverCollection.cover_url ? `<img class="discover-col-cover" src="${escapeHtml(discoverCollection.cover_url)}" alt="">` : ''}
                <div class="discover-col-meta">
                    <div class="discover-col-kicker">${kindLabel} Spotify</div>
                    <div class="discover-col-title">${escapeHtml(discoverCollection.title || 'Playlist')}</div>
                    <div class="discover-col-sub">${escapeHtml(totalTxt)}${escapeHtml(cachedTxt)}${escapeHtml(embedTxt)}</div>
                </div>
            </div>
            <div class="discover-col-actions">
                <button class="discover-col-btn primary" type="button" data-col-mode="${primaryMode}" data-pl-id="${primaryPlId}"${primaryDisabled ? ' disabled' : ''}>${escapeHtml(primaryLabel)}</button>
                <button class="discover-col-btn" type="button" data-col-mode="all"${allDisabled ? ' disabled' : ''}>${escapeHtml(allLabel)}</button>
            </div>
        `;
        colCard.querySelectorAll('.discover-col-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const plId = btn.dataset.plId ? Number(btn.dataset.plId) : null;
                startCollectionImport(btn.dataset.colMode || 'all', plId);
            });
        });
        discoverResults.appendChild(colCard);
    }
    discoverItems.forEach((item, idx) => {
        const card = document.createElement('div');
        card.className = 'discover-card discover-card-enter';
        card.style.animationDelay = `${Math.min(idx, 8) * 28}ms`;
        card.dataset.url = item.url;

        const img = document.createElement('img');
        img.className = 'discover-cover';
        img.src = item.thumb_url || item.cover_url || '';
        img.alt = '';
        img.loading = 'lazy';
        img.onerror = () => { img.style.visibility = 'hidden'; };

        const info = document.createElement('div');
        info.className = 'discover-info';
        const durPart = item.duration ? ` · ${item.duration}` : '';
        const cacheTag = item.cached ? ' · cached' : '';
        const reasonHtml = item.reason
            ? `<div class="discover-reason">${escapeHtml(item.reason)}</div>`
            : '';
        info.innerHTML = `
            <div class="discover-title">${escapeHtml(item.title || 'Untitled')}</div>
            <div class="discover-sub">${escapeHtml(item.performer || 'Spotify')}${escapeHtml(durPart)}${cacheTag}</div>
            ${reasonHtml}
        `;

        const meta = getDiscoverButtonMeta(item);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `discover-action-btn ${meta.cls}`.trim();
        btn.textContent = meta.label;
        btn.disabled = meta.disabled;
        btn.addEventListener('click', () => handleDiscoverAction(item));

        card.appendChild(img);
        card.appendChild(info);
        card.appendChild(btn);
        discoverResults.appendChild(card);
    });
}

function updateDiscoverCardByUrl(url) {
    if (!discoverResults) return;
    const item = discoverItems.find((x) => x.url === url);
    if (!item) return;
    const card = Array.from(discoverResults.children).find((el) => el.dataset && el.dataset.url === url);
    if (!card) return;
    const btn = card.querySelector('.discover-action-btn');
    if (!btn) return;
    const meta = getDiscoverButtonMeta(item);
    btn.className = `discover-action-btn ${meta.cls}`.trim();
    btn.textContent = meta.label;
    btn.disabled = meta.disabled;
}

function scheduleDiscoverStatusPoll() {
    if (discoverPollTimer) return;
    discoverPollTimer = setInterval(async () => {
        const pending = [];
        for (const [url, st] of discoverJobStates.entries()) {
            if ((st.status === 'queued' || st.status === 'running') && st.jobId) {
                pending.push([url, st.jobId]);
            }
        }
        if (pending.length === 0) {
            clearInterval(discoverPollTimer);
            discoverPollTimer = null;
            return;
        }
        for (const [url, jobId] of pending) {
            try {
                const res = await fetch(`/api/discover/status?job_id=${encodeURIComponent(jobId)}`, {
                    headers: authHeaders(),
                    credentials: 'same-origin',
                });
                if (!res.ok) continue;
                const data = await res.json();
                const prev = discoverJobStates.get(url) || {};
                if (data.status === 'done') {
                    const entry = { ...prev, jobId, status: 'done', stage: 'done', pct: 100, text: 'Done', fileId: data.file_id };
                    discoverJobStates.set(url, entry);
                    updateDiscoverCardByUrl(url);
                    renderDownloadBanner(entry);
                    if (typeof refreshPlaylistSilently === 'function') {
                        refreshPlaylistSilently(data.file_id || null, true);
                    }
                } else if (data.status === 'error') {
                    const entry = { ...prev, jobId, status: 'error', stage: 'error', text: data.error || 'Error' };
                    discoverJobStates.set(url, entry);
                    updateDiscoverCardByUrl(url);
                    renderDownloadBanner(entry);
                } else if (data.text || typeof data.pct === 'number') {
                    discoverJobStates.set(url, {
                        ...prev,
                        jobId,
                        status: 'running',
                        stage: data.stage || prev.stage,
                        pct: typeof data.pct === 'number' ? data.pct : prev.pct,
                        text: data.text || prev.text,
                    });
                    updateDiscoverCardByUrl(url);
                    renderDownloadBanner();
                }
            } catch (e) {}
        }
    }, 3000);
}

async function handleDiscoverAction(item) {
    const meta = getDiscoverButtonMeta(item);
    if (meta.cls === 'done' && meta.fileId) {
        haptic('light');
        closeDiscoverModal();
        if (typeof refreshPlaylistSilently === 'function' && !allTracks.some((t) => t.file_id === meta.fileId)) {
            await refreshPlaylistSilently(meta.fileId, true);
        }
        if (typeof playTrackById === 'function') {
            playTrackById(meta.fileId, true);
        }
        return;
    }

    if (typeof isOfflineMode !== 'undefined' && isOfflineMode) return;
    haptic('light');

    discoverJobStates.set(item.url, {
        jobId: null,
        status: 'running',
        stage: 'queued',
        text: item.cached ? 'Adding...' : 'Queued...',
        title: item.title,
        performer: item.performer,
    });
    updateDiscoverCardByUrl(item.url);
    renderDownloadBanner();

    const activePl = typeof getActiveCustomPlaylist === 'function' ? getActiveCustomPlaylist() : null;

    try {
        const res = await fetch('/api/discover/download', {
            method: 'POST',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({
                url: item.url,
                title: item.title,
                performer: item.performer,
                source: item.source,
                duration_sec: item.duration_sec || 0,
                cover_url: item.cover_url || '',
                thumb_url: item.thumb_url || '',
                isrc: item.isrc || null,
                album: item.album || null,
                playlist_id: activePl ? activePl.id : null,
            }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            const entry = { jobId: null, status: 'error', stage: 'error', text: data.error || 'Error', title: item.title, performer: item.performer };
            discoverJobStates.set(item.url, entry);
            updateDiscoverCardByUrl(item.url);
            renderDownloadBanner(entry);
            return;
        }
        if (data.status === 'done') {
            item.in_playlist = true;
            item.file_id = data.file_id;
            const entry = { jobId: null, status: 'done', stage: 'done', text: 'Done', fileId: data.file_id, title: item.title, performer: item.performer };
            discoverJobStates.set(item.url, entry);
            updateDiscoverCardByUrl(item.url);
            renderDownloadBanner(entry);
            haptic('medium');
            if (typeof refreshPlaylistSilently === 'function') {
                refreshPlaylistSilently(data.file_id || null, true);
            }
        } else if (data.job_id) {
            discoverJobStates.set(item.url, { jobId: data.job_id, status: 'queued', stage: 'queued', text: 'Queued...', title: item.title, performer: item.performer });
            updateDiscoverCardByUrl(item.url);
            renderDownloadBanner();
            scheduleDiscoverStatusPoll();
        }
    } catch (e) {
        const entry = { jobId: null, status: 'error', stage: 'error', text: 'Network error', title: item.title, performer: item.performer };
        discoverJobStates.set(item.url, entry);
        updateDiscoverCardByUrl(item.url);
        renderDownloadBanner(entry);
    }
}

function syncDiscoverVibeBarVisibility() {
    if (!discoverVibeBar) return;
    const hasQuery = ((discoverInput?.value || '').trim().length >= 2);
    discoverVibeBar.style.display = (hasQuery || discoverArtistMeta) ? 'none' : 'flex';
    discoverVibeBar.querySelectorAll('[data-vibe]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.vibe === discoverActiveVibe);
    });
}

async function openArtistTopTracks(artistName) {
    const cleanName = String(artistName || '').trim();
    if (!cleanName || cleanName === '—' || cleanName.toLowerCase() === 'spotify') return;

    if (typeof isFullPlayerOpen !== 'undefined' && isFullPlayerOpen && typeof closeFullPlayer === 'function') {
        closeFullPlayer();
    }
    if (typeof isStatsOpen !== 'undefined' && isStatsOpen && typeof closeStats === 'function') {
        closeStats();
    }

    if (!isDiscoverOpen && discoverBackdrop) {
        isDiscoverOpen = true;
        updateDiscoverTargetHint();
        if (discoverSheet) {
            discoverSheet.style.transform = '';
            discoverSheet.classList.remove('dragging');
        }
        document.body.classList.add('settings-open');
        discoverBackdrop.classList.add('open');
        discoverBackdrop.setAttribute('aria-hidden', 'false');
        if (typeof syncTelegramBackButton === 'function') syncTelegramBackButton();
    }

    if (discoverDebounceTimer) {
        clearTimeout(discoverDebounceTimer);
        discoverDebounceTimer = null;
    }
    if (discoverInput) discoverInput.value = '';
    if (discoverClearBtn) discoverClearBtn.style.display = 'none';

    discoverIsShowingRecs = false;
    discoverCollection = null;
    discoverArtistMeta = { name: cleanName, picture: '', fans: 0 };
    syncDiscoverVibeBarVisibility();
    haptic('light');

    const seq = ++discoverSearchSeq;
    if (discoverResults) {
        discoverResults.innerHTML = `<div class="discover-empty">Loading top tracks for ${escapeHtml(cleanName)}...</div>`;
    }

    try {
        const res = await fetch(`/api/discover/artist_top?name=${encodeURIComponent(cleanName)}`, {
            headers: authHeaders(),
            credentials: 'same-origin',
        });
        if (seq !== discoverSearchSeq) return;
        if (!res.ok) {
            discoverItems = [];
            discoverArtistMeta = null;
            discoverResults.innerHTML = '<div class="discover-empty">Could not load artist top tracks.</div>';
            return;
        }
        const data = await res.json();
        if (seq !== discoverSearchSeq) return;
        if (data.error) {
            discoverItems = [];
            discoverArtistMeta = null;
            discoverResults.innerHTML = `<div class="discover-empty">${escapeHtml(data.error)}</div>`;
            return;
        }
        discoverArtistMeta = data.artist || { name: cleanName, picture: '', fans: 0 };
        discoverItems = Array.isArray(data.results) ? data.results : [];
        if (!discoverItems.length) {
            discoverResults.innerHTML = `<div class="discover-empty">No top tracks found for ${escapeHtml(cleanName)}.</div>`;
            return;
        }
        for (const item of discoverItems) {
            if (item.active_job_id && !discoverJobStates.has(item.url)) {
                discoverJobStates.set(item.url, { jobId: item.active_job_id, status: 'running', text: '⬇️ Downloading...' });
                scheduleDiscoverStatusPoll();
            }
        }
        renderDiscoverResults();
    } catch (e) {
        if (seq !== discoverSearchSeq) return;
        discoverItems = [];
        discoverArtistMeta = null;
        if (discoverResults) {
            discoverResults.innerHTML = '<div class="discover-empty">Cannot connect to server.</div>';
        }
    }
}

async function loadDiscoverRecommendations(vibe = discoverActiveVibe, refresh = false) {
    discoverActiveVibe = vibe || 'for_you';
    discoverIsShowingRecs = true;
    discoverCollection = null;
    discoverArtistMeta = null;
    syncDiscoverVibeBarVisibility();

    const seq = ++discoverSearchSeq;
    if (discoverRecRefreshBtn && refresh) {
        discoverRecRefreshBtn.classList.add('spinning');
    }
    if (discoverResults) {
        discoverResults.innerHTML = '<div class="discover-empty">Building picks for you...</div>';
    }

    try {
        const qs = new URLSearchParams({ vibe: discoverActiveVibe });
        if (refresh) qs.set('refresh', '1');
        const res = await fetch(`/api/discover/recommend?${qs.toString()}`, {
            headers: authHeaders(),
            credentials: 'same-origin',
        });
        if (seq !== discoverSearchSeq) return;
        if (!res.ok) {
            discoverItems = [];
            renderDiscoverResults();
            return;
        }
        const data = await res.json();
        if (seq !== discoverSearchSeq) return;
        discoverItems = Array.isArray(data.results) ? data.results : [];
        if (!discoverItems.length) {
            if (discoverResults) {
                discoverResults.innerHTML = '<div class="discover-empty">Add a few tracks first to unlock personalized picks, or search above.</div>';
            }
            return;
        }
        for (const item of discoverItems) {
            if (item.active_job_id && !discoverJobStates.has(item.url)) {
                discoverJobStates.set(item.url, { jobId: item.active_job_id, status: 'running', text: '⬇️ Downloading...' });
                scheduleDiscoverStatusPoll();
            }
        }
        renderDiscoverResults();
    } catch (e) {
        if (seq !== discoverSearchSeq) return;
        discoverItems = [];
        renderDiscoverResults();
    } finally {
        if (discoverRecRefreshBtn) discoverRecRefreshBtn.classList.remove('spinning');
    }
}

async function runDiscoverSearch(rawQuery) {
    const q = (rawQuery || '').trim();
    if (discoverClearBtn) discoverClearBtn.style.display = q ? 'inline-flex' : 'none';
    if (q.length >= 2) discoverArtistMeta = null;
    syncDiscoverVibeBarVisibility();
    if (q.length < 2) {
        discoverItems = [];
        loadDiscoverRecommendations(discoverActiveVibe, false);
        return;
    }
    discoverIsShowingRecs = false;

    const seq = ++discoverSearchSeq;
    if (discoverResults) {
        discoverResults.innerHTML = '<div class="discover-empty">Searching...</div>';
    }

    try {
        const res = await fetch(`/api/discover/search?q=${encodeURIComponent(q)}`, {
            headers: authHeaders(),
            credentials: 'same-origin',
        });
        if (seq !== discoverSearchSeq) return;
        if (!res.ok) {
            discoverResults.innerHTML = '<div class="discover-empty">Search failed. Please try again.</div>';
            return;
        }
        const data = await res.json();
        if (seq !== discoverSearchSeq) return;
        if (data.error) {
            discoverCollection = null;
            discoverItems = [];
            discoverResults.innerHTML = `<div class="discover-empty">${escapeHtml(data.error)}</div>`;
            return;
        }
        discoverCollection = data.collection || null;
        discoverItems = Array.isArray(data.results) ? data.results : [];
        for (const item of discoverItems) {
            if (item.active_job_id && !discoverJobStates.has(item.url)) {
                discoverJobStates.set(item.url, { jobId: item.active_job_id, status: 'running', text: '⬇️ Downloading...' });
                scheduleDiscoverStatusPoll();
            }
        }
        renderDiscoverResults();
    } catch (e) {
        if (seq !== discoverSearchSeq) return;
        if (discoverResults) {
            discoverResults.innerHTML = '<div class="discover-empty">Cannot connect to server.</div>';
        }
    }
}

// Живые события прогресса загрузки из Elixir UserChannel (`user:me`)
window.addEventListener('sb:user_event', (ev) => {
    const detail = ev.detail || {};
    const event = detail.event;
    const payload = detail.payload || {};

    if (event === 'collection_progress' && payload.job_id) {
        const key = `collection:${payload.job_id}`;
        const prev = discoverJobStates.get(key) || {};
        discoverJobStates.set(key, {
            ...prev,
            jobId: payload.job_id,
            status: 'running',
            stage: 'running',
            pct: typeof payload.pct === 'number' ? payload.pct : prev.pct,
        });
        renderDownloadBanner();
        return;
    }
    if (event === 'collection_done' && payload.job_id) {
        const key = `collection:${payload.job_id}`;
        const prev = discoverJobStates.get(key) || {};
        const entry = {
            ...prev,
            jobId: payload.job_id,
            status: 'done',
            stage: 'done',
            pct: 100,
        };
        discoverJobStates.set(key, entry);
        renderDownloadBanner(entry);
        haptic('medium');
        return;
    }

    const url = payload.url;
    if (!url) return;

    const prev = discoverJobStates.get(url) || {};
    if (event === 'download_progress') {
        discoverJobStates.set(url, {
            ...prev,
            jobId: payload.job_id || prev.jobId || null,
            status: 'running',
            stage: payload.stage || prev.stage || 'downloading',
            text: payload.text || '⬇️ Downloading...',
        });
        updateDiscoverCardByUrl(url);
        renderDownloadBanner();
    } else if (event === 'download_done') {
        const entry = {
            ...prev,
            jobId: payload.job_id || prev.jobId || null,
            status: 'done',
            stage: 'done',
            text: 'Done',
            fileId: payload.file_id || null,
            title: payload.title || prev.title,
            performer: payload.performer || prev.performer,
        };
        discoverJobStates.set(url, entry);
        const item = discoverItems.find((x) => x.url === url);
        if (item) {
            item.in_playlist = true;
            item.file_id = payload.file_id || item.file_id;
        }
        updateDiscoverCardByUrl(url);
        renderDownloadBanner(entry);
        haptic('medium');
    } else if (event === 'download_error') {
        const entry = {
            ...prev,
            jobId: payload.job_id || prev.jobId || null,
            status: 'error',
            stage: 'error',
            text: payload.error || 'Error',
        };
        discoverJobStates.set(url, entry);
        updateDiscoverCardByUrl(url);
        renderDownloadBanner(entry);
    }
});

if (discoverBtn) discoverBtn.addEventListener('click', openDiscoverModal);
if (discoverCloseBtn) discoverCloseBtn.addEventListener('click', closeDiscoverModal);
if (discoverBackdrop) {
    discoverBackdrop.addEventListener('click', (e) => {
        if (e.target === discoverBackdrop) closeDiscoverModal();
    });
}

if (discoverInput) {
    discoverInput.addEventListener('input', () => {
        const val = discoverInput.value;
        if (discoverClearBtn) discoverClearBtn.style.display = val.trim() ? 'inline-flex' : 'none';
        if (discoverDebounceTimer) clearTimeout(discoverDebounceTimer);
        discoverDebounceTimer = setTimeout(() => {
            discoverDebounceTimer = null;
            runDiscoverSearch(val);
        }, 420);
    });
    discoverInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            if (discoverDebounceTimer) {
                clearTimeout(discoverDebounceTimer);
                discoverDebounceTimer = null;
            }
            runDiscoverSearch(discoverInput.value);
        }
    });
}

if (discoverClearBtn) {
    discoverClearBtn.addEventListener('click', () => {
        if (discoverInput) {
            discoverInput.value = '';
            discoverInput.focus();
        }
        discoverItems = [];
        discoverClearBtn.style.display = 'none';
        loadDiscoverRecommendations(discoverActiveVibe, false);
    });
}

if (discoverVibeBar) {
    discoverVibeBar.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-vibe]');
        if (chip) {
            const nextVibe = chip.dataset.vibe;
            if (nextVibe && nextVibe !== discoverActiveVibe) {
                haptic('light');
                loadDiscoverRecommendations(nextVibe, false);
            }
            return;
        }
    });
}

if (discoverRecRefreshBtn) {
    discoverRecRefreshBtn.addEventListener('click', () => {
        haptic('light');
        loadDiscoverRecommendations(discoverActiveVibe, true);
    });
}

if (typeof fpArtist !== 'undefined' && fpArtist) {
    fpArtist.addEventListener('click', (e) => {
        e.stopPropagation();
        const name = (fpArtist.textContent || '').trim();
        if (name && name !== '—') {
            openArtistTopTracks(name);
        }
    });
}

if (typeof bindMouseSheetDrag === 'function' && discoverSheet) {
    bindMouseSheetDrag(discoverSheet, () => isDiscoverOpen, closeDiscoverModal);
}

// 60fps touch swipe-down gesture to close discover sheet (mobile)
let dcSwipeStartY = 0;
let dcSwipeStartTime = 0;
let dcSwipeDeltaY = 0;
let dcSwipeActive = false;
let dcSwipeDragging = false;
let dcSwipeRafId = null;

function renderDiscoverSwipeFrame() {
    dcSwipeRafId = null;
    if (!dcSwipeDragging || !discoverSheet) return;
    discoverSheet.style.transform = `translate3d(0, ${Math.max(0, dcSwipeDeltaY)}px, 0)`;
}

if (discoverSheet) {
    discoverSheet.addEventListener('touchstart', (e) => {
        if (!isDiscoverOpen || e.touches.length !== 1) return;
        const onHeaderOrHandle = Boolean(e.target.closest('.settings-header, .settings-handle'));
        const listTop = discoverResults ? discoverResults.scrollTop : 0;
        if (!onHeaderOrHandle && listTop > 0) return;
        dcSwipeStartY = e.touches[0].clientY;
        dcSwipeStartTime = Date.now();
        dcSwipeDeltaY = 0;
        dcSwipeActive = true;
        dcSwipeDragging = false;
    }, { passive: true });

    discoverSheet.addEventListener('touchmove', (e) => {
        if (!dcSwipeActive) return;
        const dy = e.touches[0].clientY - dcSwipeStartY;
        if (!dcSwipeDragging) {
            if (dy < 8) {
                if (dy < -8) dcSwipeActive = false;
                return;
            }
            const onHeaderOrHandle = Boolean(e.target.closest('.settings-header, .settings-handle'));
            const listTop = discoverResults ? discoverResults.scrollTop : 0;
            if (!onHeaderOrHandle && listTop > 0) {
                dcSwipeActive = false;
                return;
            }
            dcSwipeDragging = true;
            discoverSheet.classList.add('dragging');
        }
        if (e.cancelable) e.preventDefault();
        dcSwipeDeltaY = Math.max(0, dy);
        if (dcSwipeRafId === null) {
            dcSwipeRafId = requestAnimationFrame(renderDiscoverSwipeFrame);
        }
    }, { passive: false });

    const endDiscoverSwipe = () => {
        if (!dcSwipeActive) return;
        dcSwipeActive = false;
        if (dcSwipeRafId !== null) {
            cancelAnimationFrame(dcSwipeRafId);
            dcSwipeRafId = null;
        }
        if (!dcSwipeDragging) return;
        dcSwipeDragging = false;
        discoverSheet.classList.remove('dragging');
        const elapsed = Math.max(1, Date.now() - dcSwipeStartTime);
        const vy = dcSwipeDeltaY / elapsed;
        if (dcSwipeDeltaY > 85 || vy > 0.5) {
            haptic('light');
            closeDiscoverModal();
        } else {
            discoverSheet.style.transform = '';
        }
    };

    discoverSheet.addEventListener('touchend', endDiscoverSwipe);
    discoverSheet.addEventListener('touchcancel', endDiscoverSwipe);
}

// Two-finger touchpad / mouse wheel vertical gesture on PC to close discover sheet
let discoverWheelAccumY = 0;
let discoverWheelResetTimer = null;
let discoverLastScrollAt = 0;

if (discoverResults) {
    discoverResults.addEventListener('scroll', () => {
        discoverLastScrollAt = Date.now();
        discoverWheelAccumY = 0;
    }, { passive: true });
}

if (discoverBackdrop) {
    discoverBackdrop.addEventListener('wheel', (e) => {
        if (!isDiscoverOpen || e.ctrlKey) return;
        const insideSheet = Boolean(e.target.closest('#discoverSheet'));
        if (!insideSheet && e.cancelable) e.preventDefault();

        const absX = Math.abs(e.deltaX);
        const absY = Math.abs(e.deltaY);
        if (absY < 4 || absY <= absX * 1.35) return;

        const { isTouchpad, isDown } = getWheelGesture(e);
        const onHeaderOrHandle = Boolean(e.target.closest('.settings-header, .settings-handle'));
        const scrollEl = discoverResults || discoverSheet;
        const canScroll = scrollEl ? (scrollEl.scrollHeight > scrollEl.clientHeight + 2) : false;
        const atEdge = !scrollEl ? true : (isTouchpad
            ? (scrollEl.scrollTop <= 1)
            : (scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 2));

        if (!isDown) {
            discoverWheelAccumY = 0;
            // Не даём скроллу вверх утекать на задний фон, когда список не скроллится или уже на краю
            if (!insideSheet || onHeaderOrHandle || !canScroll) {
                if (e.cancelable) e.preventDefault();
            } else if (scrollEl) {
                const atOtherEdge = isTouchpad
                    ? (scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 2)
                    : (scrollEl.scrollTop <= 1);
                if (atOtherEdge && e.cancelable) e.preventDefault();
            }
            return;
        }
        if (insideSheet && !onHeaderOrHandle && canScroll && (!atEdge || (Date.now() - discoverLastScrollAt) < 380)) {
            discoverWheelAccumY = 0;
            return;
        }

        if (e.cancelable) e.preventDefault();

        if (discoverWheelResetTimer) clearTimeout(discoverWheelResetTimer);
        discoverWheelResetTimer = setTimeout(() => {
            discoverWheelAccumY = 0;
            wheelLocked = false;
            discoverWheelResetTimer = null;
        }, 200);

        if (wheelLocked) {
            if (Date.now() - wheelLockedAt < 560) return;
            wheelLocked = false;
            discoverWheelAccumY = 0;
        }

        discoverWheelAccumY += e.deltaY;
        if (Math.abs(discoverWheelAccumY) < 130) return;

        discoverWheelAccumY = 0;
        wheelLocked = true;
        wheelLockedAt = Date.now();
        suppressTouchpadMomentum(550);
        haptic('light');
        closeDiscoverModal();
    }, { passive: false });
}
