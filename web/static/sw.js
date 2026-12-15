const SHELL_CACHE = 'spotyboty-shell-__ASSET_V__';
const CORE_ASSETS = [
    '/',
    '/static/style.css?v=__ASSET_V__',
    '/static/js/core.js?v=__ASSET_V__',
    '/static/js/settings.js?v=__ASSET_V__',
    '/static/js/audio_fx.js?v=__ASSET_V__',
    '/static/js/playlists.js?v=__ASSET_V__',
    '/static/js/stats.js?v=__ASSET_V__',
    '/static/js/ambient.js?v=__ASSET_V__',
    '/static/js/player.js?v=__ASSET_V__',
    '/static/js/rooms.js?v=__ASSET_V__',
    '/static/js/offline.js?v=__ASSET_V__',
    '/static/js/discover.js?v=__ASSET_V__',
    '/static/js/hub.js?v=__ASSET_V__',
    '/static/js/intro.js?v=__ASSET_V__',
    '/static/manifest.json',
    '/static/icon-192.png',
    '/static/icon-512.png',
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(SHELL_CACHE)
            .then((cache) => cache.addAll(CORE_ASSETS))
            .catch(() => {})
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys.filter((k) => k.startsWith('spotyboty-shell-') && k !== SHELL_CACHE)
                    .map((k) => caches.delete(k))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;

    // Никогда не перехватываем API, стримы, SSE и WebSocket
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/') || url.searchParams.has('pwa_login')) {
        return;
    }

    // Главная страница: Network-First с оффлайн-фоллбэком из кэша
    if (req.mode === 'navigate' || url.pathname === '/') {
        event.respondWith(
            fetch(req)
                .then((res) => {
                    if (res.ok) {
                        const clone = res.clone();
                        caches.open(SHELL_CACHE).then((c) => c.put('/', clone)).catch(() => {});
                    }
                    return res;
                })
                .catch(() => caches.match('/'))
        );
        return;
    }

    // Статика: Cache-First (версионируется через ?v=__ASSET_V__)
    if (url.pathname.startsWith('/static/')) {
        event.respondWith(
            caches.match(req).then((cached) => {
                if (cached) return cached;
                return fetch(req).then((res) => {
                    if (res.ok) {
                        const clone = res.clone();
                        caches.open(SHELL_CACHE).then((c) => c.put(req, clone)).catch(() => {});
                    }
                    return res;
                });
            })
        );
    }
});
