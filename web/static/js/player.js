let audioLoadTimer = null;
let audioSwitchSeq = 0;
let lastTrackSwitchAt = 0;
let prefetchTimer = null;
let prefetchController = null;
const prefetchedStreamUrls = new Set();
let audioRetryCount = 0;
let audioRetrySeq = 0;
let audioStartWatchdog = null;
const MAX_AUDIO_RETRIES = 2;

function clearAudioStartWatchdog() {
    if (audioStartWatchdog) {
        clearTimeout(audioStartWatchdog);
        audioStartWatchdog = null;
    }
}

async function retryActiveTrackPlayback(seq, reason = 'error') {
    if (seq !== audioSwitchSeq || !currentFileId) return;
    if (audioRetrySeq !== seq) {
        audioRetrySeq = seq;
        audioRetryCount = 0;
    }
    if (audioRetryCount >= MAX_AUDIO_RETRIES) {
        isSwitchingTrack = false;
        applyEffectiveAudioLevel(1, getTargetVolume());
        updatePlayButtons(false);
        return;
    }
    audioRetryCount += 1;
    const attempt = audioRetryCount;

    // На первой попытке при сетевой/403 ошибке тихо освежаем токены /api/playlist
    if (attempt === 1 && !isOfflineMode && typeof refreshPlaylistSilently === 'function') {
        try {
            await refreshPlaylistSilently(null, true);
        } catch (e) {}
        if (seq !== audioSwitchSeq) return;
    }

    const freshTrack = allTracks.find(t => t.file_id === currentFileId) || filteredTracks.find(t => t.file_id === currentFileId);
    if (!freshTrack || !freshTrack.stream_url) {
        isSwitchingTrack = false;
        updatePlayButtons(false);
        return;
    }

    // Если трек есть в оффлайне, но blob упал — пробуем сеть, и наоборот
    const baseUrl = freshTrack.stream_url;
    const sep = baseUrl.includes('?') ? '&' : '?';
    const retryUrl = `${baseUrl}${sep}_r=${attempt}_${Date.now() % 100000}`;

    isSwitchingTrack = true;
    try { audio.pause(); } catch (e) {}
    audio.src = retryUrl;
    audio.load();
    applyPlaybackRate();
    if (typeof ensureAudioFxReady === 'function') ensureAudioFxReady();

    const targetVol = getTargetVolume();
    const p = audio.play();
    if (p && typeof p.then === 'function') {
        p.then(() => {
            if (seq !== audioSwitchSeq) return;
            if (userSettings.audioFade) {
                fadeAudioVolume(0, targetVol, 320);
            } else {
                applyEffectiveAudioLevel(1, targetVol);
            }
        }).catch((err) => {
            if (seq !== audioSwitchSeq) return;
            if (err && err.name === 'AbortError') return;
            if (err && err.name === 'NotAllowedError') {
                isSwitchingTrack = false;
                applyEffectiveAudioLevel(1, targetVol);
                updatePlayButtons(false);
                return;
            }
            setTimeout(() => retryActiveTrackPlayback(seq, 'play-reject'), 350 * attempt);
        });
    }
}

function cancelNextTrackPrefetch() {
    if (prefetchTimer) {
        clearTimeout(prefetchTimer);
        prefetchTimer = null;
    }
    if (prefetchController) {
        try { prefetchController.abort(); } catch (e) {}
        prefetchController = null;
    }
}

