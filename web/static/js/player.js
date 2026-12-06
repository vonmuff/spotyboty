let audioLoadTimer = null;
let audioSwitchSeq = 0;
let lastTrackSwitchAt = 0;
let prefetchTimer = null;
let prefetchController = null;
const prefetchedStreamUrls = new Set();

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
    const track = filteredTracks.find(t => t.file_id === fileId) || allTracks.find(t => t.file_id === fileId);
    if (!track) return;
    if (listenSession.fileId && listenSession.fileId !== track.file_id) {
        flushListenSession(false);
    }
    currentFileId = track.file_id;
    const switchSeq = ++audioSwitchSeq;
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
        audio.src = resolvedSrc;
        applyPlaybackRate();
        if (typeof applyAudioFxForTrack === 'function') applyAudioFxForTrack(track);
        saveLastTrackState(true);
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
                isSwitchingTrack = false;
                applyEffectiveAudioLevel(1, targetVol);
                updatePlayButtons(false);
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
    if (typeof syncVinylTurntableRuntime === 'function') syncVinylTurntableRuntime();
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
    isSwitchingTrack = false;
    updatePlayButtons(true);
    startProgressLoop();
    resumeListenSession();
});
audio.addEventListener('play', () => {
    updatePlayButtons(true);
    startProgressLoop();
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
            tg.showPopup({ message: 'Трек отправлен в чат с ботом' });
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
        ? `Убран из «${playlistName}»`
        : `Удалён: ${track.title || track.name}`;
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

// ===== Interactive DJ Vinyl Turntable (Vinyl Cover Mode Only) =====
(function initVinylTurntable() {
    if (!fpArtBox || !Array.isArray(fpCovers)) return;

    const BASE_DEG_PER_SEC = 18; // 360deg / 20s
    let vinylAngle = 0;
    let vinylRafId = null;
    let lastFrameTs = 0;

    let isGrabbing = false;
    let grabPointerId = null;
    let wasPlayingOnGrab = false;
    let brakedToPause = false;
    let isRecovering = false;
    let baseRate = 1;
    let currentRate = 1;
    let lastPtrAngle = 0;
    let lastMoveTs = 0;
    let lastSeekTs = 0;
    let lastScratchNoiseTs = 0;
    let hapticAccumDeg = 0;

    let scratchNoiseCtx = null;
    let scratchNoiseBuffer = null;

    function isVinylMode() {
        return userSettings.coverStyle === 'vinyl';
    }

    function isDjAllowed() {
        if (!isVinylMode() || !isFullPlayerOpen || !currentFileId) return false;
        if (typeof roomState !== 'undefined' && roomState.connected && typeof canControlRoomPlayback === 'function' && !canControlRoomPlayback()) {
            return false;
        }
        return true;
    }

    function setPreservesPitch(val) {
        try {
            if ('preservesPitch' in audio) audio.preservesPitch = val;
            if ('mozPreservesPitch' in audio) audio.mozPreservesPitch = val;
            if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = val;
        } catch (e) {}
    }

    function applyVinylTransform() {
        const tf = `rotate(${vinylAngle.toFixed(2)}deg)`;
        fpCovers.forEach((img) => {
            if (img) img.style.transform = tf;
        });
    }

    function clearVinylTransform() {
        fpCovers.forEach((img) => {
            if (img) img.style.transform = '';
        });
    }

    function playScratchBurst(intensity) {
        const nowMs = performance.now();
        if (nowMs - lastScratchNoiseTs < 95) return;
        lastScratchNoiseTs = nowMs;

        try {
            const ctx = (typeof audioFxCtx !== 'undefined' && audioFxCtx)
                ? audioFxCtx
                : (scratchNoiseCtx || (scratchNoiseCtx = new (window.AudioContext || window.webkitAudioContext)()));
            if (!ctx) return;
            if (ctx.state === 'suspended') ctx.resume().catch(() => {});

            if (!scratchNoiseBuffer || scratchNoiseBuffer.sampleRate !== ctx.sampleRate) {
                const len = Math.floor(ctx.sampleRate * 0.14);
                scratchNoiseBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
                const ch = scratchNoiseBuffer.getChannelData(0);
                for (let i = 0; i < len; i++) {
                    ch[i] = (Math.random() * 2 - 1) * (1 - i / len);
                }
            }

            const src = ctx.createBufferSource();
            src.buffer = scratchNoiseBuffer;

            const bp = ctx.createBiquadFilter();
            bp.type = 'bandpass';
            bp.frequency.setValueAtTime(750 + intensity * 1350, ctx.currentTime);
            bp.Q.setValueAtTime(3.2, ctx.currentTime);

            const gain = ctx.createGain();
            const vol = Math.min(0.065, 0.02 + intensity * 0.045);
            gain.gain.setValueAtTime(0.0001, ctx.currentTime);
            gain.gain.linearRampToValueAtTime(vol, ctx.currentTime + 0.015);
            gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.13);

            src.connect(bp);
            bp.connect(gain);
            gain.connect(ctx.destination);
            src.start();
            src.stop(ctx.currentTime + 0.14);
        } catch (e) {}
    }

    function getPointerAngle(e) {
        const rect = fpArtBox.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        return Math.atan2(e.clientY - cy, e.clientX - cx) * (180 / Math.PI);
    }

    function stopVinylLoop() {
        if (vinylRafId !== null) {
            cancelAnimationFrame(vinylRafId);
            vinylRafId = null;
        }
        lastFrameTs = 0;
    }

    function abortScratchAndRestore() {
        if (!isGrabbing && !isRecovering) return;
        isGrabbing = false;
        isRecovering = false;
        brakedToPause = false;
        grabPointerId = null;
        fpArtBox.classList.remove('vinyl-grabbed');
        setPreservesPitch(true);
        audio.playbackRate = Number(userSettings.playbackRate) || 1;
    }

    function tickVinyl(ts) {
        vinylRafId = null;
        if (!isVinylMode() || !isFullPlayerOpen) {
            abortScratchAndRestore();
            if (!isVinylMode()) clearVinylTransform();
            return;
        }

        const dt = lastFrameTs ? Math.min(0.05, (ts - lastFrameTs) / 1000) : 0.016;
        lastFrameTs = ts;

        if (isGrabbing) {
            // Holding finger still on the spinning record -> smooth motor brake
            if (wasPlayingOnGrab && !brakedToPause && (ts - lastMoveTs > 50)) {
                currentRate = Math.max(0.07, currentRate * Math.pow(0.05, dt * 1.4));
                try { audio.playbackRate = currentRate; } catch (e) {}
                if (currentRate <= 0.11 && !audio.paused) {
                    brakedToPause = true;
                    audio.pause();
                }
            }
            applyVinylTransform();
            vinylRafId = requestAnimationFrame(tickVinyl);
            return;
        }

        if (isRecovering) {
            const diff = baseRate - currentRate;
            if (Math.abs(diff) < 0.015) {
                currentRate = baseRate;
                isRecovering = false;
                try { audio.playbackRate = baseRate; } catch (e) {}
                setPreservesPitch(true);
            } else {
                currentRate += diff * Math.min(1, dt * 10);
                try { audio.playbackRate = Math.max(0.1, currentRate); } catch (e) {}
            }
            vinylAngle = (vinylAngle + BASE_DEG_PER_SEC * currentRate * dt) % 360;
            applyVinylTransform();
            vinylRafId = requestAnimationFrame(tickVinyl);
            return;
        }

        if (!audio.paused && !userSettings.reducedMotion) {
            const rate = Number(audio.playbackRate) || 1;
            vinylAngle = (vinylAngle + BASE_DEG_PER_SEC * rate * dt) % 360;
            applyVinylTransform();
            vinylRafId = requestAnimationFrame(tickVinyl);
        }
    }

    function syncVinylTurntableRuntime() {
        if (!isVinylMode()) {
            stopVinylLoop();
            abortScratchAndRestore();
            clearVinylTransform();
            return;
        }
        if (!isFullPlayerOpen) {
            stopVinylLoop();
            abortScratchAndRestore();
            return;
        }
        applyVinylTransform();
        const shouldRun = isGrabbing || isRecovering || (!audio.paused && !userSettings.reducedMotion);
        if (shouldRun && vinylRafId === null) {
            lastFrameTs = 0;
            vinylRafId = requestAnimationFrame(tickVinyl);
        } else if (!shouldRun) {
            stopVinylLoop();
        }
    }

    window.syncVinylTurntableRuntime = syncVinylTurntableRuntime;

    fpArtBox.addEventListener('pointerdown', (e) => {
        if (!isDjAllowed()) return;
        if (e.button && e.button !== 0) return;

        e.preventDefault();
        e.stopPropagation();

        isGrabbing = true;
        isRecovering = false;
        brakedToPause = false;
        grabPointerId = e.pointerId;
        wasPlayingOnGrab = !audio.paused;
        baseRate = Number(userSettings.playbackRate) || 1;
        currentRate = wasPlayingOnGrab ? (Number(audio.playbackRate) || baseRate) : 0.2;
        lastPtrAngle = getPointerAngle(e);
        lastMoveTs = performance.now();
        hapticAccumDeg = 0;

        try { fpArtBox.setPointerCapture(e.pointerId); } catch (err) {}
        fpArtBox.classList.add('vinyl-grabbed');
        haptic('light');

        if (wasPlayingOnGrab) {
            setPreservesPitch(false);
        }
        syncVinylTurntableRuntime();
    });

    fpArtBox.addEventListener('pointermove', (e) => {
        if (!isGrabbing || e.pointerId !== grabPointerId) return;
        e.preventDefault();

        const now = performance.now();
        const a = getPointerAngle(e);
        let delta = a - lastPtrAngle;
        if (delta > 180) delta -= 360;
        if (delta < -180) delta += 360;

        const dtSec = Math.max(0.008, (now - lastMoveTs) / 1000);
        lastPtrAngle = a;

        if (Math.abs(delta) < 0.35) return;
        lastMoveTs = now;

        vinylAngle = (vinylAngle + delta) % 360;
        applyVinylTransform();

        hapticAccumDeg += Math.abs(delta);
        if (hapticAccumDeg >= 34) {
            hapticAccumDeg = 0;
            haptic('selection');
        }

        const degPerSec = delta / dtSec;

        if (delta > 0) {
            // Clockwise: pitch bend & speed up forward
            if (wasPlayingOnGrab && brakedToPause) {
                brakedToPause = false;
                audio.play().catch(() => {});
            }
            if (wasPlayingOnGrab) {
                const target = Math.max(0.45, Math.min(2.0, 0.7 + (degPerSec / 180)));
                currentRate = target;
                try { audio.playbackRate = currentRate; } catch (err) {}
            } else if (audio.duration) {
                if (now - lastSeekTs > 55) {
                    lastSeekTs = now;
                    audio.currentTime = Math.min(audio.duration, Math.max(0, audio.currentTime + (delta / 360) * 2.2));
                }
            }
        } else {
            // Counter-clockwise: DJ back-scratch rewind + subtle vinyl groove burst
            if (audio.duration && (now - lastSeekTs > 50)) {
                lastSeekTs = now;
                const backSec = Math.min(1.6, Math.abs(delta / 360) * 2.4);
                audio.currentTime = Math.max(0, audio.currentTime - backSec);
            }
            if (wasPlayingOnGrab) {
                currentRate = 0.55;
                try { audio.playbackRate = currentRate; } catch (err) {}
                const intensity = Math.min(1, Math.abs(degPerSec) / 320);
                playScratchBurst(intensity);
            }
        }
    });

    function releaseVinyl(e) {
        if (!isGrabbing || (e && grabPointerId !== null && e.pointerId !== grabPointerId)) return;
        isGrabbing = false;
        grabPointerId = null;
        fpArtBox.classList.remove('vinyl-grabbed');

        if (wasPlayingOnGrab) {
            if (brakedToPause) {
                brakedToPause = false;
                currentRate = 0.22;
                try { audio.playbackRate = currentRate; } catch (err) {}
                audio.play().catch(() => {});
            }
            isRecovering = true;
            syncVinylTurntableRuntime();
        } else {
            setPreservesPitch(true);
            try { audio.playbackRate = baseRate; } catch (err) {}
            syncVinylTurntableRuntime();
        }
    }

    fpArtBox.addEventListener('pointerup', releaseVinyl);
    fpArtBox.addEventListener('pointercancel', releaseVinyl);
})();

