# SpotyBoty 🎧

A self-hosted **Telegram Music Bot**, **Mini App**, and **Offline PWA** that lets you search, download, organize, and listen to music with friends — built on **Python, Go, and Elixir** and tuned to run in ~70 MB of RAM on a 1 GB VM.

---

## ✨ Features

### 🤖 Telegram Bot
- **Search & download from anywhere**: Search by song/artist name or paste links from **Spotify** (tracks, albums, playlists), **YouTube**, **YouTube Music**, and **SoundCloud**.
- **Instant cache**: Previously downloaded tracks are delivered immediately (`⚡`) without waiting.
- **Live playlist sync**: Tracks added or removed in Telegram chat appear in your open player instantly — no page reload needed.
- **Artist blacklist**: Automatically blocks unwanted artists listed in `lists/blacklist.txt`.
- **Admin tools & alerts**: Live `/server` status dashboard, usage `/stats`, cache management (`/delcache`, `/recache`, `/seed`, `/preload`), and automatic Telegram alerts if YouTube cookies expire or a service goes down.

### 📱 Mini App & Offline PWA
- **Modern audio player**: Mini-player and fullscreen player with shuffle, repeat, playback speed, smooth fade-in/out, sleep timer, desktop volume slider, and lock-screen controls.
- **Dynamic fullscreen visuals**: Background colors adapt to each album cover with **6 ambient styles** (*Mesh, Aurora, Bokeh, Parallax, Drift, Static*) and an optional cover glow.
- **Custom playlists & gestures**:
  - Create, rename, pick emojis, and reorder playlists or tracks via Drag & Drop.
  - Swipe track cards to add to a playlist or delete (with an Undo button), plus a long-press menu.
  - Fast search (`Ctrl+F` / `/` on desktop; collapsible search bar on mobile) and natural touchpad/mouse-wheel gestures.
- **Personal Listening Stats**: Wrapped-style summary with listening time, Top Artists, and Top Tracks across **7 days, 30 days, and All Time** (counts active playback over 30 seconds; pauses are excluded).
- **Offline mode (PWA)**: Install SpotyBoty to your Home Screen via `/app` on Android, iOS, or Desktop, save tracks or entire playlists offline, and listen even in airplane mode.

### 🎧 Jam Listening Rooms
- **Listen together in sync**: Create a room, send a Telegram invite link, and listen to the same track in sync with friends.
- **Live listener list**: See who is online in the room in real time.
- **Flexible control**: Switch between **Host-only** and **Everyone can control** modes, with automatic host handoff if the host leaves and automatic reconnect on brief network drops.

---

## 📸 Screenshots

| Playlist & Mini-Player | Fullscreen Ambient Player | Jam Listening Room |
| :---: | :---: | :---: |
| <img src="docs/screenshots/playlist.png" alt="Playlist" width="250"> | <img src="docs/screenshots/fullscreen.png" alt="Fullscreen Player" width="250"> | <img src="docs/screenshots/jam-room.png" alt="Jam Room" width="250"> |

| Wrapped Listening Stats | Settings & Offline PWA | Admin Server Monitor (`/server`) |
| :---: | :---: | :---: |
| <img src="docs/screenshots/stats.png" alt="Stats" width="250"> | <img src="docs/screenshots/settings-pwa.png" alt="Settings & PWA" width="250"> | <img src="docs/screenshots/monitor.png" alt="Admin Monitor" width="250"> |

---

## 🏗 Technical Architecture

SpotyBoty splits responsibilities across three lightweight containers behind Nginx, sharing a single **SQLite (WAL)** database and `./data/` volume:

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

- **Python (`spotyboty`, `:8080`)**: `aiogram 3` + `aiohttp` + `aiosqlite`. Downloads native `.m4a` audio via `ytmusicapi` + `yt-dlp` (with **Node.js 22 V8 JIT** and persistent cache, zero `ffmpeg` transcoding), streams live playlist updates over **SSE** (`/api/events`), serves stateless HMAC-signed **PWA session cookies** (`sb_session`), and extracts both MP3 (ID3) and M4A/MP4 metadata.
- **Go (`media_go`, `:4100`)**: Dedicated `/api/stream` & `/api/cover` gateway (`CGO_ENABLED=0`, ~11 MB static binary, ~25 MB RAM). Uses a **2 GB disk LRU audio cache**, zero-copy `sendfile` (`5–15 ms` seeks & replays), `singleflight` download deduplication, HMAC token verification, and read-only SQLite WAL lookups.
- **Elixir (`rooms_elixir`, `:4000`)**: `Phoenix Channels v2` + `Bandit` + `Phoenix.Presence` (~15 MB RAM). Runs one isolated `GenServer` per room under `DynamicSupervisor` with 5-minute idle cleanup, NTP-style clock offset sync, smooth `playbackRate` drift correction, and Telegram `initData` HMAC-SHA256 verification with 24-hour `auth_date` expiry.
- **Frontend (`web/static/`)**: Zero-bundler vanilla JS split into 8 focused modules (`core`, `settings`, `playlists`, `stats`, `ambient`, `player`, `rooms`, `offline`) + **Service Worker** (`/sw.js`) and **IndexedDB** offline cache.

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
├── docs/                      # GitHub Pages preview site & screenshots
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