function scheduleNextTrackPrefetch() {
    cancelNextTrackPrefetch();
    const order = getActiveOrderIds();
    if (order.length < 2 || !currentFileId) return;
    const idx = order.indexOf(currentFileId);
    if (idx === -1) return;
    const nextId = order[(idx + 1) % order.length];
    const nextTrack = allTracks.find(t => t.file_id === nextId);
    if (!nextTrack || !nextTrack.stream_url || prefetchedStreamUrls.has(nextTrack.stream_url)) return;

    const targetUrl = nextTrack.stream_url;
    prefetchTimer = setTimeout(() => {
        prefetchTimer = null;
        if (audio.paused || document.hidden) return;
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        prefetchController = controller;
        // Прогреваем file_path на сервере и первые 192 КБ аудиопотока в HTTP-кэше браузера
        fetch(targetUrl, {
            headers: { Range: 'bytes=0-196607' },
            signal: controller ? controller.signal : undefined,
        }).then((res) => {
            if (res.ok) {
                prefetchedStreamUrls.add(targetUrl);
                if (prefetchedStreamUrls.size > 50) {
                    const first = prefetchedStreamUrls.values().next().value;
                    prefetchedStreamUrls.delete(first);
                }
                return res.arrayBuffer();
            }
        }).catch(() => {}).finally(() => {
            if (prefetchController === controller) {
                prefetchController = null;
            }
        });
    }, 1500);
}

function playTrackById(fileId, shouldScroll = false) {
    const track = allTracks.find(t => t.file_id === fileId) || filteredTracks.find(t => t.file_id === fileId);
    if (!track) return;
    if (listenSession.fileId && listenSession.fileId !== track.file_id) {
        flushListenSession(false);
    }
    currentFileId = track.file_id;
    const switchSeq = ++audioSwitchSeq;
    audioRetrySeq = switchSeq;
    audioRetryCount = 0;
    clearAudioStartWatchdog();
    const now = performance.now();
    const isRapidSkip = (now - lastTrackSwitchAt) < 320;
    lastTrackSwitchAt = now;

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
    crossfadeFullPlayerCover(track.cover_url, nextCoverInstant);
    if (typeof loadWaveformForTrack === 'function') loadWaveformForTrack(track);
    preloadNeighborCovers();

    pendingResumeTime = null;
    resetProgressSmoothly();

    // Сразу отменяем фоновый prefetch и глушим предыдущий поток
    cancelNextTrackPrefetch();
    if (audioLoadTimer) {
        clearTimeout(audioLoadTimer);
        audioLoadTimer = null;
    }
    cancelAudioFade();
    isSwitchingTrack = true;
    try { audio.pause(); } catch (e) {}
    applyEffectiveAudioLevel(userSettings.audioFade ? 0 : 1, getTargetVolume());

    updatePlayButtons(true);
    syncActiveTrackInDOM();
    if (shouldScroll) {
        scrollToActiveTrack();
    }

    if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: titleText,
            artist: artistText,
            artwork: [{ src: track.cover_url, sizes: '512x512', type: 'image/jpeg' }]
        });
    }

    const playResolvedSrc = (resolvedSrc) => {
        if (switchSeq !== audioSwitchSeq) return;
        const needReload = Boolean(audio.error) || audio.networkState === HTMLMediaElement.NETWORK_NO_SOURCE;
        audio.src = resolvedSrc;
        if (needReload) {
            try { audio.load(); } catch (e) {}
        }
        applyPlaybackRate();
        if (typeof applyAudioFxForTrack === 'function') applyAudioFxForTrack(track);
        if (typeof ensureAudioFxReady === 'function') ensureAudioFxReady();
        saveLastTrackState(true);

        // Страховка от зависшего первого запроса (Telegram CDN hiccup / WebView stall)
        clearAudioStartWatchdog();
        audioStartWatchdog = setTimeout(() => {
            audioStartWatchdog = null;
            if (switchSeq !== audioSwitchSeq) return;
            if (audio.readyState < 2 && (isSwitchingTrack || (!audio.paused && audio.currentTime === 0))) {
                retryActiveTrackPlayback(switchSeq, 'stall-watchdog');
            }
        }, 7000);

        const targetVol = getTargetVolume();
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.then === 'function') {
            playPromise.then(() => {
                if (switchSeq !== audioSwitchSeq) return;
                if (userSettings.audioFade) {
                    fadeAudioVolume(0, targetVol, 380);
                } else {
                    applyEffectiveAudioLevel(1, targetVol);
                }
                if (!isOfflineMode) scheduleNextTrackPrefetch();
            }).catch((err) => {
                if (switchSeq !== audioSwitchSeq) return;
                if (err && err.name === 'AbortError') return;
                if (err && err.name === 'NotAllowedError') {
                    clearAudioStartWatchdog();
                    isSwitchingTrack = false;
                    applyEffectiveAudioLevel(1, targetVol);
                    updatePlayButtons(false);
                    return;
                }
                retryActiveTrackPlayback(switchSeq, 'play-catch');
            });
        } else {
            if (userSettings.audioFade) {
                fadeAudioVolume(0, targetVol, 380);
            } else {
                applyEffectiveAudioLevel(1, targetVol);
            }
            if (!isOfflineMode) scheduleNextTrackPrefetch();
        }
    };

    const startAudioStream = () => {
        if (switchSeq !== audioSwitchSeq) return;
        if (offlineAudioIds.has(track.file_id)) {
            getOfflineAudioBlobUrl(track.file_id).then((blobUrl) => {
                if (switchSeq !== audioSwitchSeq) return;
                if (blobUrl) {
                    playResolvedSrc(blobUrl);
                } else {
                    playResolvedSrc(track.stream_url);
                }
            }).catch(() => playResolvedSrc(track.stream_url));
            getOfflineCoverBlobUrl(track.file_id).then((coverBlobUrl) => {
                if (!coverBlobUrl || currentFileId !== track.file_id) return;
                if (isOfflineMode) {
                    playerCover.style.visibility = 'visible';
                    playerCover.src = coverBlobUrl;
                    crossfadeFullPlayerCover(coverBlobUrl, true);
                }
            }).catch(() => {});
            return;
        }
        playResolvedSrc(track.stream_url);
    };

    // Одиночное переключение стартует мгновенно (0 мс); дебаунс 140 мс включается только при быстром пролистывании
    if (isRapidSkip) {
        audioLoadTimer = setTimeout(() => {
            audioLoadTimer = null;
            startAudioStream();
        }, 140);
    } else {
        startAudioStream();
    }

    if (typeof roomBroadcastTrack === 'function' && !isApplyingRoomState) {
        roomBroadcastTrack(track, true);
    }
}

