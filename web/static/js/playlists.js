function startProgressLoop() {
    if (progressRafId !== null) return;
    const tick = () => {
        if (!isSeeking && !audio.paused && audio.duration) {
            setProgressVisual(audio.currentTime, audio.duration);
        }
        if (!audio.paused) {
            progressRafId = requestAnimationFrame(tick);
        } else {
            progressRafId = null;
        }
    };
    progressRafId = requestAnimationFrame(tick);
}

function stopProgressLoop() {
    if (progressRafId !== null) {
        cancelAnimationFrame(progressRafId);
        progressRafId = null;
    }
}

function formatTime(sec) {
    if (!sec || isNaN(sec)) return "0:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function renderSkeleton(count = 6) {
    trackListEl.innerHTML = Array.from({ length: count }, () => `
        <div class="skeleton-item">
            <div class="skeleton-cover skeleton-shimmer"></div>
            <div class="skeleton-meta">
                <div class="skeleton-line title skeleton-shimmer"></div>
                <div class="skeleton-line artist skeleton-shimmer"></div>
            </div>
            <div class="skeleton-actions">
                <div class="skeleton-circle skeleton-shimmer"></div>
                <div class="skeleton-circle skeleton-shimmer"></div>
            </div>
        </div>
    `).join('');
}

let pendingResumeTime = null;
let lastTrackSaveAt = 0;

function saveLastTrackState(force = false) {
    if (!userSettings.rememberLastTrack || !currentFileId) return;
    const now = Date.now();
    if (!force && now - lastTrackSaveAt < 4000) return;
    lastTrackSaveAt = now;
    try {
        localStorage.setItem(
            LAST_TRACK_STORAGE_KEY,
            JSON.stringify({
                file_id: currentFileId,
                time: Math.floor(audio.currentTime || 0),
            })
        );
    } catch (e) {}
}

function restoreLastTrackIfEnabled() {
    if (!userSettings.rememberLastTrack || currentFileId) return;
    let saved = null;
    try {
        const raw = localStorage.getItem(LAST_TRACK_STORAGE_KEY);
        if (raw) saved = JSON.parse(raw);
    } catch (e) {}
    if (!saved || !saved.file_id) return;

    const track = allTracks.find(t => t.file_id === saved.file_id);
    if (!track) return;

    currentFileId = track.file_id;
    const titleText = track.title || track.name;
    const artistText = track.performer || 'Spotify';

    playerBar.classList.add('visible');
    document.body.classList.add('has-player');
    setMarqueeText(playerTitle, titleText);
    playerArtist.textContent = artistText;
    playerCover.style.visibility = 'visible';
    playerCover.src = track.cover_url ? `${track.cover_url}&w=128` : '';

    setMarqueeText(fpTitle, titleText);
    setMarqueeText(fpArtist, artistText);
    crossfadeFullPlayerCover(track.cover_url, true);
    if (typeof loadWaveformForTrack === 'function') loadWaveformForTrack(track);
    // Не создаём AudioContext до первого жеста пользователя (иначе WebView держит его в suspended)
    if (typeof audioFxActiveTrackLufs !== 'undefined') {
        audioFxActiveTrackLufs = (typeof track.loudness_lufs === 'number' && Number.isFinite(track.loudness_lufs))
            ? track.loudness_lufs
            : null;
    }

    pendingResumeTime = typeof saved.time === 'number' && saved.time > 0 ? saved.time : null;
    audio.src = track.stream_url;
    updatePlayButtons(false);
    syncActiveTrackInDOM();
}

function getActiveCustomPlaylist() {
    if (activePlaylistId === 'all') return null;
    return userPlaylists.find(p => p.id === activePlaylistId) || null;
}

function getTracksForActivePlaylist() {
    const pl = getActiveCustomPlaylist();
    if (!pl) return allTracks.filter(t => t.in_all !== false);
    const byId = new Map(allTracks.map(t => [t.file_id, t]));
    return pl.track_ids.map(fid => byId.get(fid)).filter(Boolean);
}

function renderPlaylistTabs() {
    playlistTabs.innerHTML = '';

    const allTabCount = allTracks.filter(t => t.in_all !== false).length;
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `pl-tab ${activePlaylistId === 'all' ? 'active' : ''}`;
    allBtn.dataset.plId = 'all';
    allBtn.innerHTML = `All <span class="pl-tab-count">${allTabCount}</span>`;
    allBtn.addEventListener('click', () => selectPlaylistTab('all'));
    playlistTabs.appendChild(allBtn);

    userPlaylists.forEach((pl) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `pl-tab ${activePlaylistId === pl.id ? 'active' : ''}`;
        btn.dataset.plId = String(pl.id);
        btn.dataset.custom = '1';
        btn.innerHTML = `${escapeHtml(pl.emoji || '🎧')} ${escapeHtml(pl.name)} <span class="pl-tab-count">${pl.track_ids.length}</span>`;
        btn.addEventListener('click', () => {
            if (suppressNextTabClick) {
                suppressNextTabClick = false;
                return;
            }
            if (activePlaylistId === pl.id) {
                openPlaylistActions();
            } else {
                selectPlaylistTab(pl.id);
            }
        });
        playlistTabs.appendChild(btn);
    });

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'pl-tab add-tab';
    addBtn.textContent = '＋';
    addBtn.setAttribute('aria-label', 'Create playlist');
    addBtn.addEventListener('click', () => openPlaylistModal(null));
    playlistTabs.appendChild(addBtn);

    const activeTabEl = playlistTabs.querySelector('.pl-tab.active');
    if (activeTabEl) {
        activeTabEl.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
}

function openPlaylistActions() {
    const pl = getActiveCustomPlaylist();
    if (!pl || isPlActionsOpen) return;
    isPlActionsOpen = true;
    plActionsTitle.textContent = `${pl.emoji || '🎧'} ${pl.name}`;
    document.body.classList.add('settings-open');
    plActionsBackdrop.classList.add('open');
    plActionsBackdrop.setAttribute('aria-hidden', 'false');
    haptic('light');
    syncTelegramBackButton();
}

function closePlaylistActions() {
    if (!isPlActionsOpen) return;
    isPlActionsOpen = false;
    plActionsBackdrop.classList.remove('open');
    plActionsBackdrop.setAttribute('aria-hidden', 'true');
    if (!isSettingsOpen && !isPlModalOpen && !isAddTracksModalOpen && !isTrackPlaylistsModalOpen) {
        document.body.classList.remove('settings-open');
    }
    syncTelegramBackButton();
}

// ===== Drag & Drop Reordering of Playlist Tabs (Long-press) =====
let tabDragState = null;

function cancelTabLongPress() {
    if (tabDragState && tabDragState.timer) {
        clearTimeout(tabDragState.timer);
        tabDragState.timer = null;
    }
}

function finishTabDrag() {
    if (!tabDragState) return;
    const state = tabDragState;
    cancelTabLongPress();
    tabDragState = null;

    if (!state.active) return;

    state.tabEl.classList.remove('tab-dragging');
    playlistTabs.classList.remove('reordering');

    const newOrderIds = Array.from(playlistTabs.querySelectorAll('.pl-tab[data-custom="1"]'))
        .map(el => Number(el.dataset.plId))
        .filter(id => !Number.isNaN(id));

    const changed = newOrderIds.length === state.initialOrder.length &&
        newOrderIds.some((id, i) => id !== state.initialOrder[i]);

    if (changed) {
        const byId = new Map(userPlaylists.map(p => [p.id, p]));
        userPlaylists = newOrderIds.map(id => byId.get(id)).filter(Boolean);
        fetch('/api/playlists/reorder', {
            method: 'PUT',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ playlist_ids: newOrderIds }),
        }).catch(() => {});
        haptic('medium');
    }
}

playlistTabs.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (userPlaylists.length < 2) return;
    const tabEl = e.target.closest('.pl-tab[data-custom="1"]');
    if (!tabEl) return;

    const initialOrder = userPlaylists.map(p => p.id);
    const state = {
        pointerId: e.pointerId,
        tabEl,
        startX: e.clientX,
        startY: e.clientY,
        active: false,
        initialOrder,
        timer: null,
    };
    state.timer = setTimeout(() => {
        if (tabDragState !== state) return;
        state.active = true;
        suppressNextTabClick = true;
        tabEl.classList.add('tab-dragging');
        playlistTabs.classList.add('reordering');
        try { playlistTabs.setPointerCapture(state.pointerId); } catch (err) {}
        haptic('medium');
    }, 300);

    tabDragState = state;
});

playlistTabs.addEventListener('pointermove', (e) => {
    if (!tabDragState || e.pointerId !== tabDragState.pointerId) return;

    if (!tabDragState.active) {
        if (Math.abs(e.clientX - tabDragState.startX) > 8 || Math.abs(e.clientY - tabDragState.startY) > 8) {
            cancelTabLongPress();
            tabDragState = null;
        }
        return;
    }

    if (e.cancelable) e.preventDefault();
    const customTabs = Array.from(playlistTabs.querySelectorAll('.pl-tab[data-custom="1"]'));
    const dragged = tabDragState.tabEl;
    const curIdx = customTabs.indexOf(dragged);
    if (curIdx === -1) return;

    for (let i = 0; i < customTabs.length; i++) {
        const other = customTabs[i];
        if (other === dragged) continue;
        const rect = other.getBoundingClientRect();
        const midX = rect.left + rect.width / 2;
        if (i < curIdx && e.clientX < midX) {
            playlistTabs.insertBefore(dragged, other);
            haptic('light');
            break;
        } else if (i > curIdx && e.clientX > midX) {
            playlistTabs.insertBefore(dragged, other.nextSibling);
            haptic('light');
            break;
        }
    }
});

playlistTabs.addEventListener('pointerup', (e) => {
    if (tabDragState && e.pointerId === tabDragState.pointerId) {
        finishTabDrag();
    }
});

