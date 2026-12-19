# SpotyBoty

Self-hosted Telegram music bot, Mini App, and offline PWA. Runs in ~70 MB RAM across Python, Go, and Elixir containers behind Nginx.

| Library & Mini-Player | Fullscreen Player | Jam Room |
| :---: | :---: | :---: |
| <img src="docs/screenshots/playlist.jpg" alt="Library" width="240"> | <img src="docs/screenshots/fullscreen.jpg" alt="Fullscreen player" width="240"> | <img src="docs/screenshots/jam-room.jpg" alt="Jam room" width="240"> |

| Listening Stats | Settings & Sound | Discover Music |
| :---: | :---: | :---: |
| <img src="docs/screenshots/stats.jpg" alt="Stats" width="240"> | <img src="docs/screenshots/settings-pwa.jpg" alt="Settings" width="240"> | <img src="docs/screenshots/discover.jpg" alt="Discover Music" width="240"> |

## What it does

**Telegram Bot**
- Search by query or paste links from Spotify (tracks, albums, playlists), Deezer, YouTube, YouTube Music, and SoundCloud.
- Automatic metadata fallback chain (`Spotify API → Deezer Public API → YouTube Music`, plus Spotify Embed/oEmbed for playlists) so search and clean ID3/ISRC matching work even without Spotify API keys.
- Cached tracks are served immediately; new downloads sync to the open player over WebSocket.
- Artist blacklist (`lists/blacklist.txt`), daily SQLite WAL backups, `/server` status dashboard, and Telegram health alerts.

**Mini App & Offline PWA**
- Minimalist **Sound Graph** welcome screen built from listening stats — tap any node to start playing immediately, or swipe up to enter the library.
- Fullscreen and mini player with 64-bar waveform seeking, 6-band Web Audio EQ, EBU R128 loudness normalization, playback speed, sleep timer, and smooth fades.
- **Discover & Local Recommender:** in-app search, Spotify playlist/album import with live progress, and an autonomous graph-based recommender (no external LLM APIs) combining 2-hop Deezer related-artist graphs, YouTube Music track radio, BPM/recency scoring, and seen-track rotation (`For you · Chill · Energy · Fresh`).
- **Clickable Artists:** tap any artist in the track list, fullscreen player, or stats to browse and download up to 50 tracks from YouTube Music.
- Custom playlists, drag-and-drop ordering, pinch-to-zoom `List ↔ 2×2 Grid` view, background cover preloading, themes/palettes, cover-driven ambient backgrounds, and Wrapped-style listening stats (7d / 30d / all time).
- Installable via `/app` as a standalone PWA with IndexedDB offline storage for tracks, covers, and library snapshots.

**Jam Rooms**
- Synchronized group listening over a single Phoenix WebSocket with presence, NTP clock offset sync, and smooth drift correction.
- Host-only or open control modes with automatic host handoff, reconnect, and deep-link invites (`?startapp=room_<id>` and `/start room_<id>`).

## Architecture

Three containers share a single SQLite (WAL) database and `./data` volume:

```mermaid
flowchart LR
    Client["Mini App / PWA"] --> Nginx["Nginx (HTTPS / WSS)"]
    Nginx -- "/, /static/*, /api/*, /webhook" --> Py["spotyboty (Python :8080)"]
    Nginx -- "/api/stream, /api/cover, /api/waveform" --> Go["media_go (Go :4100)"]
    Nginx -- "/ws/rooms/*" --> Ex["rooms_elixir (Elixir :4000)"]
    Py <--> DB[("SQLite WAL")]
    Go -. "ro" .-> DB
    Py <--> Disk[("./data")]
    Go <--> Disk
```

| Service | Stack | Role |
| :--- | :--- | :--- |
| `spotyboty` (`:8080`) | Python 3.11, aiogram 3, aiohttp, yt-dlp + Node 22 | Bot handlers, REST API, Spotify/Deezer/YTMusic search & downloads, local graph recommender, PWA auth, backups, alerts. |
| `media_go` (`:4100`) | Go 1.24 (`CGO_ENABLED=0`) | Streaming proxy with 2 GB disk LRU cache, `singleflight` deduplication, HTTP Range seeking, WebP cover thumbnails, and ffmpeg waveform/LUFS extraction. |
| `rooms_elixir` (`:4000`) | Elixir, Phoenix Channels v2, Bandit | Persistent WebSocket for Jam rooms (`room:*`, one GenServer per room) and personal live events (`user:me`). |

The frontend (`web/static/`) is zero-bundler vanilla JS split into 12 modules, a Service Worker (`sw.js`), and IndexedDB cache.

## Repository layout

```text
main.py             # Bot + aiohttp server entrypoint
bot/                # aiogram handlers, config, SQLite schema, keyboards
services/           # Downloader, Spotify/Deezer/YTMusic, graph recommender, cover cache, backups, alerts
web/                # REST API, discover/recommend endpoints, and static Mini App / PWA
media_go/           # Go streaming, cover thumbnail, and waveform service
rooms_elixir/       # Elixir Phoenix Channels service for Jam rooms & live events
tests/              # Python unit tests
docs/               # GitHub Pages showcase & screenshots
lists/              # Artist blacklist and seed tracks
```

## Setup

Create a `.env` file in the project root:

```env
BOT_TOKEN=your_telegram_bot_token
ADMIN_ID=your_telegram_user_id
STORAGE_CHAT_ID=optional_storage_channel_id

# Optional — falls back to Deezer Public API + Spotify Embed/oEmbed + YTMusic if omitted
SPOTIPY_CLIENT_ID=your_spotify_client_id
SPOTIPY_CLIENT_SECRET=your_spotify_client_secret

WEBAPP_URL=https://your-domain.example
USE_WEBHOOK=true

# Optional
MEDIA_CACHE_MAX_MB=2048
DOWNLOAD_TIMEOUT=180
MAX_COLLECTION_TRACKS=200
```

If running on a datacenter IP, place an exported YouTube `cookies.txt` in `./data/cookies.txt`.

Start the stack:

```bash
docker compose up -d --build
```

### Nginx reverse proxy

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

location ~ ^/api/(stream|cover|waveform)$ {
    proxy_pass http://127.0.0.1:4100;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_buffering off;
}

location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
}
```

Pushes to `main` run [deploy.yml](.github/workflows/deploy.yml): syntax/DOM/unit checks across all three languages, GHCR image builds for all containers, and SSH deployment with health checks.

## Local checks

```bash
# Python
python3 -m py_compile main.py bot/*.py bot/handlers/*.py services/*.py web/*.py tests/*.py
python3 -m unittest discover -s tests -v

# Frontend JS
for f in web/static/js/*.js web/static/sw.js; do node --check "$f"; done

# Go & Elixir
(cd media_go && go test -v ./...)
(cd rooms_elixir && mix test)
```

## License

For personal and educational use.