function playPrevTrack() {
    const order = getActiveOrderIds();
    if (order.length === 0) return;
    if (audio.currentTime > 3) {
        audio.currentTime = 0;
        return;
    }
    const idx = order.indexOf(currentFileId);
    const prevIdx = idx === -1 ? order.length - 1 : (idx - 1 + order.length) % order.length;
    playTrackById(order[prevIdx], true);
}

function playNextTrack() {
    const order = getActiveOrderIds();
    if (order.length === 0) return;
    const idx = order.indexOf(currentFileId);
    const nextIdx = idx === -1 ? 0 : (idx + 1) % order.length;
    playTrackById(order[nextIdx], true);
}

function togglePlayPause() {
    haptic('light');
    if (!currentFileId && filteredTracks.length > 0) {
        playTrackById(filteredTracks[0].file_id);
        return;
    }
    if (audioLoadTimer) {
        clearTimeout(audioLoadTimer);
        audioLoadTimer = null;
        audioSwitchSeq++;
    }
    isSwitchingTrack = false;
    if (audio.paused || isAudioFadingOut) {
        playWithFade();
        if (typeof roomBroadcastPlayback === 'function' && !isApplyingRoomState) {
            roomBroadcastPlayback(true, audio.currentTime || 0);
        }
    } else {
        pauseWithFade();
        if (typeof roomBroadcastPlayback === 'function' && !isApplyingRoomState) {
            roomBroadcastPlayback(false, audio.currentTime || 0);
        }
    }
}

function toggleRepeat() {
    haptic('light');
    isRepeat = !isRepeat;
    repeatBtn.classList.toggle('active-mode', isRepeat);
    fpRepeatBtn.classList.toggle('active-mode', isRepeat);
}