playlistTabs.addEventListener('pointercancel', (e) => {
    if (tabDragState && e.pointerId === tabDragState.pointerId) {
        finishTabDrag();
    }
});

plActionsCloseBtn.addEventListener('click', closePlaylistActions);
plActionsBackdrop.addEventListener('click', (e) => {
    if (e.target === plActionsBackdrop) closePlaylistActions();
});

function getAllTabIds() {
    return ['all', ...userPlaylists.map(p => p.id)];
}

// 60fps horizontal screen swipe to switch between playlist tabs
let tabSwipeStartX = 0;
let tabSwipeStartY = 0;
let tabSwipeStartTime = 0;
let tabSwipeDeltaX = 0;
let tabSwipeActive = false;
let tabSwipeLocked = null; // 'horizontal' | 'vertical' | null
let tabSwipeRafId = null;

function renderTabSwipeFrame() {
    tabSwipeRafId = null;
    if (!tabSwipeActive || tabSwipeLocked !== 'horizontal') return;
    const tabs = getAllTabIds();
    const curIdx = tabs.indexOf(activePlaylistId);
    const atStartEdge = curIdx <= 0 && tabSwipeDeltaX > 0;
    const atEndEdge = curIdx >= tabs.length - 1 && tabSwipeDeltaX < 0;

    let visualX = tabSwipeDeltaX;
    if (atStartEdge || atEndEdge) {
        // Мягкое «резиновое» сопротивление на крайних вкладках
        visualX = Math.max(-36, Math.min(36, tabSwipeDeltaX * 0.22));
    } else {
        visualX = Math.max(-130, Math.min(130, tabSwipeDeltaX * 0.65));
    }
    const op = atStartEdge || atEndEdge ? 1 : Math.max(0.72, 1 - Math.abs(visualX) / 420);
    trackListEl.style.transform = `translate3d(${visualX}px, 0, 0)`;
    trackListEl.style.opacity = `${op}`;
}

let tabSwipeSwitchTimer = null;

function animateTabSwipeSwitch(targetPlId, direction) {
    // direction: -1 (swipe left -> next tab), +1 (swipe right -> prev tab)
    if (tabSwipeSwitchTimer) {
        clearTimeout(tabSwipeSwitchTimer);
        tabSwipeSwitchTimer = null;
    }
    const currentOffset = Math.min(130, Math.abs(tabSwipeDeltaX) * 0.65);
    const exitX = direction * Math.max(72, currentOffset + 42);

    trackListEl.classList.remove('swiping');
    trackListEl.classList.add('swipe-out');
    trackListEl.style.transform = `translate3d(${exitX}px, 0, 0)`;
    trackListEl.style.opacity = '0';

    tabSwipeSwitchTimer = setTimeout(() => {
        tabSwipeSwitchTimer = null;
        activePlaylistId = targetPlId;
        renderPlaylistTabs();
        applySearchFilter();
        window.scrollTo(0, 0);

        trackListEl.classList.remove('swipe-out');
        trackListEl.classList.add('swiping');
        trackListEl.style.transform = `translate3d(${-direction * 26}px, 0, 0)`;
        trackListEl.style.opacity = '0';

        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                trackListEl.classList.remove('swiping');
                trackListEl.style.transform = '';
                trackListEl.style.opacity = '';
            });
        });
    }, 155);
}

document.addEventListener('touchstart', (e) => {
    if (userPlaylists.length === 0) return;
    if (isFullPlayerOpen || isSettingsOpen || isStatsOpen || isPlActionsOpen || isPlModalOpen || isAddTracksModalOpen || isTrackPlaylistsModalOpen || isTrackActionsOpen) return;
    if ((typeof isDiscoverOpen !== 'undefined' && isDiscoverOpen) || (typeof isRoomModalOpen !== 'undefined' && isRoomModalOpen)) return;
    if (document.body.classList.contains('settings-open') || document.getElementById('introStage')) return;
    if (e.touches.length !== 1) return;
    if (e.target.closest('.header, .player-bar, .seek-wrapper, .undo-toast, .drag-handle, input, button')) return;
    if (userSettings.swipeMode === 'tracks' && e.target.closest('.track-swipe-wrap')) return;

    tabSwipeStartX = e.touches[0].clientX;
    tabSwipeStartY = e.touches[0].clientY;
    tabSwipeStartTime = Date.now();
    tabSwipeDeltaX = 0;
    tabSwipeLocked = null;
    tabSwipeActive = true;
}, { passive: true });

document.addEventListener('touchmove', (e) => {
    if (!tabSwipeActive) return;
    const dx = e.touches[0].clientX - tabSwipeStartX;
    const dy = e.touches[0].clientY - tabSwipeStartY;

    if (!tabSwipeLocked) {
        if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.35) {
            tabSwipeLocked = 'horizontal';
            trackListEl.classList.remove('swipe-out');
            trackListEl.classList.add('swiping');
        } else {
            tabSwipeLocked = 'vertical';
            tabSwipeActive = false;
            return;
        }
    }

    if (tabSwipeLocked === 'horizontal') {
        if (e.cancelable) e.preventDefault();
        tabSwipeDeltaX = dx;
        if (tabSwipeRafId === null) {
            tabSwipeRafId = requestAnimationFrame(renderTabSwipeFrame);
        }
    }
}, { passive: false });

function endTabSwipe() {
    if (!tabSwipeActive) return;
    tabSwipeActive = false;
    if (tabSwipeRafId !== null) {
        cancelAnimationFrame(tabSwipeRafId);
        tabSwipeRafId = null;
    }
    if (tabSwipeLocked !== 'horizontal') {
        tabSwipeLocked = null;
        return;
    }
    tabSwipeLocked = null;

    const tabs = getAllTabIds();
    const curIdx = tabs.indexOf(activePlaylistId);
    const elapsed = Math.max(1, Date.now() - tabSwipeStartTime);
    const vx = Math.abs(tabSwipeDeltaX) / elapsed;
    const triggered = Math.abs(tabSwipeDeltaX) > 60 || vx > 0.42;

    if (triggered && tabSwipeDeltaX < 0 && curIdx < tabs.length - 1) {
        haptic('light');
        animateTabSwipeSwitch(tabs[curIdx + 1], -1);
    } else if (triggered && tabSwipeDeltaX > 0 && curIdx > 0) {
        haptic('light');
        animateTabSwipeSwitch(tabs[curIdx - 1], 1);
    } else {
        trackListEl.classList.remove('swiping', 'swipe-out');
        trackListEl.style.transform = '';
        trackListEl.style.opacity = '';
    }
}

document.addEventListener('touchend', endTabSwipe);
document.addEventListener('touchcancel', endTabSwipe);

// ===== Two-finger Touchpad Swipes (PC: Playlists, Fullscreen Track Skip & Open/Close Player) =====
let wheelAccumX = 0;
let wheelAccumY = 0;
let wheelLocked = false;
let wheelLockedAt = 0;
let wheelResetTimer = null;
let wheelSuppressUntil = 0;
let wheelSuppressHardEnd = 0;
let wheelLastEventAt = 0;

function suppressTouchpadMomentum(durationMs = 550) {
    const now = Date.now();
    wheelSuppressUntil = now + durationMs;
    wheelSuppressHardEnd = now + 1100;
    wheelLastEventAt = now;
}

window.addEventListener('wheel', (e) => {
    if (e.ctrlKey) return;

    const now = Date.now();
    if (now < wheelSuppressUntil) {
        if (e.cancelable) e.preventDefault();
        // Пока инерционный «хвост» тачпада идёт непрерывным потоком (< 90 мс между тиками), гасим его полностью
        if (now - wheelLastEventAt < 90 && now < wheelSuppressHardEnd) {
            wheelSuppressUntil = Math.min(wheelSuppressHardEnd, now + 260);
        }
        wheelLastEventAt = now;
        return;
    }

    if (isSettingsOpen || isStatsOpen || isRoomModalOpen || isPlActionsOpen || isPlModalOpen || isAddTracksModalOpen || isTrackPlaylistsModalOpen || isTrackActionsOpen) return;
    if (typeof isDiscoverOpen !== 'undefined' && isDiscoverOpen) return;
    if (document.body.classList.contains('settings-open') || document.getElementById('introStage')) return;
    if (!isFullPlayerOpen && e.target.closest('.playlist-tabs')) return;

    const absX = Math.abs(e.deltaX);
    const absY = Math.abs(e.deltaY);

    // В полноэкранном плеере всегда блокируем прокрутку body позади (без overflow: hidden на body,
    // чтобы не было сдвига ширины от пропадания скроллбара)
    if (isFullPlayerOpen && e.cancelable) {
        e.preventDefault();
    }

    // 1) Вертикальный жест (тачпад двумя пальцами или колёсико мыши):
    //    - в полноэкранном плеере: жест ВНИЗ -> свернуть плеер
    //    - на мини-плеере внизу: жест ВВЕРХ -> развернуть плеер
    const onMiniPlayer = !isFullPlayerOpen && Boolean(e.target.closest('.player-bar')) && Boolean(currentFileId);
    if ((isFullPlayerOpen || onMiniPlayer) && absY >= 4 && absY > absX * 1.35) {
        const { isDown, isUp } = getWheelGesture(e);
        const validDir = isFullPlayerOpen ? isDown : isUp;
        if (!validDir) {
            wheelAccumY = 0;
            return;
        }

        if (e.cancelable) e.preventDefault();

        if (wheelResetTimer) clearTimeout(wheelResetTimer);
        wheelResetTimer = setTimeout(() => {
            wheelAccumX = 0;
            wheelAccumY = 0;
            wheelLocked = false;
            wheelResetTimer = null;
        }, 200);

        if (wheelLocked) {
            if (Date.now() - wheelLockedAt < 560) return;
            wheelLocked = false;
            wheelAccumY = 0;
        }

        wheelAccumY += e.deltaY;
        if (Math.abs(wheelAccumY) < 85) return;

        wheelAccumY = 0;
        wheelLocked = true;
        wheelLockedAt = Date.now();
        suppressTouchpadMomentum(550);
        haptic('light');
        if (isFullPlayerOpen) {
            closeFullPlayer();
        } else {
            openFullPlayer();
        }
        return;
    }

    // 2) Горизонтальный свайп двумя пальцами (переключение плейлистов / треков)
    if (absX < 4 || absX <= absY * 1.35) return;

    if (isFullPlayerOpen) {
        if (getBaseQueueIds().length < 2) return;
    } else {
        if (userPlaylists.length === 0) return;
    }

    if (e.cancelable) e.preventDefault();

    if (wheelResetTimer) clearTimeout(wheelResetTimer);
    wheelResetTimer = setTimeout(() => {
        wheelAccumX = 0;
        wheelAccumY = 0;
        wheelLocked = false;
        wheelResetTimer = null;
    }, 180);

    if (wheelLocked) {
        // Позволяем повторный осознанный жест после 520 мс, но гасим инерцию тачпада
        if (Date.now() - wheelLockedAt < 520) return;
        wheelLocked = false;
        wheelAccumX = 0;
    }

    wheelAccumX += e.deltaX;
    if (Math.abs(wheelAccumX) < 55) return;

    const goNext = wheelAccumX > 0;
    wheelAccumX = 0;
    wheelLocked = true;
    wheelLockedAt = Date.now();

    if (isFullPlayerOpen) {
        animateArtSwipeChange(goNext ? -1 : 1);
    } else {
        const tabs = getAllTabIds();
        const curIdx = tabs.indexOf(activePlaylistId);
        tabSwipeDeltaX = 0;
        if (goNext && curIdx < tabs.length - 1) {
            animateTabSwipeSwitch(tabs[curIdx + 1], -1);
        } else if (!goNext && curIdx > 0) {
            animateTabSwipeSwitch(tabs[curIdx - 1], 1);
        }
    }
}, { passive: false });

