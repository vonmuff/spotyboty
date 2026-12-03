// ===== In-App Music Search & Download (Live Progress via Elixir UserChannel) =====
const discoverBtn = document.getElementById('discoverBtn');
const discoverBackdrop = document.getElementById('discoverBackdrop');
const discoverSheet = document.getElementById('discoverSheet');
const discoverCloseBtn = document.getElementById('discoverCloseBtn');
const discoverInput = document.getElementById('discoverInput');
const discoverClearBtn = document.getElementById('discoverClearBtn');
const discoverTargetHint = document.getElementById('discoverTargetHint');
const discoverResults = document.getElementById('discoverResults');
const downloadBanner = document.getElementById('downloadBanner');
const downloadBannerFill = document.getElementById('downloadBannerFill');
const downloadBannerPct = document.getElementById('downloadBannerPct');

let isDiscoverOpen = false;
let discoverDebounceTimer = null;
let discoverSearchSeq = 0;
let discoverItems = [];
let discoverCollection = null;
// url -> { jobId, status: 'queued'|'running'|'done'|'error', stage, text, fileId, title, performer, pct }
const discoverJobStates = new Map();
let discoverPollTimer = null;
let downloadBannerHideTimer = null;

function getDownloadStageProgress(stage, status, explicitPct = null) {
    if (status === 'done' || status === 'error') return 100;
    if (typeof explicitPct === 'number' && Number.isFinite(explicitPct)) {
        return Math.max(2, Math.min(99, Math.round(explicitPct)));
    }
    if (stage === 'uploading') return 85;
    if (stage === 'downloading') return 60;
    if (stage === 'searching') return 30;
    return 15;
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
        const avgPct = Math.round(
            activeEntries.reduce((sum, st) => sum + getDownloadStageProgress(st.stage, st.status, st.pct), 0) / activeEntries.length
        );
        downloadBanner.classList.add('visible');
        downloadBanner.classList.remove('is-done', 'is-error');
        if (downloadBannerFill) downloadBannerFill.style.width = `${avgPct}%`;
        if (downloadBannerPct) downloadBannerPct.textContent = `${avgPct}%`;
        return;
    }

    if (completedEntry && !isDiscoverOpen) {
        if (downloadBannerHideTimer) clearTimeout(downloadBannerHideTimer);
        const isErr = completedEntry.status === 'error';
        downloadBanner.classList.add('visible');
        downloadBanner.classList.toggle('is-done', !isErr);
        downloadBanner.classList.toggle('is-error', isErr);
        if (downloadBannerFill) downloadBannerFill.style.width = '100%';
        if (downloadBannerPct) downloadBannerPct.textContent = isErr ? '!' : '100%';
        downloadBannerHideTimer = setTimeout(() => {
            downloadBannerHideTimer = null;
            downloadBanner.classList.remove('visible', 'is-done', 'is-error');
        }, isErr ? 2200 : 1200);
        return;
    }

    if (!downloadBannerHideTimer) {
        downloadBanner.classList.remove('visible', 'is-done', 'is-error');
    }
}

function updateDiscoverTargetHint() {
    if (!discoverTargetHint) return;
    const activePl = typeof getActiveCustomPlaylist === 'function' ? getActiveCustomPlaylist() : null;
    if (activePl) {
        discoverTargetHint.textContent = `Треки добавятся в «${activePl.emoji || '🎧'} ${activePl.name}» и во «Все»`;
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
            return { label: '▶ Слушать', cls: 'done', disabled: false, fileId: job.fileId || item.file_id };
        }
        if (job.status === 'queued' || job.status === 'running') {
            return { label: job.text || '⬇️ Качаю...', cls: 'busy', disabled: true, fileId: null };
        }
        if (job.status === 'error') {
            return { label: '↻ Повторить', cls: 'error', disabled: false, fileId: null };
        }
    }
    if (item.in_playlist && item.file_id) {
        return { label: '▶ Слушать', cls: 'done', disabled: false, fileId: item.file_id };
    }
    if (item.cached) {
        return { label: 'Добавить', cls: 'cached', disabled: false, fileId: item.file_id };
    }
    return { label: 'Скачать', cls: '', disabled: false, fileId: null };
}