function toggleShuffle() {
    haptic('light');
    isShuffle = !isShuffle;
    if (shuffleBtn) shuffleBtn.classList.toggle('active-mode', isShuffle);
    fpShuffleBtn.classList.toggle('active-mode', isShuffle);
    if (isShuffle) {
        rebuildShuffleQueue();
    }
}

function updatePlayButtons(playing) {
    playIcon.style.display = playing ? 'none' : 'block';
    pauseIcon.style.display = playing ? 'block' : 'none';
    fpPlayIcon.style.display = playing ? 'none' : 'block';
    fpPauseIcon.style.display = playing ? 'block' : 'none';
    fpArtBox.classList.toggle('playing', playing);
    fullPlayer.classList.toggle('is-playing', playing);
    fpPlayPauseBtn.classList.toggle('is-playing', playing);
    syncAmbientRuntime();
    document.querySelectorAll('.eq-overlay').forEach(el => {
        el.classList.toggle('paused', !playing);
    });
    if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
    }
}

if ('mediaSession' in navigator) {
    const setHandler = (action, fn) => {
        try {
            navigator.mediaSession.setActionHandler(action, fn);
        } catch (e) {}
    };
    setHandler('play', () => {
        if (!currentFileId && filteredTracks.length > 0) {
            playTrackById(filteredTracks[0].file_id);
        } else {
            playWithFade();
        }
    });
    setHandler('pause', () => pauseWithFade());
    setHandler('previoustrack', playPrevTrack);
    setHandler('nexttrack', playNextTrack);
    setHandler('seekto', (details) => {
        if (details && typeof details.seekTime === 'number' && !isNaN(audio.duration)) {
            audio.currentTime = Math.max(0, Math.min(details.seekTime, audio.duration));
        }
    });
}

if (shuffleBtn) shuffleBtn.addEventListener('click', toggleShuffle);
playPauseBtn.addEventListener('click', togglePlayPause);
fpPlayPauseBtn.addEventListener('click', togglePlayPause);

prevBtn.addEventListener('click', () => { haptic('light'); playPrevTrack(); });
fpPrevBtn.addEventListener('click', () => { haptic('light'); playPrevTrack(); });
nextBtn.addEventListener('click', () => { haptic('light'); playNextTrack(); });
fpNextBtn.addEventListener('click', () => { haptic('light'); playNextTrack(); });

repeatBtn.addEventListener('click', toggleRepeat);
fpRepeatBtn.addEventListener('click', toggleRepeat);
fpShuffleBtn.addEventListener('click', toggleShuffle);

audio.addEventListener('playing', () => {
    clearAudioStartWatchdog();
    audioRetryCount = 0;
    isSwitchingTrack = false;
    updatePlayButtons(true);
    startProgressLoop();
    resumeListenSession();
});
audio.addEventListener('error', () => {
    clearAudioStartWatchdog();
    if (!currentFileId || !audio.src) return;
    const seq = audioSwitchSeq;
    setTimeout(() => retryActiveTrackPlayback(seq, 'media-error'), 250);
});
audio.addEventListener('play', () => {
    updatePlayButtons(true);
    startProgressLoop();
    if (typeof syncTelegramClosingConfirmation === 'function') syncTelegramClosingConfirmation(true);
});
audio.addEventListener('waiting', () => {
    pauseListenSession();
});
audio.addEventListener('pause', () => {
    pauseListenSession();
    if (isSwitchingTrack) return;
    updatePlayButtons(false);
    stopProgressLoop();
    saveLastTrackState(true);
    if (typeof syncTelegramClosingConfirmation === 'function') syncTelegramClosingConfirmation(false);
});
audio.addEventListener('loadedmetadata', () => {
    applyPlaybackRate();
    if (pendingResumeTime !== null && audio.duration) {
        const clamped = Math.max(0, Math.min(pendingResumeTime, Math.max(0, audio.duration - 1)));
        audio.currentTime = clamped;
        pendingResumeTime = null;
    }
    setProgressVisual(audio.currentTime || 0, audio.duration || 0);
});
audio.addEventListener('seeked', () => {
    if (!isSeeking) {
        setProgressVisual(audio.currentTime || 0, audio.duration || 0);
        saveLastTrackState(true);
    }
});

