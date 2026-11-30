# SpotyBoty 🎧

A self-hosted **Telegram Music Bot**, **Telegram Mini App**, and **Offline-capable PWA** powered by a lightweight polyglot microservices stack (**Python + Go + Elixir**) engineered to run smoothly on a **1 GB RAM VM** (~70 MB total RAM in production).

---

## ✨ Features

### 🤖 Telegram Bot (`Python / aiogram 3`)
- **Multi-source downloading**: Search by text or paste links from **Spotify** (tracks, albums, playlists), **YouTube**, **YouTube Music**, and **SoundCloud**.
- **Smart matching & speed**: Fast path via `ytmusicapi` + `yt-dlp` (with Node.js 22 V8 JIT & persistent cache) downloads native `.m4a` streams with zero `ffmpeg` transcoding; instant delivery (`⚡`) for cached tracks.
- **Instant playlist sync**: Adding or removing a track in Telegram chat immediately updates the open Mini App via **Server-Sent Events (SSE)** — no page reload required.
- **Artist blacklist**: Word-boundary filtering via `lists/blacklist.txt`.
- **Admin monitoring & alerts**: Built-in `/server` dashboard (CPU, RAM/Swap, Disk, SQLite, Go cache hit-rate, Elixir active rooms) + automatic Telegram alerts for expired YouTube `cookies.txt` or microservice downtime.

### 📱 Telegram Mini App & Offline PWA (`Vanilla JS / 8 Modular Scripts`)
- **Full-featured audio player**: Mini-player & fullscreen player with smooth seek bars, shuffle, repeat, playback speed, audio fade-in/out, sleep timer, desktop volume slider, and MediaSession lock-screen controls.
- **Dynamic fullscreen visuals**: Dominant color extraction from album art + **6 ambient background modes** (*Mesh, Aurora, Bokeh Canvas, Parallax, Drift, Static*) and optional cover aura.
- **Custom playlists & gestures**:
  - Create, rename, emoji-tag, and reorder playlists & tracks (Drag & Drop).
  - Swipe actions on track cards (quick playlist picker / delete with Undo toast) and long-press context menu.
  - Platform-aware search (expandable `Ctrl+F` / `/` header search on desktop; scrollable search slot on mobile).
  - Automatic touchpad natural-scrolling vs. mouse-wheel detection for closing sheets and opening/closing the player.
- **Personal Listening Stats (Wrapped-style)**: Tracks actual active listening time (30-second threshold; pauses and buffering excluded) with Top Artists, Top Tracks, and total time across **7 days / 30 days / All Time**.
- **Standalone PWA & Airplane-Mode Offline Playback**:
  - Install directly to Home Screen on Android, iOS, or Desktop via `/app` (stateless HMAC-signed session cookie).
  - Service Worker caches the app shell; **IndexedDB** stores downloaded tracks, covers, and playlist snapshots for 100% offline listening.

### ⚡ High-Performance Media Gateway (`Go 1.24`)
- Dedicated `/api/stream` and `/api/cover` service written in Go (`CGO_ENABLED=0`, ~11 MB binary, ~25 MB RAM).
- **2 GB Disk LRU Audio Cache**: Serves repeated plays, seeks, and Jam room streams directly from disk via zero-copy `sendfile` (`5–15 ms` response time).
- **`singleflight` deduplication**: Multiple concurrent listeners or Range requests trigger only a single Telegram Bot API download.
- **HMAC token verification** & read-only SQLite WAL lookup with in-memory caching.

### 🎶 Real-Time Jam Listening Rooms (`Elixir / Phoenix Channels`)
- Synchronized group listening right inside Telegram via deep links (`https://t.me/<bot>?startapp=room_<id>`).
- **One isolated `GenServer` per room** under `DynamicSupervisor` with automatic host transfer and 5-minute idle cleanup.
- **`Phoenix.Presence`** for live online listener lists.
- **NTP-style clock offset sync**, smooth playback drift correction (`playbackRate` nudging / hard seek), host-only or collaborative control modes, and automatic WebSocket reconnect with exponential backoff.
- Cryptographic Telegram `initData` HMAC-SHA256 verification with 24-hour `auth_date` expiry.

---

## 📸 Screenshots

| Playlist & Mini-Player | Fullscreen Ambient Player | Jam Listening Room (Elixir) |
| :---: | :---: | :---: |
| <img src="docs/screenshots/playlist.png" alt="Playlist" width="250"> | <img src="docs/screenshots/fullscreen.png" alt="Fullscreen Player" width="250"> | <img src="docs/screenshots/jam-room.png" alt="Jam Room" width="250"> |

| Wrapped Listening Stats | Settings & Offline PWA | Admin Server Monitor (`/server`) |
| :---: | :---: | :---: |
| <img src="docs/screenshots/stats.png" alt="Stats" width="250"> | <img src="docs/screenshots/settings-pwa.png" alt="Settings & PWA" width="250"> | <img src="docs/screenshots/monitor.png" alt="Admin Monitor" width="250"> |

