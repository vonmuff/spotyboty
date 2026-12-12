// ===== PWA & IndexedDB Offline Cache =====
const offlineBanner = document.getElementById('offlineBanner');
const offlineBannerText = document.getElementById('offlineBannerText');
const pwaInstallBtn = document.getElementById('pwaInstallBtn');
const offlineCacheInfo = document.getElementById('offlineCacheInfo');
const clearOfflineCacheBtn = document.getElementById('clearOfflineCacheBtn');
const trackActOfflineBtn = document.getElementById('trackActOfflineBtn');
const trackActOfflineLabel = document.getElementById('trackActOfflineLabel');
const plOfflineDownloadBtn = document.getElementById('plOfflineDownloadBtn');
const plOfflineDownloadLabel = document.getElementById('plOfflineDownloadLabel');

const OFFLINE_DB_NAME = 'spotyboty_offline_v1';
let offlineDb = null;
const offlineAudioIds = new Set();
let offlineTotalBytes = 0;
let isOfflineMode = !navigator.onLine;
let activeOfflineAudioUrl = null;
let activeOfflineCoverUrl = null;
let deferredPwaPrompt = null;
let isDownloadingOfflineBatch = false;

function setOfflineMode(flag) {
    isOfflineMode = Boolean(flag);
    document.body.classList.toggle('is-offline', isOfflineMode);
    if (offlineBannerText) {
        const count = offlineAudioIds.size;
        offlineBannerText.textContent = count > 0
            ? `Offline mode · ${count} ${count === 1 ? 'track' : 'tracks'} available`
            : 'Offline mode · no saved tracks';
    }
}

function updateOfflineCacheInfoUI() {
    if (offlineCacheInfo) {
        const mb = (offlineTotalBytes / (1024 * 1024)).toFixed(1);
        offlineCacheInfo.textContent = `${offlineAudioIds.size} ${offlineAudioIds.size === 1 ? 'track' : 'tracks'} · ${mb} MB`;
    }
    if (isOfflineMode) setOfflineMode(true);
}

function openOfflineDB() {
    if (offlineDb) return Promise.resolve(offlineDb);
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    return new Promise((resolve) => {
        const req = indexedDB.open(OFFLINE_DB_NAME, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
            if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio');
            if (!db.objectStoreNames.contains('covers')) db.createObjectStore('covers');
        };
        req.onsuccess = () => {
            offlineDb = req.result;
            resolve(offlineDb);
        };
        req.onerror = () => resolve(null);
    });
}

async function initOfflineStore() {
    const db = await openOfflineDB();
    if (!db) return;
    await new Promise((resolve) => {
        const tx = db.transaction('audio', 'readonly');
        const store = tx.objectStore('audio');
        const req = store.openCursor();
        offlineAudioIds.clear();
        offlineTotalBytes = 0;
        req.onsuccess = () => {
            const cursor = req.result;
            if (cursor) {
                offlineAudioIds.add(cursor.key);
                offlineTotalBytes += Number(cursor.value?.size) || (cursor.value?.blob?.size || 0);
                cursor.continue();
            } else {
                resolve();
            }
        };
        req.onerror = () => resolve();
    });
    updateOfflineCacheInfoUI();
}

async function saveOfflineLibrarySnapshot(tracks, playlists) {
    const db = await openOfflineDB();
    if (!db) return;
    try {
        const tx = db.transaction('meta', 'readwrite');
        tx.objectStore('meta').put({ tracks, playlists, updatedAt: Date.now() }, 'library');
    } catch (e) {}
}

async function loadOfflineLibrarySnapshot() {
    const db = await openOfflineDB();
    if (!db) return null;
    return new Promise((resolve) => {
        const tx = db.transaction('meta', 'readonly');
        const req = tx.objectStore('meta').get('library');
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
    });
}

async function getOfflineAudioBlobUrl(fileId) {
    const db = await openOfflineDB();
    if (!db) return null;
    const record = await new Promise((resolve) => {
        const tx = db.transaction('audio', 'readonly');
        const req = tx.objectStore('audio').get(fileId);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
    });
    if (!record || !record.blob) return null;
    if (activeOfflineAudioUrl) {
        try { URL.revokeObjectURL(activeOfflineAudioUrl); } catch (e) {}
    }
    activeOfflineAudioUrl = URL.createObjectURL(record.blob);
    return activeOfflineAudioUrl;
}

async function getOfflineCoverBlobUrl(fileId) {
    const db = await openOfflineDB();
    if (!db) return null;
    const record = await new Promise((resolve) => {
        const tx = db.transaction('covers', 'readonly');
        const req = tx.objectStore('covers').get(fileId);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
    });
    if (!record || !record.blob) return null;
    if (activeOfflineCoverUrl) {
        try { URL.revokeObjectURL(activeOfflineCoverUrl); } catch (e) {}
    }
    activeOfflineCoverUrl = URL.createObjectURL(record.blob);
    return activeOfflineCoverUrl;
}