async function startCollectionImport(mode) {
    if (!discoverCollection || !discoverItems.length) return;
    if (typeof isOfflineMode !== 'undefined' && isOfflineMode) return;
    haptic('medium');

    const title = discoverCollection.title || 'Плейлист Spotify';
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
            body: JSON.stringify({ title, mode, tracks: tracksPayload }),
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
            text: 'Загрузка...',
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
            ? '<div class="discover-empty">Ничего не найдено. Попробуй другой запрос или вставь прямую ссылку.</div>'
            : '<div class="discover-empty">Введи название трека, артиста или вставь ссылку Spotify / YouTube / SoundCloud</div>';
        return;
    }

    discoverResults.innerHTML = '';

    if (discoverCollection) {
        const colCard = document.createElement('div');
        colCard.className = 'discover-collection-card discover-card-enter';
        const kindLabel = discoverCollection.type === 'album' ? 'Альбом' : 'Плейлист';
        const totalTxt = discoverCollection.total_tracks > discoverCollection.loaded_tracks
            ? `первые ${discoverCollection.loaded_tracks} из ${discoverCollection.total_tracks}`
            : `${discoverCollection.loaded_tracks} треков`;
        const cachedTxt = discoverCollection.cached_count > 0 ? ` · ${discoverCollection.cached_count} в кэше` : '';

        colCard.innerHTML = `
            <div class="discover-col-head">
                ${discoverCollection.cover_url ? `<img class="discover-col-cover" src="${escapeHtml(discoverCollection.cover_url)}" alt="">` : ''}
                <div class="discover-col-meta">
                    <div class="discover-col-kicker">${kindLabel} Spotify</div>
                    <div class="discover-col-title">${escapeHtml(discoverCollection.title || 'Плейлист')}</div>
                    <div class="discover-col-sub">${escapeHtml(totalTxt)}${escapeHtml(cachedTxt)}</div>
                </div>
            </div>
            <div class="discover-col-actions">
                <button class="discover-col-btn primary" type="button" data-col-mode="new_playlist">В новый плейлист</button>
                <button class="discover-col-btn" type="button" data-col-mode="all">Только во «Все»</button>
            </div>
        `;
        colCard.querySelectorAll('.discover-col-btn').forEach((btn) => {
            btn.addEventListener('click', () => startCollectionImport(btn.dataset.colMode || 'all'));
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
        const cacheTag = item.cached ? ' · кэш' : '';
        info.innerHTML = `
            <div class="discover-title">${escapeHtml(item.title || 'Без названия')}</div>
            <div class="discover-sub">${escapeHtml(item.performer || 'Spotify')}${escapeHtml(durPart)}${cacheTag}</div>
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
                    const entry = { ...prev, jobId, status: 'done', stage: 'done', pct: 100, text: 'Готово', fileId: data.file_id };
                    discoverJobStates.set(url, entry);
                    updateDiscoverCardByUrl(url);
                    renderDownloadBanner(entry);
                    if (typeof refreshPlaylistSilently === 'function') {
                        refreshPlaylistSilently(data.file_id || null, true);
                    }
                } else if (data.status === 'error') {
                    const entry = { ...prev, jobId, status: 'error', stage: 'error', text: data.error || 'Ошибка' };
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
        text: item.cached ? 'Добавляю...' : 'В очереди...',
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
            const entry = { jobId: null, status: 'error', stage: 'error', text: data.error || 'Ошибка', title: item.title, performer: item.performer };
            discoverJobStates.set(item.url, entry);
            updateDiscoverCardByUrl(item.url);
            renderDownloadBanner(entry);
            return;
        }
        if (data.status === 'done') {
            item.in_playlist = true;
            item.file_id = data.file_id;
            const entry = { jobId: null, status: 'done', stage: 'done', text: 'Готово', fileId: data.file_id, title: item.title, performer: item.performer };
            discoverJobStates.set(item.url, entry);
            updateDiscoverCardByUrl(item.url);
            renderDownloadBanner(entry);
            haptic('medium');
            if (typeof refreshPlaylistSilently === 'function') {
                refreshPlaylistSilently(data.file_id || null, true);
            }
        } else if (data.job_id) {
            discoverJobStates.set(item.url, { jobId: data.job_id, status: 'queued', stage: 'queued', text: 'В очереди...', title: item.title, performer: item.performer });
            updateDiscoverCardByUrl(item.url);
            renderDownloadBanner();
            scheduleDiscoverStatusPoll();
        }
    } catch (e) {
        const entry = { jobId: null, status: 'error', stage: 'error', text: 'Ошибка сети', title: item.title, performer: item.performer };
        discoverJobStates.set(item.url, entry);
        updateDiscoverCardByUrl(item.url);
        renderDownloadBanner(entry);
    }
}

async function runDiscoverSearch(rawQuery) {
    const q = (rawQuery || '').trim();
    if (discoverClearBtn) discoverClearBtn.style.display = q ? 'inline-flex' : 'none';
    if (q.length < 2) {
        discoverItems = [];
        renderDiscoverResults();
        return;
    }

    const seq = ++discoverSearchSeq;
    if (discoverResults) {
        discoverResults.innerHTML = '<div class="discover-empty">Поиск...</div>';
    }

    try {
        const res = await fetch(`/api/discover/search?q=${encodeURIComponent(q)}`, {
            headers: authHeaders(),
            credentials: 'same-origin',
        });
        if (seq !== discoverSearchSeq) return;
        if (!res.ok) {
            discoverResults.innerHTML = '<div class="discover-empty">Не удалось выполнить поиск. Попробуй ещё раз.</div>';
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
                discoverJobStates.set(item.url, { jobId: item.active_job_id, status: 'running', text: '⬇️ Качаю...' });
                scheduleDiscoverStatusPoll();
            }
        }
        renderDiscoverResults();
    } catch (e) {
        if (seq !== discoverSearchSeq) return;
        if (discoverResults) {
            discoverResults.innerHTML = '<div class="discover-empty">Нет соединения с сервером.</div>';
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
            text: payload.text || '⬇️ Качаю...',
        });
        updateDiscoverCardByUrl(url);
        renderDownloadBanner();
    } else if (event === 'download_done') {
        const entry = {
            ...prev,
            jobId: payload.job_id || prev.jobId || null,
            status: 'done',
            stage: 'done',
            text: 'Готово',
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
            text: payload.error || 'Ошибка',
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
        renderDiscoverResults();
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