---

## 🏗 Architecture

```mermaid
flowchart LR
    Client["Telegram Mini App / PWA"] --> Nginx["Nginx (HTTPS / WSS)"]

    Nginx -- "/, /static/*, /api/*, /api/events, /webhook" --> Py["spotyboty (Python :8080)\naiogram 3 + aiohttp + yt-dlp"]
    Nginx -- "/api/stream, /api/cover" --> Go["media_go (Go :4100)\n2GB Disk LRU Cache + singleflight"]
    Nginx -- "/ws/rooms/*" --> Ex["rooms_elixir (Elixir :4000)\nPhoenix Channels + Presence"]

    Py <--> DB[("SQLite (WAL)\n./data/tracks_cache.db")]
    Go -. "read-only" .-> DB
    Go <--> Disk[("./data/audio_cache\n./data/covers_cache")]
    Py <--> Disk
```

---

## 📂 Project Structure

```text
spotyboty/
├── main.py                    # Bot + aiohttp web server entrypoint
├── bot/                       # aiogram 3 handlers, keyboards, SQLite schema, config
├── services/                  # Downloader, Spotify/YTMusic, cover cache, monitor, alerts
├── web/
│   ├── server.py              # Mini App REST API, SSE live sync, PWA auth, /sw.js
│   └── static/
│       ├── playlist.html      # App shell
│       ├── style.css          # Dark/Light theme, ambient effects, responsive UI
│       ├── manifest.json      # PWA manifest (Catppuccin Mocha icon)
│       ├── sw.js              # Offline Service Worker
│       └── js/                # 8 modular zero-bundler scripts
│           ├── core.js        # Bootstrap, state, theme, search
│           ├── settings.js    # Settings UI, sleep timer, audio fade, wheel detection
│           ├── playlists.js   # Playlist tabs, track list, drag & drop, SSE sync
│           ├── stats.js       # Listening tracker & Wrapped modal
│           ├── ambient.js     # Palette extraction, Bokeh canvas, fullscreen player
│           ├── player.js      # Playback engine, prefetch, seek, undo delete
│           ├── rooms.js       # Phoenix Channels v2 Jam client & drift sync
│           └── offline.js     # IndexedDB offline cache & PWA install
├── media_go/                  # Go media proxy & 2 GB disk LRU cache
├── rooms_elixir/              # Elixir Phoenix Channels + Presence Jam service
├── lists/                     # Artist blacklist & top songs
├── docker-compose.yml         # 3-container production stack
└── .github/workflows/         # Automated tests, GHCR cloud builds & SSH deploy
```

---

## ⚙️ Environment Variables

Create a `.env` file in the project root:

```env
BOT_TOKEN=your_telegram_bot_token
ADMIN_ID=your_telegram_user_id
STORAGE_CHAT_ID=optional_storage_channel_id

SPOTIPY_CLIENT_ID=your_spotify_client_id
SPOTIPY_CLIENT_SECRET=your_spotify_client_secret

WEBAPP_URL=https://your-domain.example
USE_WEBHOOK=true

# Optional tuning
MEDIA_CACHE_MAX_MB=2048
DOWNLOAD_TIMEOUT=180
MAX_COLLECTION_TRACKS=50
```

> **Tip:** Place an exported YouTube `cookies.txt` inside `./data/cookies.txt` if running on a datacenter IP (Azure / AWS / GCP).

---

## 🚀 Deployment (Docker Compose + Nginx)

### 1. Start all 3 containers
```bash
docker compose up -d --build
```

### 2. Nginx reverse proxy snippet
```nginx
location /ws/rooms/ {
    proxy_pass http://127.0.0.1:4000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}

location = /api/stream {
    proxy_pass http://127.0.0.1:4100;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_buffering off;
}

location = /api/cover {
    proxy_pass http://127.0.0.1:4100;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
}

location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
}
```

### 3. CI / CD (GitHub Actions)
Every push to `main` runs [.github/workflows/deploy.yml](.github/workflows/deploy.yml):
1. **`checks`** — Python syntax (`py_compile`), JS syntax (`node --check`), DOM ID verification across all 8 modules, Elixir `mix test`, and Go `go test`.
2. **`build-rooms` & `build-media`** — Builds Elixir & Go Docker images in GitHub Actions and pushes them to **GHCR** (zero compilation RAM overhead on the VM).
3. **`deploy`** — Pulls prebuilt Go/Elixir images on the VM, updates the Python container, and prunes dangling images.

---

## 🧪 Running Tests Locally

```bash
# Python & Frontend checks
python3 -m py_compile main.py bot/*.py bot/handlers/*.py services/*.py web/server.py
for f in web/static/js/*.js web/static/sw.js; do node --check "$f"; done

# Go media proxy & LRU cache tests
cd media_go && go test -v ./...

# Elixir rooms & Telegram auth tests
cd rooms_elixir && mix test
```

---

## 📄 License

This project is intended for personal & educational use.