function selectPlaylistTab(plId, animate = false) {
    if (activePlaylistId === plId && !animate) return;
    activePlaylistId = plId;
    haptic('light');
    renderPlaylistTabs();
    applySearchFilter({ animateEntrance: animate });
    window.scrollTo(0, 0);
}

function openPlaylistModal(pl = null) {
    editingPlaylistId = pl ? pl.id : null;
    selectedModalEmoji = pl ? (pl.emoji || '🎧') : '🎧';
    plModalTitle.textContent = pl ? 'Edit playlist' : 'New playlist';
    plModalSaveBtn.textContent = pl ? 'Save' : 'Create';
    plNameInput.value = pl ? pl.name : '';

    plEmojiPicker.querySelectorAll('.emoji-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.emoji === selectedModalEmoji);
    });

    isPlModalOpen = true;
    document.body.classList.add('settings-open');
    plModalBackdrop.classList.add('open');
    plModalBackdrop.setAttribute('aria-hidden', 'false');
    haptic('light');
    setTimeout(() => plNameInput.focus(), 200);
    syncTelegramBackButton();
}

function closePlaylistModal() {
    if (!isPlModalOpen) return;
    isPlModalOpen = false;
    pendingAddFileIdAfterCreate = null;
    plModalBackdrop.classList.remove('open');
    plModalBackdrop.setAttribute('aria-hidden', 'true');
    if (!isSettingsOpen && !isAddTracksModalOpen && !isPlActionsOpen && !isTrackPlaylistsModalOpen) {
        document.body.classList.remove('settings-open');
    }
    syncTelegramBackButton();
}

plEmojiPicker.addEventListener('click', (e) => {
    const btn = e.target.closest('.emoji-btn');
    if (!btn) return;
    selectedModalEmoji = btn.dataset.emoji;
    plEmojiPicker.querySelectorAll('.emoji-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
    });
    haptic('light');
});

plModalCloseBtn.addEventListener('click', closePlaylistModal);
plModalBackdrop.addEventListener('click', (e) => {
    if (e.target === plModalBackdrop) closePlaylistModal();
});

plModalSaveBtn.addEventListener('click', async () => {
    const name = plNameInput.value.trim();
    if (!name) {
        plNameInput.focus();
        return;
    }
    plModalSaveBtn.disabled = true;
    try {
        if (editingPlaylistId !== null) {
            const res = await fetch(`/api/playlists/${editingPlaylistId}`, {
                method: 'PATCH',
                headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, emoji: selectedModalEmoji }),
            });
            if (res.ok) {
                const pl = userPlaylists.find(p => p.id === editingPlaylistId);
                if (pl) {
                    pl.name = name;
                    pl.emoji = selectedModalEmoji;
                }
                closePlaylistModal();
                renderPlaylistTabs();
                haptic('medium');
            }
        } else {
            const res = await fetch('/api/playlists', {
                method: 'POST',
                headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, emoji: selectedModalEmoji }),
            });
            if (res.ok) {
                const data = await res.json();
                const createdPl = data.playlist;
                const pendingFid = pendingAddFileIdAfterCreate;
                pendingAddFileIdAfterCreate = null;
                userPlaylists.push(createdPl);
                if (pendingFid) {
                    try {
                        const addRes = await fetch(`/api/playlists/${createdPl.id}/tracks`, {
                            method: 'POST',
                            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({ file_ids: [pendingFid] }),
                        });
                        if (addRes.ok) {
                            createdPl.track_ids = [pendingFid];
                        }
                    } catch (e) {}
                }
                closePlaylistModal();
                selectPlaylistTab(createdPl.id, true);
                haptic('medium');
            } else {
                const err = await res.json().catch(() => ({}));
                if (err.error && tg.showAlert) tg.showAlert(err.error);
            }
        }
    } catch (e) {
    } finally {
        plModalSaveBtn.disabled = false;
    }
});

plEditBtn.addEventListener('click', () => {
    const pl = getActiveCustomPlaylist();
    closePlaylistActions();
    if (pl) openPlaylistModal(pl);
});

plDeleteBtn.addEventListener('click', async () => {
    const pl = getActiveCustomPlaylist();
    closePlaylistActions();
    if (!pl) return;
    const doDelete = async () => {
        try {
            const res = await fetch(`/api/playlists/${pl.id}`, {
                method: 'DELETE',
                headers: authHeaders(),
            });
            if (res.ok) {
                userPlaylists = userPlaylists.filter(p => p.id !== pl.id);
                haptic('medium');
                selectPlaylistTab('all', true);
            }
        } catch (e) {}
    };
    if (tg.showConfirm) {
        tg.showConfirm(`Delete playlist "${pl.name}"? Tracks will remain in "All".`, (ok) => {
            if (ok) doDelete();
        });
    } else if (confirm(`Delete playlist "${pl.name}"?`)) {
        doDelete();
    }
});

function renderPickerTracks() {
    const q = addTracksSearch.value.trim().toLowerCase();
    const list = allTracks.filter(t =>
        (t.title && t.title.toLowerCase().includes(q)) ||
        (t.performer && t.performer.toLowerCase().includes(q))
    );

    if (list.length === 0) {
        addTracksList.innerHTML = `<div class="empty-state" style="padding:24px 12px;">No tracks found</div>`;
        return;
    }

    addTracksList.innerHTML = '';
    list.forEach((track) => {
        const selected = pickerSelectedIds.has(track.file_id);
        const row = document.createElement('div');
        row.className = `picker-row ${selected ? 'selected' : ''}`;
        row.innerHTML = `
            <div class="picker-check">✓</div>
            <div class="picker-info">
                <div class="picker-title">${escapeHtml(track.title || track.name)}</div>
                <div class="picker-artist">${escapeHtml(track.performer || 'Spotify')}</div>
            </div>
        `;
        row.addEventListener('click', () => {
            if (pickerSelectedIds.has(track.file_id)) {
                pickerSelectedIds.delete(track.file_id);
                row.classList.remove('selected');
            } else {
                pickerSelectedIds.add(track.file_id);
                row.classList.add('selected');
            }
            haptic('light');
        });
        addTracksList.appendChild(row);
    });
}

function openAddTracksModal() {
    const pl = getActiveCustomPlaylist();
    if (!pl) return;
    pickerSelectedIds = new Set(pl.track_ids);
    addTracksTitle.textContent = `${pl.emoji || '🎧'} ${pl.name}`;
    addTracksSearch.value = '';
    renderPickerTracks();

    isAddTracksModalOpen = true;
    document.body.classList.add('settings-open');
    addTracksBackdrop.classList.add('open');
    addTracksBackdrop.setAttribute('aria-hidden', 'false');
    haptic('light');
    syncTelegramBackButton();
}

function closeAddTracksModal() {
    if (!isAddTracksModalOpen) return;
    isAddTracksModalOpen = false;
    addTracksBackdrop.classList.remove('open');
    addTracksBackdrop.setAttribute('aria-hidden', 'true');
    if (!isSettingsOpen && !isPlModalOpen && !isPlActionsOpen && !isTrackPlaylistsModalOpen) {
        document.body.classList.remove('settings-open');
    }
    syncTelegramBackButton();
}