audio.addEventListener('timeupdate', () => {
    if (isSeeking) return;
    setProgressVisual(audio.currentTime || 0, audio.duration || 0);
    if (!audio.paused) {
        saveLastTrackState(false);
    }
});

audio.addEventListener('ended', () => {
    stopProgressLoop();
    flushListenSession(false);
    if (sleepMode === 'track') {
        clearSleepTimer();
        updatePlayButtons(false);
        if (typeof syncTelegramClosingConfirmation === 'function') syncTelegramClosingConfirmation(false);
        return;
    }
    if (isRepeat) {
        audio.currentTime = 0;
        setProgressVisual(0, audio.duration || 0);
        audio.play();
    } else if (userSettings.autoNext && filteredTracks.length > 0) {
        playNextTrack();
    } else {
        updatePlayButtons(false);
    }
});

function bindSeekSlider(sliderEl, wrapperEl) {
    sliderEl.addEventListener('input', () => {
        clearSmoothProgressReset();
        isSeeking = true;
        wrapperEl.classList.add('seeking');
        const val = parseFloat(sliderEl.value) || 0;
        setProgressVisual(val, audio.duration || parseFloat(sliderEl.max) || 0);
    });

    sliderEl.addEventListener('change', () => {
        const val = parseFloat(sliderEl.value) || 0;
        audio.currentTime = val;
        isSeeking = false;
        wrapperEl.classList.remove('seeking');
        setProgressVisual(val, audio.duration || 0);
        if (typeof roomBroadcastPlayback === 'function' && !isApplyingRoomState) {
            roomBroadcastPlayback(!audio.paused, val);
        }
    });
}

bindSeekSlider(seekSlider, seekWrapper);
bindSeekSlider(fpSeekSlider, fpSeekWrapper);

function getSortedTracks(list) {
    const copy = [...list];
    const order = userSettings.sortOrder || 'newest';
    if (order === 'oldest') {
        return copy.reverse();
    }
    if (order === 'title') {
        return copy.sort((a, b) =>
            String(a.title || a.name || '').localeCompare(String(b.title || b.name || ''), undefined, { sensitivity: 'base' })
        );
    }
    if (order === 'artist') {
        return copy.sort((a, b) => {
            const cmp = String(a.performer || '').localeCompare(String(b.performer || ''), undefined, { sensitivity: 'base' });
            if (cmp !== 0) return cmp;
            return String(a.title || a.name || '').localeCompare(String(b.title || b.name || ''), undefined, { sensitivity: 'base' });
        });
    }
    return copy;
}

function applySearchFilter(options = {}) {
    const q = searchInput.value.trim().toLowerCase();
    const source = getTracksForActivePlaylist();
    const matched = source.filter(t =>
        (t.title && t.title.toLowerCase().includes(q)) ||
        (t.performer && t.performer.toLowerCase().includes(q)) ||
        (t.name && t.name.toLowerCase().includes(q))
    );
    filteredTracks = getSortedTracks(matched);
    renderTracks(options);
}

searchInput.addEventListener('input', () => applySearchFilter());

async function sendToChat(fileId) {
    try {
        const res = await fetch(`/api/send_track?file_id=${encodeURIComponent(fileId)}`, {
            method: 'POST',
            headers: authHeaders()
        });
        if (res.ok && tg.showPopup) {
            tg.showPopup({ message: 'Track sent to bot chat' });
        }
    } catch (e) {}
}

function commitServerDelete(fileId, playlistId = 'all', keepalive = false) {
    const url = playlistId === 'all'
        ? `/api/playlist?file_id=${encodeURIComponent(fileId)}`
        : `/api/playlists/${playlistId}/tracks?file_id=${encodeURIComponent(fileId)}`;
    fetch(url, {
        method: 'DELETE',
        headers: authHeaders(),
        keepalive
    }).catch(() => {});
}