async function saveTrackOffline(track) {
    if (!track || !track.file_id || !track.stream_url) return false;
    const db = await openOfflineDB();
    if (!db) return false;

    if (navigator.storage && typeof navigator.storage.persist === 'function') {
        navigator.storage.persist().catch(() => {});
    }

    const res = await fetch(track.stream_url, { credentials: 'same-origin' });
    if (!res.ok) return false;
    const audioBlob = await res.blob();
    if (!audioBlob || audioBlob.size === 0) return false;

    let coverBlob = null;
    if (track.cover_url) {
        try {
            const cRes = await fetch(track.cover_url, { credentials: 'same-origin' });
            if (cRes.ok) coverBlob = await cRes.blob();
        } catch (e) {}
    }

    await new Promise((resolve, reject) => {
        const tx = db.transaction(['audio', 'covers'], 'readwrite');
        tx.objectStore('audio').put({ blob: audioBlob, size: audioBlob.size, savedAt: Date.now() }, track.file_id);
        if (coverBlob && coverBlob.size > 0) {
            tx.objectStore('covers').put({ blob: coverBlob }, track.file_id);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });

    if (!offlineAudioIds.has(track.file_id)) {
        offlineAudioIds.add(track.file_id);
        offlineTotalBytes += audioBlob.size;
    }
    updateOfflineCacheInfoUI();
    renderTracks();
    return true;
}

async function removeTrackOffline(fileId) {
    const db = await openOfflineDB();
    if (!db) return;
    await new Promise((resolve) => {
        const tx = db.transaction(['audio', 'covers'], 'readwrite');
        const audioStore = tx.objectStore('audio');
        const getReq = audioStore.get(fileId);
        getReq.onsuccess = () => {
            const sz = Number(getReq.result?.size) || 0;
            audioStore.delete(fileId);
            tx.objectStore('covers').delete(fileId);
            offlineAudioIds.delete(fileId);
            offlineTotalBytes = Math.max(0, offlineTotalBytes - sz);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
    });
    updateOfflineCacheInfoUI();
    renderTracks();
}

async function clearAllOfflineAudio() {
    const db = await openOfflineDB();
    if (!db) return;
    await new Promise((resolve) => {
        const tx = db.transaction(['audio', 'covers'], 'readwrite');
        tx.objectStore('audio').clear();
        tx.objectStore('covers').clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
    });
    offlineAudioIds.clear();
    offlineTotalBytes = 0;
    updateOfflineCacheInfoUI();
    renderTracks();
}

function updateTrackOfflineActionLabel(fileId) {
    if (!trackActOfflineLabel) return;
    const saved = offlineAudioIds.has(fileId);
    trackActOfflineLabel.textContent = saved ? 'Remove from offline' : 'Save offline';
}

if (trackActOfflineBtn) {
    trackActOfflineBtn.addEventListener('click', async () => {
        const fid = trackActionsTargetFileId;
        closeTrackActions();
        if (!fid) return;
        haptic('light');
        if (offlineAudioIds.has(fid)) {
            await removeTrackOffline(fid);
        } else {
            const track = allTracks.find(t => t.file_id === fid);
            if (track) {
                try {
                    await saveTrackOffline(track);
                    haptic('medium');
                } catch (e) {}
            }
        }
    });
}

if (plOfflineDownloadBtn) {
    plOfflineDownloadBtn.addEventListener('click', async () => {
        if (isDownloadingOfflineBatch) return;
        const tracks = getTracksForActivePlaylist().filter(t => !offlineAudioIds.has(t.file_id));
        if (tracks.length === 0) {
            closePlaylistActions();
            return;
        }
        isDownloadingOfflineBatch = true;
        plOfflineDownloadBtn.disabled = true;
        let done = 0;
        try {
            for (const t of tracks) {
                if (plOfflineDownloadLabel) {
                    plOfflineDownloadLabel.textContent = `Saving ${done + 1} / ${tracks.length}...`;
                }
                try { await saveTrackOffline(t); } catch (e) {}
                done++;
            }
            haptic('medium');
        } finally {
            isDownloadingOfflineBatch = false;
            plOfflineDownloadBtn.disabled = false;
            if (plOfflineDownloadLabel) plOfflineDownloadLabel.textContent = 'Save playlist offline';
            closePlaylistActions();
        }
    });
}

if (clearOfflineCacheBtn) {
    clearOfflineCacheBtn.addEventListener('click', async () => {
        haptic('medium');
        await clearAllOfflineAudio();
    });
}

window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPwaPrompt = e;
    if (pwaInstallBtn) pwaInstallBtn.textContent = 'Install';
});

if (pwaInstallBtn) {
    pwaInstallBtn.addEventListener('click', async () => {
        haptic('light');
        if (deferredPwaPrompt) {
            deferredPwaPrompt.prompt();
            await deferredPwaPrompt.userChoice.catch(() => {});
            deferredPwaPrompt = null;
            return;
        }
        const oldText = pwaInstallBtn.textContent;
        pwaInstallBtn.disabled = true;
        pwaInstallBtn.textContent = '...';
        try {
            const res = await fetch('/api/pwa/login_link', {
                method: 'POST',
                headers: authHeaders(),
                credentials: 'same-origin',
            });
            if (res.ok) {
                const data = await res.json();
                if (data.url) {
                    if (tg && typeof tg.openLink === 'function') {
                        tg.openLink(data.url);
                    } else {
                        window.open(data.url, '_blank');
                    }
                    try { await navigator.clipboard.writeText(data.url); } catch (e) {}
                    pwaInstallBtn.textContent = 'Opened!';
                    setTimeout(() => { pwaInstallBtn.textContent = oldText; }, 1800);
                    return;
                }
            }
            pwaInstallBtn.textContent = oldText;
        } catch (e) {
            pwaInstallBtn.textContent = oldText;
        } finally {
            pwaInstallBtn.disabled = false;
        }
    });
}

window.addEventListener('online', () => {
    setOfflineMode(false);
    renderTracks();
    refreshPlaylistSilently(null, true);
});
window.addEventListener('offline', () => {
    setOfflineMode(true);
    renderTracks();
});

if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
}

loadPlaylist();