// ===== Quick "Add Track to Playlist" Modal (Swipe Right) =====
function renderTrackPlaylistsModalList() {
    const fileId = trackPlaylistsTargetFileId;
    if (!fileId) return;

    if (userPlaylists.length === 0) {
        trackPlaylistsList.innerHTML = `<div class="empty-state" style="padding:20px 10px;">No playlists yet — create your first one below</div>`;
        return;
    }

    trackPlaylistsList.innerHTML = '';
    userPlaylists.forEach((pl) => {
        const hasTrack = pl.track_ids.includes(fileId);
        const row = document.createElement('div');
        row.className = `picker-row ${hasTrack ? 'selected' : ''}`;
        row.innerHTML = `
            <div class="picker-check">✓</div>
            <div class="picker-info">
                <div class="picker-title">${escapeHtml(pl.emoji || '🎧')} ${escapeHtml(pl.name)}</div>
                <div class="picker-artist">${pl.track_ids.length} ${pl.track_ids.length === 1 ? 'track' : 'tracks'}</div>
            </div>
        `;
        row.addEventListener('click', async () => {
            const currentlyIn = pl.track_ids.includes(fileId);
            haptic('light');
            if (currentlyIn) {
                pl.track_ids = pl.track_ids.filter(id => id !== fileId);
                row.classList.remove('selected');
                row.querySelector('.picker-artist').textContent = `${pl.track_ids.length} ${pl.track_ids.length === 1 ? 'track' : 'tracks'}`;
                renderPlaylistTabs();
                if (activePlaylistId === pl.id) applySearchFilter();
                fetch(`/api/playlists/${pl.id}/tracks?file_id=${encodeURIComponent(fileId)}`, {
                    method: 'DELETE',
                    headers: authHeaders(),
                }).catch(() => {});
            } else {
                pl.track_ids = [fileId, ...pl.track_ids];
                row.classList.add('selected');
                row.querySelector('.picker-artist').textContent = `${pl.track_ids.length} ${pl.track_ids.length === 1 ? 'track' : 'tracks'}`;
                renderPlaylistTabs();
                if (activePlaylistId === pl.id) applySearchFilter();
                fetch(`/api/playlists/${pl.id}/tracks`, {
                    method: 'POST',
                    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ file_ids: [fileId] }),
                }).catch(() => {});
            }
        });
        trackPlaylistsList.appendChild(row);
    });
}

function openTrackPlaylistsModal(fileId) {
    const track = allTracks.find(t => t.file_id === fileId);
    if (!track) return;
    trackPlaylistsTargetFileId = fileId;
    trackPlaylistsSubtitle.textContent = `${track.title || track.name} — ${track.performer || 'Spotify'}`;
    renderTrackPlaylistsModalList();

    isTrackPlaylistsModalOpen = true;
    document.body.classList.add('settings-open');
    trackPlaylistsBackdrop.classList.add('open');
    trackPlaylistsBackdrop.setAttribute('aria-hidden', 'false');
    syncTelegramBackButton();
}

function closeTrackPlaylistsModal() {
    if (!isTrackPlaylistsModalOpen) return;
    isTrackPlaylistsModalOpen = false;
    trackPlaylistsTargetFileId = null;
    trackPlaylistsBackdrop.classList.remove('open');
    trackPlaylistsBackdrop.setAttribute('aria-hidden', 'true');
    if (!isSettingsOpen && !isPlModalOpen && !isAddTracksModalOpen && !isPlActionsOpen) {
        document.body.classList.remove('settings-open');
    }
    syncTelegramBackButton();
}

trackPlaylistsCloseBtn.addEventListener('click', closeTrackPlaylistsModal);
trackPlaylistsBackdrop.addEventListener('click', (e) => {
    if (e.target === trackPlaylistsBackdrop) closeTrackPlaylistsModal();
});
trackPlaylistsCreateBtn.addEventListener('click', () => {
    const fid = trackPlaylistsTargetFileId;
    closeTrackPlaylistsModal();
    pendingAddFileIdAfterCreate = fid;
    openPlaylistModal(null);
});

// ===== Track Long-Press Action Sheet =====
function openTrackActions(fileId) {
    const track = allTracks.find(t => t.file_id === fileId);
    if (!track || isTrackActionsOpen) return;
    trackActionsTargetFileId = fileId;
    trackActionsTitle.textContent = track.title || track.name;
    trackActionsSubtitle.textContent = track.performer || 'Spotify';
    trackActDeleteLabel.textContent = activePlaylistId === 'all' ? 'Delete track' : 'Remove from playlist';
    if (typeof updateTrackOfflineActionLabel === 'function') {
        updateTrackOfflineActionLabel(fileId);
    }

    const trackActionsSheetEl = document.getElementById('trackActionsSheet');
    if (trackActionsSheetEl) {
        trackActionsSheetEl.style.transform = '';
        trackActionsSheetEl.classList.remove('dragging');
    }

    isTrackActionsOpen = true;
    document.body.classList.add('settings-open');
    trackActionsBackdrop.classList.add('open');
    trackActionsBackdrop.setAttribute('aria-hidden', 'false');
    haptic('medium');
    syncTelegramBackButton();
}

function closeTrackActions() {
    if (!isTrackActionsOpen) return;
    isTrackActionsOpen = false;
    trackActionsTargetFileId = null;
    const trackActionsSheetEl = document.getElementById('trackActionsSheet');
    if (trackActionsSheetEl) {
        trackActionsSheetEl.style.transform = '';
        trackActionsSheetEl.classList.remove('dragging');
    }
    trackActionsBackdrop.classList.remove('open');
    trackActionsBackdrop.setAttribute('aria-hidden', 'true');
    if (!isSettingsOpen && !isPlModalOpen && !isAddTracksModalOpen && !isPlActionsOpen && !isTrackPlaylistsModalOpen) {
        document.body.classList.remove('settings-open');
    }
    syncTelegramBackButton();
}

(function bindTrackActionsSheetGestures() {
    const sheet = document.getElementById('trackActionsSheet');
    if (!sheet) return;
    if (typeof bindMouseSheetDrag === 'function') {
        bindMouseSheetDrag(sheet, () => isTrackActionsOpen, closeTrackActions);
    }

    let startY = 0;
    let startTime = 0;
    let deltaY = 0;
    let active = false;
    let dragging = false;
    let rafId = null;

    function renderFrame() {
        rafId = null;
        if (!dragging) return;
        sheet.style.transform = `translate3d(0, ${Math.max(0, deltaY)}px, 0)`;
    }

    sheet.addEventListener('touchstart', (e) => {
        if (!isTrackActionsOpen || e.touches.length !== 1) return;
        if (sheet.scrollTop > 0 && !e.target.closest('.settings-header, .settings-handle')) return;
        startY = e.touches[0].clientY;
        startTime = Date.now();
        deltaY = 0;
        active = true;
        dragging = false;
    }, { passive: true });

    sheet.addEventListener('touchmove', (e) => {
        if (!active) return;
        const dy = e.touches[0].clientY - startY;
        if (!dragging) {
            if (dy < 8) {
                if (dy < -8) active = false;
                return;
            }
            if (sheet.scrollTop > 0 && !e.target.closest('.settings-header, .settings-handle')) {
                active = false;
                return;
            }
            dragging = true;
            sheet.classList.add('dragging');
        }
        if (e.cancelable) e.preventDefault();
        deltaY = Math.max(0, dy);
        if (rafId === null) rafId = requestAnimationFrame(renderFrame);
    }, { passive: false });

    function finishSwipe() {
        if (!active) return;
        active = false;
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        if (!dragging) return;
        dragging = false;
        sheet.classList.remove('dragging');
        const elapsed = Math.max(1, Date.now() - startTime);
        const vy = deltaY / elapsed;
        if (deltaY > 75 || (deltaY > 36 && vy > 0.45)) {
            haptic('light');
            closeTrackActions();
        } else {
            sheet.style.transform = '';
        }
        deltaY = 0;
    }

    sheet.addEventListener('touchend', finishSwipe, { passive: true });
    sheet.addEventListener('touchcancel', finishSwipe, { passive: true });
})();

trackActionsCloseBtn.addEventListener('click', closeTrackActions);
trackActionsBackdrop.addEventListener('click', (e) => {
    if (e.target === trackActionsBackdrop) closeTrackActions();
});
trackActPlaylistBtn.addEventListener('click', () => {
    const fid = trackActionsTargetFileId;
    closeTrackActions();
    if (fid) openTrackPlaylistsModal(fid);
});
const trackActShareBtn = document.getElementById('trackActShareBtn');
if (trackActShareBtn) {
    trackActShareBtn.addEventListener('click', () => {
        const fid = trackActionsTargetFileId;
        closeTrackActions();
        if (fid) shareTrackByFileId(fid);
    });
}
trackActSendBtn.addEventListener('click', () => {
    const fid = trackActionsTargetFileId;
    closeTrackActions();
    if (fid) sendToChat(fid);
});
trackActDeleteBtn.addEventListener('click', () => {
    const fid = trackActionsTargetFileId;
    closeTrackActions();
    if (fid) deleteTrack(fid);
});

plAddTracksBtn.addEventListener('click', () => {
    closePlaylistActions();
    openAddTracksModal();
});
addTracksCloseBtn.addEventListener('click', closeAddTracksModal);
addTracksBackdrop.addEventListener('click', (e) => {
    if (e.target === addTracksBackdrop) closeAddTracksModal();
});
addTracksSearch.addEventListener('input', renderPickerTracks);

addTracksSaveBtn.addEventListener('click', async () => {
    const pl = getActiveCustomPlaylist();
    if (!pl) return;
    const prevSet = new Set(pl.track_ids);
    const toAdd = [...pickerSelectedIds].filter(id => !prevSet.has(id));
    const toRemove = [...prevSet].filter(id => !pickerSelectedIds.has(id));

    addTracksSaveBtn.disabled = true;
    try {
        if (toAdd.length > 0) {
            await fetch(`/api/playlists/${pl.id}/tracks`, {
                method: 'POST',
                headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ file_ids: toAdd }),
            });
        }
        for (const fid of toRemove) {
            await fetch(`/api/playlists/${pl.id}/tracks?file_id=${encodeURIComponent(fid)}`, {
                method: 'DELETE',
                headers: authHeaders(),
            });
        }
        pl.track_ids = [...toAdd.reverse(), ...pl.track_ids.filter(id => pickerSelectedIds.has(id))];
        closeAddTracksModal();
        renderPlaylistTabs();
        applySearchFilter();
        haptic('medium');
    } catch (e) {
    } finally {
        addTracksSaveBtn.disabled = false;
    }
});