function flushPendingDelete(keepalive = false) {
    if (!pendingDelete) return;
    clearTimeout(pendingDelete.timer);
    const { track, playlistId } = pendingDelete;
    pendingDelete = null;
    undoToast.classList.remove('visible');
    commitServerDelete(track.file_id, playlistId, keepalive);
}

function showUndoToast(track, playlistName = null) {
    undoToastText.textContent = playlistName
        ? `Removed from "${playlistName}"`
        : `Deleted: ${track.title || track.name}`;
    undoToast.classList.add('visible');
}

undoDeleteBtn.addEventListener('click', () => {
    if (!pendingDelete) return;
    haptic('light');
    clearTimeout(pendingDelete.timer);
    const { track, playlistId, index } = pendingDelete;
    pendingDelete = null;
    undoToast.classList.remove('visible');

    if (playlistId === 'all') {
        const insertAt = Math.min(index, allTracks.length);
        allTracks.splice(insertAt, 0, track);
    } else {
        const pl = userPlaylists.find(p => p.id === playlistId);
        if (pl && !pl.track_ids.includes(track.file_id)) {
            const insertAt = Math.min(index, pl.track_ids.length);
            pl.track_ids.splice(insertAt, 0, track.file_id);
        }
    }
    if (isShuffle) rebuildShuffleQueue();
    renderPlaylistTabs();
    applySearchFilter({ highlightFileId: track.file_id });
});

window.addEventListener('pagehide', () => {
    saveLastTrackState(true);
    flushListenSession(true);
    flushPendingDelete(true);
});

function finalizeDeleteUI(fileId, playlistId) {
    const track = allTracks.find(t => t.file_id === fileId);
    if (!track) return;

    let removedIndex = 0;
    let playlistName = null;

    if (playlistId === 'all') {
        removedIndex = allTracks.findIndex(t => t.file_id === fileId);
        if (removedIndex === -1) return;
        allTracks.splice(removedIndex, 1);
        userPlaylists.forEach((p) => {
            p.track_ids = p.track_ids.filter(id => id !== fileId);
        });
        playbackQueueIds = playbackQueueIds.filter(id => id !== fileId);
        shuffledIds = shuffledIds.filter(id => id !== fileId);

        if (currentFileId === fileId) {
            if (getBaseQueueIds().length > 0) {
                playNextTrack();
            } else {
                audio.pause();
                audio.src = '';
                currentFileId = null;
                closeFullPlayer();
                playerBar.classList.remove('visible');
                document.body.classList.remove('has-player');
            }
        }
    } else {
        const pl = userPlaylists.find(p => p.id === playlistId);
        if (!pl) return;
        playlistName = pl.name;
        removedIndex = pl.track_ids.indexOf(fileId);
        if (removedIndex === -1) return;
        pl.track_ids.splice(removedIndex, 1);
    }

    renderPlaylistTabs();
    applySearchFilter();

    showUndoToast(track, playlistName);
    const timer = setTimeout(() => {
        if (pendingDelete && pendingDelete.track.file_id === fileId) {
            pendingDelete = null;
            undoToast.classList.remove('visible');
            commitServerDelete(fileId, playlistId, false);
        }
    }, 5000);

    pendingDelete = { track, playlistId, index: removedIndex, timer };
}

function deleteTrack(fileId) {
    flushPendingDelete(false);

    const targetPlaylistId = activePlaylistId;
    const exists = allTracks.some(t => t.file_id === fileId);
    if (!exists) return;

    haptic('medium');
    const itemEl = Array.from(trackListEl.children).find(
        el => el.dataset && el.dataset.fileId === fileId
    );
    if (itemEl && !itemEl.classList.contains('removing')) {
        itemEl.style.maxHeight = `${itemEl.offsetHeight}px`;
        requestAnimationFrame(() => {
            itemEl.classList.add('removing');
        });
        setTimeout(() => finalizeDeleteUI(fileId, targetPlaylistId), 220);
    } else {
        finalizeDeleteUI(fileId, targetPlaylistId);
    }
}

function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, s => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[s]));
}