async function loadPlaylist() {
    await initOfflineStore();

    // 1. Мгновенно показываем сохранённый снапшот из IndexedDB (0 мс, без мелькания скелетонов)
    let renderedFromSnapshot = false;
    const snap = await loadOfflineLibrarySnapshot();
    if (snap && Array.isArray(snap.tracks) && snap.tracks.length > 0) {
        allTracks = snap.tracks;
        userPlaylists = Array.isArray(snap.playlists) ? snap.playlists : [];
        renderPlaylistTabs();
        filteredTracks = getSortedTracks(getTracksForActivePlaylist());
        renderTracks({ animateEntrance: false });
        restoreLastTrackIfEnabled();
        renderedFromSnapshot = true;
    }

    // 2. Если кэша ещё нет — показываем скелетон только при реально долгой загрузке (>350 мс)
    let skeletonTimer = null;
    if (!renderedFromSnapshot) {
        skeletonTimer = setTimeout(() => {
            if (!allTracks.length && trackListEl && !trackListEl.children.length) {
                renderSkeleton();
            }
        }, 350);
    }

    try {
        const [resTracks, resPlaylists] = await Promise.all([
            fetch('/api/playlist', { headers: authHeaders(), credentials: 'same-origin' }),
            fetch('/api/playlists', { headers: authHeaders(), credentials: 'same-origin' }),
        ]);
        clearTimeout(skeletonTimer);

        if (resTracks.status === 401) {
            trackListEl.innerHTML = `<div class="empty-state">Open your playlist in the Telegram bot or get a login link with <b>/app</b>.</div>`;
            return;
        }
        if (!resTracks.ok) {
            throw new Error(`HTTP ${resTracks.status}`);
        }
        const data = await resTracks.json();
        const nextTracks = data.tracks || [];
        const nextPlaylists = resPlaylists.ok ? ((await resPlaylists.json()).playlists || []) : userPlaylists;

        const tracksChanged = !renderedFromSnapshot || getTracksSignature(nextTracks) !== getTracksSignature(allTracks);
        const playlistsChanged = !renderedFromSnapshot || JSON.stringify(nextPlaylists) !== JSON.stringify(userPlaylists);

        allTracks = nextTracks;
        userPlaylists = nextPlaylists;
        setOfflineMode(false);
        saveOfflineLibrarySnapshot(allTracks, userPlaylists);

        // Всегда обновляем filteredTracks, чтобы подтянуть свежие подписанные stream_url / cover_url
        // даже когда список треков из IndexedDB-снэпшота не изменился
        filteredTracks = getSortedTracks(getTracksForActivePlaylist());

        if (tracksChanged || playlistsChanged) {
            renderPlaylistTabs();
            renderTracks({ animateEntrance: !renderedFromSnapshot });
        }
        // Если текущий трек на паузе со старым токеном из снэпшота — тихо освежим audio.src
        if (currentFileId && audio.paused && !offlineAudioIds.has(currentFileId)) {
            const freshCurrent = allTracks.find(t => t.file_id === currentFileId);
            if (freshCurrent && freshCurrent.stream_url && !audio.src.endsWith(freshCurrent.stream_url)) {
                const prevTime = audio.currentTime || 0;
                if (prevTime > 0 && pendingResumeTime === null) pendingResumeTime = prevTime;
                audio.src = freshCurrent.stream_url;
            }
        }
        preloadAllTrackCovers(allTracks);
        if (!getStartupSharedTrackId()) {
            restoreLastTrackIfEnabled();
        }
        startPlaylistLiveSync();
        checkStartupSharedTrack();
    } catch (err) {
        clearTimeout(skeletonTimer);
        if (renderedFromSnapshot) {
            setOfflineMode(true);
        } else {
            trackListEl.innerHTML = `<div class="empty-state">No internet connection and no saved offline tracks</div>`;
        }
    }
}

let isSilentRefreshing = false;
let lastSilentRefreshAt = 0;

function getTracksSignature(list) {
    return (list || []).map(t => `${t.file_id}|${t.title || ''}|${t.performer || ''}`).join('\n');
}

async function refreshPlaylistSilently(highlightFileId = null, force = false) {
    if (isSilentRefreshing || !navigator.onLine) return;
    const now = Date.now();
    if (!force && now - lastSilentRefreshAt < 1800) return;
    isSilentRefreshing = true;
    lastSilentRefreshAt = now;
    try {
        const [resTracks, resPlaylists] = await Promise.all([
            fetch('/api/playlist', { headers: authHeaders(), credentials: 'same-origin' }),
            fetch('/api/playlists', { headers: authHeaders(), credentials: 'same-origin' }),
        ]);
        if (!resTracks.ok) return;
        const data = await resTracks.json();
        const nextTracks = data.tracks || [];
        const nextPlaylists = resPlaylists.ok ? ((await resPlaylists.json()).playlists || []) : userPlaylists;
        saveOfflineLibrarySnapshot(nextTracks, nextPlaylists);

        const tracksChanged = getTracksSignature(nextTracks) !== getTracksSignature(allTracks);
        const playlistsChanged = JSON.stringify(nextPlaylists) !== JSON.stringify(userPlaylists);

        // Всегда обновляем allTracks и filteredTracks ради свежих подписанных stream_url (exp/sig)
        allTracks = nextTracks;
        userPlaylists = nextPlaylists;

        const query = (searchInput ? searchInput.value : '').trim().toLowerCase();
        const base = getTracksForActivePlaylist();
        const nextFiltered = query
            ? base.filter(t =>
                (t.title || '').toLowerCase().includes(query) ||
                (t.performer || '').toLowerCase().includes(query) ||
                (t.name || '').toLowerCase().includes(query)
            )
            : base;
        filteredTracks = getSortedTracks(nextFiltered);

        if (currentFileId && audio.paused && !offlineAudioIds.has(currentFileId)) {
            const freshCurrent = allTracks.find(t => t.file_id === currentFileId);
            if (freshCurrent && freshCurrent.stream_url && !audio.src.endsWith(freshCurrent.stream_url)) {
                const prevTime = audio.currentTime || 0;
                if (prevTime > 0 && pendingResumeTime === null) pendingResumeTime = prevTime;
                audio.src = freshCurrent.stream_url;
            }
        }

        if (!tracksChanged && !playlistsChanged) return;

        renderPlaylistTabs();
        renderTracks({ animateEntrance: false, highlightFileId: highlightFileId || null });
        if (isShuffle) rebuildShuffleQueue();
    } catch (e) {
    } finally {
        isSilentRefreshing = false;
    }
}

function connectPlaylistEvents() {
    if (typeof ensureRealtimeSocket === 'function') {
        ensureRealtimeSocket().catch(() => {});
    }
}

let playlistLiveSyncStarted = false;
function startPlaylistLiveSync() {
    if (playlistLiveSyncStarted) return;
    playlistLiveSyncStarted = true;
    connectPlaylistEvents();

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            refreshPlaylistSilently(null, false);
            connectPlaylistEvents();
        }
    });
    window.addEventListener('focus', () => {
        refreshPlaylistSilently(null, false);
    });
    window.addEventListener('online', () => {
        refreshPlaylistSilently(null, false);
        connectPlaylistEvents();
    });
    try {
        if (tg && typeof tg.onEvent === 'function') {
            tg.onEvent('activated', () => {
                refreshPlaylistSilently(null, false);
                connectPlaylistEvents();
            });
        }
    } catch (e) {}
}

const preloadedCoverUrls = new Set();
const preloadingCoverUrls = new Set();
const coverPreloadQueue = [];
let coverPreloadActive = 0;
const COVER_PRELOAD_CONCURRENCY = 6;
const COVER_PRELOAD_MAX = 300;

function pumpCoverPreloadQueue() {
    while (coverPreloadActive < COVER_PRELOAD_CONCURRENCY && coverPreloadQueue.length > 0) {
        const url = coverPreloadQueue.shift();
        if (!url || preloadedCoverUrls.has(url) || preloadingCoverUrls.has(url)) continue;
        preloadingCoverUrls.add(url);
        coverPreloadActive += 1;

        const img = new Image();
        img.decoding = 'async';
        const done = (ok) => {
            preloadingCoverUrls.delete(url);
            if (ok) preloadedCoverUrls.add(url);
            coverPreloadActive = Math.max(0, coverPreloadActive - 1);
            pumpCoverPreloadQueue();
        };
        img.onload = () => done(true);
        img.onerror = () => done(false);
        img.src = url;
    }
}

function preloadAllTrackCovers(tracks, forcedWidth = null) {
    if (!Array.isArray(tracks) || !tracks.length || !navigator.onLine) return;
    const isGrid = document.body.classList.contains('view-bento-grid');
    const w = forcedWidth || (isGrid ? 256 : 128);
    let queued = 0;

    for (const t of tracks) {
        if (queued >= COVER_PRELOAD_MAX) break;
        if (!t || !t.cover_url) continue;
        const url = `${t.cover_url}&w=${w}`;
        if (preloadedCoverUrls.has(url) || preloadingCoverUrls.has(url)) continue;
        coverPreloadQueue.push(url);
        queued += 1;
    }
    pumpCoverPreloadQueue();
}

function getTrackShareId(track) {
    if (!track) return '';
    if (track.share_id) return String(track.share_id);
    try {
        const parsed = new URL(track.stream_url || '', window.location.origin);
        const id = parsed.searchParams.get('id');
        if (id && /^\d+$/.test(id)) return id;
    } catch (e) {}
    return '';
}

async function shareTrackByFileId(fileId) {
    const track = allTracks.find((t) => t.file_id === fileId);
    if (!track) return;
    const shareId = getTrackShareId(track);
    if (!shareId) return;

    haptic('light');

    // 1. Нативная отправка аудио-трека с кнопкой «Listen in SpotyBoty» (Telegram Bot API 8.0+ tg.shareMessage)
    // На Linux tdesktop tg.shareMessage крашит/ломает WebKitGTK-окно, поэтому там используем стабильный t.me/share/url с OG-обложкой
    const isLinuxTdesktop = Boolean(tg && tg.platform === 'tdesktop' && /Linux/i.test(navigator.userAgent || ''));
    if (!isLinuxTdesktop && tg && typeof tg.shareMessage === 'function' && tg.initData) {
        try {
            const res = await fetch('/api/shared_track/prepare', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeaders() },
                credentials: 'same-origin',
                body: JSON.stringify({ share_id: Number(shareId) }),
            });
            if (res.ok) {
                const data = await res.json();
                if (data && data.prepared_id) {
                    tg.shareMessage(data.prepared_id);
                    return;
                }
            }
        } catch (e) {}
    }

    // 2. Фолбэк (старый Telegram / PWA в браузере): OpenGraph-ссылка с обложкой трека
    const shareLink = `${window.location.origin}/t/${shareId}`;
    const label = `🎧 ${track.performer || 'Spotify'} — ${track.title || track.name || 'Track'}`;
    const tgShareUrl = `https://t.me/share/url?url=${encodeURIComponent(shareLink)}&text=${encodeURIComponent(label)}`;

    if (tg && typeof tg.openTelegramLink === 'function' && tg.initData) {
        tg.openTelegramLink(tgShareUrl);
    } else if (navigator.share) {
        navigator.share({ title: label, url: shareLink }).catch(() => {});
    } else {
        try {
            await navigator.clipboard.writeText(shareLink);
            if (typeof showUndoToast === 'function') {
                showUndoToast('Track link copied!', null);
            }
        } catch (e) {
            window.open(tgShareUrl, '_blank');
        }
    }
}

let startupSharedTrackChecked = false;
let currentSharedTrack = null;

function getStartupSharedTrackId() {
    const sp = new URLSearchParams(window.location.search);
    const candidates = [
        tg?.initDataUnsafe?.start_param,
        sp.get('tgWebAppStartParam'),
        sp.get('startapp'),
    ];
    if (tg?.initData) {
        try {
            candidates.push(new URLSearchParams(tg.initData).get('start_param'));
        } catch (e) {}
    }
    if (window.location.hash && window.location.hash.length > 1) {
        try {
            const hp = new URLSearchParams(window.location.hash.slice(1));
            candidates.push(hp.get('tgWebAppStartParam'));
            const hd = hp.get('tgWebAppData');
            if (hd) candidates.push(new URLSearchParams(hd).get('start_param'));
        } catch (e) {}
    }
    for (const raw of candidates) {
        if (!raw) continue;
        const s = String(raw).trim();
        if (s.startsWith('track_') && /^\d+$/.test(s.slice(6))) {
            return s.slice(6);
        }
    }
    const direct = (sp.get('track') || '').trim();
    return /^\d+$/.test(direct) ? direct : '';
}

function hideSharedTrackBanner() {
    const banner = document.getElementById('sharedTrackBanner');
    if (banner) banner.style.display = 'none';
    currentSharedTrack = null;
}

function showSharedTrackBanner(track) {
    const banner = document.getElementById('sharedTrackBanner');
    const coverEl = document.getElementById('sharedTrackCover');
    const titleEl = document.getElementById('sharedTrackTitle');
    const artistEl = document.getElementById('sharedTrackArtist');
    const playBtn = document.getElementById('sharedTrackPlayBtn');
    const saveBtn = document.getElementById('sharedTrackSaveBtn');
    const closeBtn = document.getElementById('sharedTrackCloseBtn');
    if (!banner || !track) return;

    currentSharedTrack = track;
    if (coverEl) {
        coverEl.src = track.cover_url ? `${track.cover_url}&w=128` : '';
        coverEl.style.visibility = track.cover_url ? 'visible' : 'hidden';
    }
    if (titleEl) titleEl.textContent = track.title || 'Track';
    if (artistEl) artistEl.textContent = track.performer || 'Spotify';
    if (saveBtn) {
        saveBtn.disabled = Boolean(track.in_playlist);
        saveBtn.textContent = track.in_playlist ? 'Saved ✓' : '+ Save';
    }
    banner.style.display = 'flex';

    if (playBtn && !playBtn.dataset.bound) {
        playBtn.dataset.bound = '1';
        playBtn.addEventListener('click', () => {
            if (!currentSharedTrack) return;
            haptic('light');
            if (typeof playTrackById === 'function') {
                playTrackById(currentSharedTrack.file_id, false);
            }
        });
    }
    if (saveBtn && !saveBtn.dataset.bound) {
        saveBtn.dataset.bound = '1';
        saveBtn.addEventListener('click', async () => {
            if (!currentSharedTrack || saveBtn.disabled) return;
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving...';
            try {
                const res = await fetch('/api/shared_track/save', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', ...authHeaders() },
                    credentials: 'same-origin',
                    body: JSON.stringify({ share_id: currentSharedTrack.share_id }),
                });
                if (res.ok) {
                    currentSharedTrack.in_playlist = true;
                    saveBtn.textContent = 'Saved ✓';
                    haptic('medium');
                    if (typeof refreshPlaylistSilently === 'function') {
                        refreshPlaylistSilently(currentSharedTrack.file_id, true);
                    }
                    setTimeout(hideSharedTrackBanner, 1200);
                } else {
                    saveBtn.disabled = false;
                    saveBtn.textContent = '+ Save';
                }
            } catch (e) {
                saveBtn.disabled = false;
                saveBtn.textContent = '+ Save';
            }
        });
    }
    if (closeBtn && !closeBtn.dataset.bound) {
        closeBtn.dataset.bound = '1';
        closeBtn.addEventListener('click', hideSharedTrackBanner);
    }
}

async function checkStartupSharedTrack() {
    if (startupSharedTrackChecked) return;
    startupSharedTrackChecked = true;
    const shareId = getStartupSharedTrackId();
    if (!shareId) return;

    try {
        const cleanUrl = new URL(window.location.href);
        if (cleanUrl.searchParams.has('track')) {
            cleanUrl.searchParams.delete('track');
            window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
        }
    } catch (e) {}

    try {
        const res = await fetch(`/api/shared_track?id=${encodeURIComponent(shareId)}`, {
            headers: authHeaders(),
            credentials: 'same-origin',
        });
        if (!res.ok) return;
        const data = await res.json();
        const track = data?.track;
        if (!track || !track.file_id) return;

        // Если трека ещё нет в allTracks — временно добавим в память, чтобы нативный плеер смог его играть
        const existsInLib = allTracks.some((t) => t.file_id === track.file_id);
        if (!existsInLib) {
            allTracks = [{ ...track, in_all: false }, ...allTracks];
            showSharedTrackBanner(track);
        }
        if (typeof playTrackById === 'function') {
            playTrackById(track.file_id, existsInLib);
            // Если WebView (iOS / Desktop) заблокировал автоплей до первого касания —
            // подхватим воспроизведение на первом же тапе по экрану
            setTimeout(() => {
                if (audio && audio.paused && currentFileId === track.file_id) {
                    const resumeOnFirstTap = () => {
                        document.removeEventListener('pointerdown', resumeOnFirstTap, true);
                        if (audio && audio.paused && currentFileId === track.file_id) {
                            audio.play().catch(() => {});
                        }
                    };
                    document.addEventListener('pointerdown', resumeOnFirstTap, { capture: true, once: true });
                }
            }, 350);
        }
    } catch (e) {}
}

function renderTracks(options = {}) {
    const { animateEntrance = false, highlightFileId = null } = options;
    const activePl = getActiveCustomPlaylist();

    if (filteredTracks.length === 0) {
        if (activePl && !searchInput.value.trim()) {
            trackListEl.innerHTML = `
                <div class="empty-state">
                    <div>Playlist "${escapeHtml(activePl.name)}" is empty</div>
                    <button id="emptyAddTracksBtn" class="empty-cta-btn" type="button">Add tracks</button>
                </div>
            `;
            const emptyBtn = document.getElementById('emptyAddTracksBtn');
            if (emptyBtn) emptyBtn.addEventListener('click', openAddTracksModal);
        } else {
            trackListEl.innerHTML = `<div class="empty-state">Playlist is empty</div>`;
        }
        return;
    }

    trackListEl.innerHTML = '';
    const isPaused = audio.paused;
    const canReorderTracks = Boolean(userSettings.dragReorder) && Boolean(activePl) && !searchInput.value.trim() && (userSettings.sortOrder === 'newest' || !userSettings.sortOrder);
    const deleteSwipeLabel = activePl ? 'Remove' : 'Delete';

    const isMosaicView = document.body.classList.contains('view-bento-grid');
    filteredTracks.forEach((track, idx) => {
        const isCurrent = currentFileId !== null && currentFileId === track.file_id;
        const wrap = document.createElement('div');
        const wrapClasses = ['track-swipe-wrap'];
        if (animateEntrance && idx < 14) {
            wrapClasses.push('entering');
            wrap.style.setProperty('--enter-idx', idx);
        }
        if (highlightFileId && track.file_id === highlightFileId) {
            wrapClasses.push('restoring');
        }
        wrap.className = wrapClasses.join(' ');
        wrap.dataset.fileId = track.file_id;

        const thumbWidth = isMosaicView ? 256 : 128;
        const coverUrl = track.cover_url ? `${track.cover_url}&w=${thumbWidth}` : '';
        const isCoverReady = Boolean(coverUrl && preloadedCoverUrls.has(coverUrl));
        const imgLoadingAttr = (isCoverReady || idx < 16) ? 'eager' : 'lazy';
        const imgDecodingAttr = isCoverReady ? 'sync' : 'async';
        const eqHtml = isCurrent
            ? `<div class="eq-overlay ${isPaused ? 'paused' : ''}"><span></span><span></span><span></span></div>`
            : '';
        const dragHandleHtml = canReorderTracks
            ? `<div class="drag-handle" aria-label="Drag to reorder"><svg class="ios-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M5 9h14M5 15h14"/></svg></div>`
            : '';

        const isSavedOffline = offlineAudioIds.has(track.file_id);
        const offlineBadgeHtml = isSavedOffline
            ? `<span class="offline-badge" aria-label="Available offline">↓</span>`
            : '';
        const unavailableClass = (isOfflineMode && !isSavedOffline) ? 'offline-unavailable' : '';

        wrap.innerHTML = `
            <div class="swipe-bg" aria-hidden="true">
                <div class="swipe-action swipe-action-left">To playlist</div>
                <div class="swipe-action swipe-action-right">${deleteSwipeLabel}</div>
            </div>
            <div class="track-item ${isCurrent ? 'active' : ''} ${unavailableClass}" data-file-id="${escapeHtml(track.file_id)}">
                ${dragHandleHtml}
                <div class="cover-wrapper">
                    <img src="${coverUrl}" alt="" loading="${imgLoadingAttr}" decoding="${imgDecodingAttr}"
                         onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
                    <span class="cover-fallback" style="display:none;"><svg class="ios-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 17.5V6.2l11-2.2v11.3"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="17.5" cy="15.3" r="2.5"/></svg></span>
                    ${eqHtml}
                </div>
                <div class="track-info">
                    <div class="track-title">${offlineBadgeHtml}${escapeHtml(track.title || track.name)}</div>
                    <div class="track-artist"><button type="button" class="track-artist-btn" data-action="artist">${escapeHtml(track.performer || 'Spotify')}</button></div>
                </div>
                <div class="track-actions">
                    <button class="icon-btn" aria-label="Send to chat" data-action="send">
                        <svg class="ios-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.4 3.6L3.6 9.9a.7.7 0 0 0 0 1.3l6.8 2.4 2.4 6.8a.7.7 0 0 0 1.3 0l6.3-16.8Z"/><path d="M10.4 13.6l9.6-9.6"/></svg>
                    </button>
                    <button class="icon-btn delete" aria-label="${deleteSwipeLabel}" data-action="delete">
                        <svg class="ios-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 7h15M9.5 7V5.2a1.2 1.2 0 0 1 1.2-1.2h2.6a1.2 1.2 0 0 1 1.2 1.2V7m-8 0l.8 11.4a1.8 1.8 0 0 0 1.8 1.6h5.8a1.8 1.8 0 0 0 1.8-1.6L17.5 7M10 11v5M14 11v5"/></svg>
                    </button>
                </div>
            </div>
        `;

        const item = wrap.querySelector('.track-item');
        item.addEventListener('click', (e) => {
            if (suppressNextTrackClick) {
                suppressNextTrackClick = false;
                return;
            }
            if (e.target.closest('.drag-handle')) return;
            const btn = e.target.closest('button');
            if (btn) {
                e.stopPropagation();
                const action = btn.dataset.action;
                if (action === 'artist' && typeof openArtistTopTracks === 'function') {
                    openArtistTopTracks(track.performer || '');
                    return;
                }
                if (action === 'send') sendToChat(track.file_id);
                if (action === 'delete') deleteTrack(track.file_id);
                return;
            }
            playbackQueueIds = filteredTracks.map(t => t.file_id);
            if (isShuffle) rebuildShuffleQueue();
            playTrackById(track.file_id, true);
            if (userSettings.autoOpenPlayer) {
                openFullPlayer();
            }
        });

        trackListEl.appendChild(wrap);
    });
}

// ===== Track Card Long-Press (Context Menu) & Optional Swipe =====
const CARD_SWIPE_THRESHOLD = 74;
let cardSwipeState = null;
let trackLongPressState = null;

function cancelTrackLongPress() {
    if (trackLongPressState) {
        if (trackLongPressState.timer) clearTimeout(trackLongPressState.timer);
        trackLongPressState = null;
    }
}

trackListEl.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.track-swipe-wrap')) {
        e.preventDefault();
    }
});

function resetCardSwipeVisual(state) {
    if (!state) return;
    state.itemEl.classList.remove('swiping');
    state.itemEl.style.transform = '';
    state.bgEl.classList.remove('visible', 'dir-right', 'dir-left', 'armed');
}

trackListEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (isFullPlayerOpen || isSettingsOpen || isPlActionsOpen || isPlModalOpen || isAddTracksModalOpen || isTrackPlaylistsModalOpen || isTrackActionsOpen) return;
    if ((typeof isDiscoverOpen !== 'undefined' && isDiscoverOpen) || (typeof isRoomModalOpen !== 'undefined' && isRoomModalOpen) || document.body.classList.contains('settings-open')) return;
    if (trackDragState) return;
    if (e.target.closest('.drag-handle, button')) return;
    const wrapEl = e.target.closest('.track-swipe-wrap');
    if (!wrapEl) return;
    const itemEl = wrapEl.querySelector('.track-item');
    const bgEl = wrapEl.querySelector('.swipe-bg');
    if (!itemEl || !bgEl) return;

    const fileId = wrapEl.dataset.fileId;

    // Долгий тап по карточке (360 мс) — открывает меню действий трека в любом режиме свайпа
    cancelTrackLongPress();
    const lpState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        timer: null,
    };
    lpState.timer = setTimeout(() => {
        if (trackLongPressState !== lpState) return;
        trackLongPressState = null;
        if (cardSwipeState && cardSwipeState.locked === 'horizontal') return;
        cardSwipeState = null;
        tabSwipeActive = false;
        suppressNextTrackClick = true;
        setTimeout(() => { suppressNextTrackClick = false; }, 320);
        openTrackActions(fileId);
    }, 360);
    trackLongPressState = lpState;

    // Свайп самой карточки работает только если выбран режим 'tracks'
    if (userSettings.swipeMode !== 'tracks') return;

    cardSwipeState = {
        pointerId: e.pointerId,
        wrapEl,
        itemEl,
        bgEl,
        fileId,
        startX: e.clientX,
        startY: e.clientY,
        dx: 0,
        locked: null,
        armed: false,
    };
});

trackListEl.addEventListener('pointermove', (e) => {
    if (trackLongPressState && e.pointerId === trackLongPressState.pointerId) {
        if (Math.abs(e.clientX - trackLongPressState.startX) > 8 || Math.abs(e.clientY - trackLongPressState.startY) > 8) {
            cancelTrackLongPress();
        }
    }
    if (!cardSwipeState || e.pointerId !== cardSwipeState.pointerId) return;
    const s = cardSwipeState;
    const dx = e.clientX - s.startX;
    const dy = e.clientY - s.startY;

    if (!s.locked) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.25) {
            s.locked = 'horizontal';
            cancelTrackLongPress();
            s.itemEl.classList.add('swiping');
            try { trackListEl.setPointerCapture(s.pointerId); } catch (err) {}
        } else {
            s.locked = 'vertical';
            cardSwipeState = null;
            return;
        }
    }

    if (s.locked !== 'horizontal') return;
    if (e.cancelable) e.preventDefault();

    const maxSwipe = 128;
    const clamped = Math.abs(dx) <= 92
        ? dx
        : Math.sign(dx) * Math.min(maxSwipe, 92 + (Math.abs(dx) - 92) * 0.35);
    s.dx = clamped;
    s.itemEl.style.transform = `translate3d(${clamped}px, 0, 0)`;

    const isRight = clamped > 0;
    s.bgEl.classList.add('visible');
    s.bgEl.classList.toggle('dir-right', isRight);
    s.bgEl.classList.toggle('dir-left', !isRight);

    const nowArmed = Math.abs(clamped) >= CARD_SWIPE_THRESHOLD;
    if (nowArmed !== s.armed) {
        s.armed = nowArmed;
        s.bgEl.classList.toggle('armed', nowArmed);
        if (nowArmed) haptic('light');
    }
});

function endCardSwipe(e, cancelled = false) {
    if (trackLongPressState && (!e || e.pointerId === trackLongPressState.pointerId)) {
        cancelTrackLongPress();
    }
    if (!cardSwipeState || (e && e.pointerId !== cardSwipeState.pointerId)) return;
    const s = cardSwipeState;
    cardSwipeState = null;

    if (s.locked !== 'horizontal') return;
    suppressNextTrackClick = true;
    setTimeout(() => { suppressNextTrackClick = false; }, 260);

    const triggered = !cancelled && Math.abs(s.dx) >= CARD_SWIPE_THRESHOLD;
    const isRight = s.dx > 0;

    resetCardSwipeVisual(s);

    if (triggered) {
        if (isRight) {
            haptic('medium');
            openTrackPlaylistsModal(s.fileId);
        } else {
            deleteTrack(s.fileId);
        }
    }
}

trackListEl.addEventListener('pointerup', (e) => endCardSwipe(e, false));
trackListEl.addEventListener('pointercancel', (e) => endCardSwipe(e, true));

// ===== Drag & Drop Reordering of Tracks inside Custom Playlists =====
let trackDragState = null;

function stopTrackDragAutoScroll() {
    if (trackDragState && trackDragState.scrollRafId !== null) {
        cancelAnimationFrame(trackDragState.scrollRafId);
        trackDragState.scrollRafId = null;
    }
}

function updateTrackDragPosition(clientY) {
    if (!trackDragState) return;
    const s = trackDragState;
    const dy = (clientY - s.anchorClientY) + (window.scrollY - s.anchorScrollY);
    s.wrapEl.style.transform = `translate3d(0, ${dy}px, 0)`;

    const children = Array.from(trackListEl.children);
    const curIdx = children.indexOf(s.wrapEl);
    if (curIdx === -1) return;

    const draggedRect = s.wrapEl.getBoundingClientRect();
    const draggedMidY = draggedRect.top + draggedRect.height / 2;

    if (curIdx > 0) {
        const prev = children[curIdx - 1];
        const prevRect = prev.getBoundingClientRect();
        if (draggedMidY < prevRect.top + prevRect.height / 2) {
            const beforeTop = s.wrapEl.getBoundingClientRect().top;
            trackListEl.insertBefore(s.wrapEl, prev);
            const afterTop = s.wrapEl.getBoundingClientRect().top;
            s.anchorClientY += (afterTop - beforeTop);
            const newDy = (clientY - s.anchorClientY) + (window.scrollY - s.anchorScrollY);
            s.wrapEl.style.transform = `translate3d(0, ${newDy}px, 0)`;
            haptic('light');
            return;
        }
    }

    if (curIdx < children.length - 1) {
        const next = children[curIdx + 1];
        const nextRect = next.getBoundingClientRect();
        if (draggedMidY > nextRect.top + nextRect.height / 2) {
            const beforeTop = s.wrapEl.getBoundingClientRect().top;
            trackListEl.insertBefore(s.wrapEl, next.nextSibling);
            const afterTop = s.wrapEl.getBoundingClientRect().top;
            s.anchorClientY += (afterTop - beforeTop);
            const newDy = (clientY - s.anchorClientY) + (window.scrollY - s.anchorScrollY);
            s.wrapEl.style.transform = `translate3d(0, ${newDy}px, 0)`;
            haptic('light');
        }
    }
}

function runTrackDragAutoScroll() {
    if (!trackDragState) return;
    const s = trackDragState;
    const edge = 80;
    let delta = 0;
    if (s.lastClientY < edge) {
        delta = -Math.ceil((edge - s.lastClientY) / 10);
    } else if (s.lastClientY > window.innerHeight - edge) {
        delta = Math.ceil((s.lastClientY - (window.innerHeight - edge)) / 10);
    }
    if (delta !== 0) {
        window.scrollBy(0, delta);
        updateTrackDragPosition(s.lastClientY);
        s.scrollRafId = requestAnimationFrame(runTrackDragAutoScroll);
    } else {
        s.scrollRafId = null;
    }
}

function finishTrackDrag() {
    if (!trackDragState) return;
    const s = trackDragState;
    stopTrackDragAutoScroll();
    trackDragState = null;

    s.wrapEl.classList.remove('drag-active');
    s.wrapEl.style.transform = '';
    suppressNextTrackClick = true;
    setTimeout(() => { suppressNextTrackClick = false; }, 220);

    const activePl = getActiveCustomPlaylist();
    if (!activePl) return;

    const newIds = Array.from(trackListEl.children)
        .map(el => el.dataset && el.dataset.fileId)
        .filter(Boolean);

    const changed = newIds.length === s.initialIds.length &&
        newIds.some((id, idx) => id !== s.initialIds[idx]);

    if (changed) {
        activePl.track_ids = newIds;
        filteredTracks = getSortedTracks(getTracksForActivePlaylist());
        fetch(`/api/playlists/${activePl.id}/reorder`, {
            method: 'PUT',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ file_ids: newIds }),
        }).catch(() => {});
        haptic('medium');
    }
}

trackListEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const handle = e.target.closest('.drag-handle');
    if (!handle) return;
    const wrapEl = handle.closest('.track-swipe-wrap');
    if (!wrapEl) return;

    if (e.cancelable) e.preventDefault();
    const initialIds = Array.from(trackListEl.children)
        .map(el => el.dataset && el.dataset.fileId)
        .filter(Boolean);

    trackDragState = {
        pointerId: e.pointerId,
        wrapEl,
        anchorClientY: e.clientY,
        anchorScrollY: window.scrollY,
        lastClientY: e.clientY,
        initialIds,
        scrollRafId: null,
    };

    wrapEl.classList.add('drag-active');
    try { trackListEl.setPointerCapture(e.pointerId); } catch (err) {}
    haptic('medium');
});

trackListEl.addEventListener('pointermove', (e) => {
    if (!trackDragState || e.pointerId !== trackDragState.pointerId) return;
    if (e.cancelable) e.preventDefault();
    trackDragState.lastClientY = e.clientY;
    updateTrackDragPosition(e.clientY);
    if (trackDragState.scrollRafId === null) {
        const edge = 80;
        if (e.clientY < edge || e.clientY > window.innerHeight - edge) {
            trackDragState.scrollRafId = requestAnimationFrame(runTrackDragAutoScroll);
        }
    }
});

trackListEl.addEventListener('pointerup', (e) => {
    if (trackDragState && e.pointerId === trackDragState.pointerId) {
        finishTrackDrag();
    }
});

trackListEl.addEventListener('pointercancel', (e) => {
    if (trackDragState && e.pointerId === trackDragState.pointerId) {
        finishTrackDrag();
    }
});

function setMarqueeText(el, text) {
    let inner = el.querySelector('.marquee-inner');
    if (!inner) {
        inner = document.createElement('span');
        inner.className = 'marquee-inner';
        el.textContent = '';
        el.appendChild(inner);
    }
    el.classList.remove('scrolling');
    el.style.removeProperty('--marquee-distance');
    el.style.removeProperty('--marquee-duration');
    inner.textContent = text;
    refreshMarquee(el);
}

function refreshMarquee(el) {
    const inner = el.querySelector('.marquee-inner');
    if (!inner) return;
    requestAnimationFrame(() => {
        const overflow = inner.scrollWidth - el.clientWidth;
        if (overflow > 4) {
            const distance = -(overflow + 14);
            const duration = Math.max(6, Math.min(18, (overflow / 32) + 4.5));
            el.style.setProperty('--marquee-distance', `${distance}px`);
            el.style.setProperty('--marquee-duration', `${duration.toFixed(1)}s`);
            el.classList.add('scrolling');
        } else {
            el.classList.remove('scrolling');
        }
    });
}

function refreshAllMarquees() {
    refreshMarquee(playerTitle);
    refreshMarquee(fpTitle);
    refreshMarquee(fpArtist);
}

window.addEventListener('resize', refreshAllMarquees);

let fpOpenTimer = null;

function openFullPlayer() {
    if (!currentFileId || isFullPlayerOpen) return;
    isFullPlayerOpen = true;
    if (fpOpenTimer) {
        clearTimeout(fpOpenTimer);
        fpOpenTimer = null;
    }

    // Запускаем чистый GPU-переход на следующем кадре без синхронного reflow
    fullPlayer.style.transform = '';
    fullPlayer.setAttribute('aria-hidden', 'false');
    applyTelegramTheme();
    requestAnimationFrame(() => {
        fullPlayer.classList.add('open');
    });

    haptic('light');
    syncTelegramBackButton();

    // Выполняем ПОСЛЕ полного завершения 440ms GPU-выезда (без overflow: hidden на body — 0 сдвига ширины)
    fpOpenTimer = setTimeout(() => {
        if (!isFullPlayerOpen) return;
        refreshAllMarquees();
        syncAmbientRuntime();
    }, 460);
}

function closeFullPlayer() {
    if (!isFullPlayerOpen) return;
    isFullPlayerOpen = false;
    syncAmbientRuntime();
    if (fpOpenTimer) {
        clearTimeout(fpOpenTimer);
        fpOpenTimer = null;
    }

    document.body.classList.remove('fp-open');
    fullPlayer.style.transform = '';
    fullPlayer.classList.remove('open', 'dragging');
    fullPlayer.setAttribute('aria-hidden', 'true');
    applyTelegramTheme();
    syncTelegramBackButton();

    setTimeout(() => {
        if (isFullPlayerOpen) return;
        applyTelegramTheme();
        scrollToActiveTrack();
    }, 370);
}

applyTelegramTheme();
try {
    tg.onEvent?.('themeChanged', applyTelegramTheme);
} catch (e) {}

try {
    tg.BackButton?.onClick(() => {
        if (isTrackActionsOpen) {
            closeTrackActions();
        } else if (isTrackPlaylistsModalOpen) {
            closeTrackPlaylistsModal();
        } else if (isAddTracksModalOpen) {
            closeAddTracksModal();
        } else if (isPlModalOpen) {
            closePlaylistModal();
        } else if (isPlActionsOpen) {
            closePlaylistActions();
        } else if (typeof isDiscoverOpen !== 'undefined' && isDiscoverOpen) {
            closeDiscoverModal();
        } else if (isStatsOpen) {
            closeStats();
        } else if (typeof isRoomModalOpen !== 'undefined' && isRoomModalOpen) {
            closeRoomModal();
        } else if (isSettingsOpen) {
            closeSettings();
        } else if (isFullPlayerOpen) {
            closeFullPlayer();
        }
    });
} catch (e) {}

window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        if (isTrackActionsOpen) closeTrackActions();
        else if (isTrackPlaylistsModalOpen) closeTrackPlaylistsModal();
        else if (isAddTracksModalOpen) closeAddTracksModal();
        else if (isPlModalOpen) closePlaylistModal();
        else if (isPlActionsOpen) closePlaylistActions();
        else if (typeof isDiscoverOpen !== 'undefined' && isDiscoverOpen) closeDiscoverModal();
        else if (isStatsOpen) closeStats();
        else if (isRoomModalOpen) closeRoomModal();
        else if (isSettingsOpen) closeSettings();
        else if (isFullPlayerOpen) closeFullPlayer();
        else if (isDesktopSearchOpen) closeDesktopSearch();
    } else if (IS_DESKTOP_TG && !isFullPlayerOpen && !isSettingsOpen && !isStatsOpen && !isPlModalOpen && !isAddTracksModalOpen) {
        const keyLower = (e.key || '').toLowerCase();
        const isCtrlF = (e.ctrlKey || e.metaKey) && !e.altKey && (e.code === 'KeyF' || keyLower === 'f' || keyLower === 'а');
        if (isCtrlF) {
            e.preventDefault();
            e.stopPropagation();
            if (e.repeat) return;
            if (isDesktopSearchOpen) closeDesktopSearch();
            else openDesktopSearch();
        } else if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
            e.preventDefault();
            openDesktopSearch();
        }
    }
}, true);

