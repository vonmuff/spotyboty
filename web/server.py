import asyncio
from datetime import datetime, timedelta
import hashlib
import hmac
import html
import json
import logging
import os
import re
import tempfile
import time
from typing import Optional
from urllib.parse import urlencode

import aiosqlite
from aiohttp import web, ClientSession, TCPConnector, WSMsgType
from aiogram import Bot
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup, InlineQueryResultCachedAudio
from aiogram.utils.web_app import safe_parse_webapp_init_data
from mutagen.mp3 import MP3
from mutagen.id3 import ID3, APIC
from mutagen.mp4 import MP4
from bot.config import BOT_TOKEN, DATA_DIR, DB_PATH, WEB_STATIC_DIR, COVERS_DIR, MEDIA_SIGN_KEY, WEBAPP_URL
from services.cache import alias_cached_cover, write_optimized_cover, optimize_existing_cover_file
from services.downloader import measure_loudness_lufs_sync

logger = logging.getLogger(__name__)

routes = web.RouteTableDef()
bot_instance: Bot = None
http_session: ClientSession = None

os.makedirs(COVERS_DIR, exist_ok=True)

METADATA_SEMAPHORE = asyncio.Semaphore(2)
LOUDNESS_SEMAPHORE = asyncio.Semaphore(1)
AUDIO_CACHE_DIR = os.path.join(DATA_DIR, "audio_cache")
_resolving_tasks: set[str] = set()
MEDIA_TOKEN_BUCKET = 6 * 3600  # Квантование exp по 6-часовым окнам для попадания в кэш браузера

FILE_PATH_CACHE_TTL = 1800  # 30 минут
FILE_PATH_CACHE_MAX_SIZE = 1000
_file_path_cache: dict[str, tuple[str, float]] = {}

ROWID_CACHE_MAX_SIZE = 2000
_rowid_to_file_id_cache: dict[int, str] = {}
_checked_covers: set[str] = set()
_bot_username_cache: Optional[str] = None
_playlist_event_queues: dict[int, set[asyncio.Queue]] = {}
ROOMS_WS_UPSTREAM = os.getenv("ROOMS_WS_UPSTREAM", "http://127.0.0.1:4000/ws/rooms/websocket")
ROOMS_NOTIFY_URL = os.getenv("ROOMS_NOTIFY_URL", "http://127.0.0.1:4000/internal/notify")
MEDIA_GO_UPSTREAM = os.getenv("MEDIA_GO_UPSTREAM", "http://127.0.0.1:4100")
_INTERNAL_NOTIFY_SECRET = os.getenv("ROOMS_INTERNAL_SECRET") or hashlib.sha256(
    f"rooms-internal:{BOT_TOKEN or ''}".encode("utf-8")
).hexdigest()


async def _push_elixir_user_event(user_id: int, event: str, payload: dict) -> None:
    """Отправляет событие пользователя в Elixir UserChannel (POST /internal/notify)."""
    try:
        session = _get_http_session()
        async with session.post(
            ROOMS_NOTIFY_URL,
            json={"user_id": int(user_id), "event": event, "payload": payload},
            headers={"X-Internal-Secret": _INTERNAL_NOTIFY_SECRET},
            timeout=2.0,
        ) as resp:
            if resp.status >= 400:
                logger.debug("Elixir notify returned %s for user=%s event=%s", resp.status, user_id, event)
    except Exception as e:
        logger.debug("Elixir notify failed for user=%s event=%s: %s", user_id, event, e)


def notify_user_event(user_id: int, event: str, payload: Optional[dict] = None) -> None:
    """
    Универсальная отправка real-time события пользователю (playlist_updated, download_progress и т.д.).
    Основной транспорт — Elixir Phoenix UserChannel; локальные SSE-очереди сохраняются как fallback.
    """
    body = payload if isinstance(payload, dict) else {}
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(_push_elixir_user_event(user_id, event, body))
    except RuntimeError:
        pass

    queues = _playlist_event_queues.get(user_id)
    if not queues:
        return
    raw = json.dumps({"type": event, **body}, ensure_ascii=False)
    for q in list(queues):
        try:
            q.put_nowait(raw)
        except asyncio.QueueFull:
            pass


def notify_user_playlist_updated(user_id: int, action: str = "updated", file_id: str = "") -> None:
    """Мгновенно уведомляет открытые вкладки пользователя об изменении плейлиста."""
    notify_user_event(user_id, "playlist_updated", {"action": action, "file_id": file_id})


def _get_http_session() -> ClientSession:
    global http_session
    if http_session is None or http_session.closed:
        connector = TCPConnector(limit=32, keepalive_timeout=60, ttl_dns_cache=300)
        http_session = ClientSession(connector=connector)
    return http_session


def _cache_rowid_file_id(rowid: int, file_id: str) -> None:
    if len(_rowid_to_file_id_cache) >= ROWID_CACHE_MAX_SIZE and rowid not in _rowid_to_file_id_cache:
        _rowid_to_file_id_cache.pop(next(iter(_rowid_to_file_id_cache)))
    _rowid_to_file_id_cache[rowid] = file_id

MAX_USER_PLAYLISTS = 15
MAX_PLAYLIST_NAME_LEN = 32


async def get_cached_file_path(file_id: str, force_refresh: bool = False) -> str:
    """Кэширует Telegram file_path в памяти на 30 минут, снижая нагрузку на Bot API при Range-запросах."""
    now = time.monotonic()
    if not force_refresh:
        cached = _file_path_cache.get(file_id)
        if cached and cached[1] > now:
            return cached[0]

    file_info = await bot_instance.get_file(file_id)
    if len(_file_path_cache) >= FILE_PATH_CACHE_MAX_SIZE:
        expired = [k for k, (_, exp) in _file_path_cache.items() if exp <= now]
        for k in expired:
            _file_path_cache.pop(k, None)
        if len(_file_path_cache) >= FILE_PATH_CACHE_MAX_SIZE:
            _file_path_cache.pop(next(iter(_file_path_cache)))

    _file_path_cache[file_id] = (file_info.file_path, now + FILE_PATH_CACHE_TTL)
    return file_info.file_path


PWA_SESSION_COOKIE = "sb_session"
PWA_SESSION_TTL = 90 * 24 * 3600  # 90 дней
PWA_LOGIN_TOKEN_TTL = 15 * 60     # 15 минут на вход по ссылке


def sign_pwa_token(user_id: int, ttl_sec: int = PWA_SESSION_TTL, purpose: str = "session") -> str:
    """Генерирует подписанный HMAC-токен для PWA-сессии или одноразового входа из браузера."""
    exp = int(time.time()) + ttl_sec
    payload = f"pwa:{purpose}:{user_id}:{exp}"
    sig = hmac.new(MEDIA_SIGN_KEY.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()[:32]
    return f"{user_id}.{exp}.{sig}"


def verify_pwa_token(token: Optional[str], purpose: str = "session") -> Optional[int]:
    if not token:
        return None
    parts = token.strip().split(".")
    if len(parts) != 3:
        return None
    try:
        user_id = int(parts[0])
        exp = int(parts[1])
    except ValueError:
        return None
    if exp < int(time.time()) or user_id <= 0:
        return None
    payload = f"pwa:{purpose}:{user_id}:{exp}"
    expected = hmac.new(MEDIA_SIGN_KEY.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()[:32]
    if not hmac.compare_digest(parts[2], expected):
        return None
    return user_id


def _get_authenticated_user(request: web.Request, allow_query: bool = False) -> tuple[Optional[int], Optional[str], Optional[str]]:
    """Возвращает (user_id, username, full_name) из initData либо (user_id, None, None) из PWA-сессии."""
    init_data = request.headers.get("X-Telegram-Init-Data", "").strip()
    if not init_data and allow_query:
        init_data = request.query.get("init_data", "").strip()
    if init_data and bot_instance:
        try:
            parsed = safe_parse_webapp_init_data(token=bot_instance.token, init_data=init_data)
            if parsed.user:
                parts = [p for p in (parsed.user.first_name, parsed.user.last_name) if p]
                full_name = " ".join(parts) if parts else None
                return parsed.user.id, parsed.user.username, full_name
        except ValueError:
            pass
    cookie_token = request.cookies.get(PWA_SESSION_COOKIE, "").strip()
    if cookie_token:
        uid = verify_pwa_token(cookie_token, purpose="session")
        if uid is not None:
            return uid, None, None
    return None, None, None


def _get_authenticated_user_id(request: web.Request, allow_query: bool = False) -> Optional[int]:
    """Проверяет Telegram WebApp initData либо подписанную PWA-сессию (cookie sb_session)."""
    user_id, _, _ = _get_authenticated_user(request, allow_query=allow_query)
    return user_id


def sign_media_token(item_id: str, exp: Optional[int] = None) -> tuple[int, str]:
    """Генерирует временную HMAC-подпись для /api/stream и /api/cover (exp квантуется по 6ч окнам для кэша браузера)."""
    if exp is None:
        exp = ((int(time.time()) // MEDIA_TOKEN_BUCKET) + 2) * MEDIA_TOKEN_BUCKET
    payload = f"{item_id}:{exp}".encode("utf-8")
    sig = hmac.new(MEDIA_SIGN_KEY.encode("utf-8"), payload, hashlib.sha256).hexdigest()[:32]
    return exp, sig


def verify_media_token(item_id: Optional[str], exp_str: Optional[str], sig: Optional[str]) -> bool:
    if not item_id or not exp_str or not sig:
        return False
    try:
        exp = int(exp_str)
    except ValueError:
        return False
    if exp < int(time.time()):
        return False
    _, expected_sig = sign_media_token(item_id, exp)
    return hmac.compare_digest(sig, expected_sig)


async def _resolve_file_id_from_request(request: web.Request) -> Optional[str]:
    """Проверяет подписанный непрозрачный id и возвращает file_id (с in-memory кэшем)."""
    item_id = request.query.get("id")
    if not verify_media_token(item_id, request.query.get("exp"), request.query.get("sig")):
        return None
    try:
        rowid = int(item_id)
    except ValueError:
        return None
    cached_fid = _rowid_to_file_id_cache.get(rowid)
    if cached_fid is not None:
        return cached_fid
    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute("SELECT file_id FROM playlist WHERE rowid = ?", (rowid,)) as cur:
            row = await cur.fetchone()
            if row:
                _cache_rowid_file_id(rowid, row[0])
                return row[0]
            return None


def get_cover_cache_path(file_id: str) -> str:
    safe_hash = hashlib.md5(file_id.encode("utf-8")).hexdigest()
    return os.path.join(COVERS_DIR, f"{safe_hash}.jpg")


def _extract_id3_sync(temp_name: str, cover_path: str):
    """Синхронное извлечение метаданных и обложки из MP3 (ID3) и M4A/MP4 (выполняется в отдельном потоке)."""
    title, performer = None, None
    ext = os.path.splitext(temp_name)[1].lower()

    if ext in (".m4a", ".mp4", ".aac"):
        try:
            mp4 = MP4(temp_name)
            if mp4.tags:
                if "\xa9nam" in mp4.tags and mp4.tags["\xa9nam"]:
                    title = str(mp4.tags["\xa9nam"][0]).strip()
                if "\xa9ART" in mp4.tags and mp4.tags["\xa9ART"]:
                    performer = str(mp4.tags["\xa9ART"][0]).strip()
                if "covr" in mp4.tags and mp4.tags["covr"]:
                    write_optimized_cover(cover_path, bytes(mp4.tags["covr"][0]))
            return title, performer
        except Exception:
            return title, performer

    try:
        audio = MP3(temp_name, ID3=ID3)
        if audio.tags:
            if 'TIT2' in audio.tags and audio.tags['TIT2'].text:
                title = str(audio.tags['TIT2'].text[0]).strip()
            if 'TPE1' in audio.tags and audio.tags['TPE1'].text:
                performer = str(audio.tags['TPE1'].text[0]).strip()

            for tag in audio.tags.values():
                if isinstance(tag, APIC):
                    write_optimized_cover(cover_path, tag.data)
                    break
    except Exception:
        # Фоллбэк: файл может оказаться M4A без расширения .m4a
        mp4 = MP4(temp_name)
        if mp4.tags:
            if "\xa9nam" in mp4.tags and mp4.tags["\xa9nam"]:
                title = str(mp4.tags["\xa9nam"][0]).strip()
            if "\xa9ART" in mp4.tags and mp4.tags["\xa9ART"]:
                performer = str(mp4.tags["\xa9ART"][0]).strip()
            if "covr" in mp4.tags and mp4.tags["covr"]:
                write_optimized_cover(cover_path, bytes(mp4.tags["covr"][0]))
    return title, performer


async def resolve_track_metadata(file_id: str):
    """
    Скачивает аудио один раз, если у трека нет обложки в кэше или названия в БД.
    Извлекает теги (название, автора и обложку) из MP3 или M4A и сохраняет их.
    """
    cover_path = get_cover_cache_path(file_id)
    title, performer = None, None

    async with METADATA_SEMAPHORE:
        try:
            file_path = await get_cached_file_path(file_id)
            ext = os.path.splitext(file_path or "")[1].lower()
            suffix = ext if ext in (".mp3", ".m4a", ".mp4", ".ogg", ".opus") else ".mp3"
            with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as temp_audio:
                temp_name = temp_audio.name

            await bot_instance.download_file(file_path, temp_name)

            try:
                title, performer = await asyncio.to_thread(_extract_id3_sync, temp_name, cover_path)
            except Exception as e:
                logger.warning("Ошибка чтения ID3 для %s: %s", file_id, e)
            finally:
                if os.path.exists(temp_name):
                    os.unlink(temp_name)

            if title or performer:
                async with aiosqlite.connect(DB_PATH) as conn:
                    await conn.execute(
                        "UPDATE tracks SET title = COALESCE(title, ?), performer = COALESCE(performer, ?) WHERE file_id = ?",
                        (title, performer, file_id)
                    )
                    await conn.execute(
                        "UPDATE playlist SET title = COALESCE(title, ?), performer = COALESCE(performer, ?) WHERE file_id = ?",
                        (title, performer, file_id)
                    )
                    await conn.commit()
        except Exception as e:
            logger.warning("Ошибка загрузки файла для метаданных %s: %s", file_id, e)
        finally:
            _resolving_tasks.discard(file_id)

    return title, performer


def schedule_metadata_resolution(file_id: str):
    """Запускает фоновое извлечение ID3-тегов без задержки открытия плейлиста"""
    if file_id not in _resolving_tasks:
        _resolving_tasks.add(file_id)
        asyncio.create_task(resolve_track_metadata(file_id))


@routes.get('/health')
async def healthcheck(request):
    try:
        async with aiosqlite.connect(DB_PATH) as conn:
            async with conn.execute("SELECT 1") as cur:
                await cur.fetchone()
        return web.json_response({'status': 'ok'})
    except Exception as e:
        logger.error("Healthcheck failed: %s", e)
        return web.json_response({'status': 'error'}, status=503)


def _get_asset_version() -> str:
    mtimes = []
    for fname in ("playlist.html", "style.css", "sw.js"):
        fpath = os.path.join(WEB_STATIC_DIR, fname)
        if os.path.isfile(fpath):
            mtimes.append(str(int(os.path.getmtime(fpath))))
    js_dir = os.path.join(WEB_STATIC_DIR, "js")
    if os.path.isdir(js_dir):
        js_mtimes = [
            int(os.path.getmtime(os.path.join(js_dir, f)))
            for f in sorted(os.listdir(js_dir))
            if f.endswith(".js")
        ]
        if js_mtimes:
            mtimes.append(str(max(js_mtimes)))
    return "-".join(mtimes) or "1"


@routes.get('/sw.js')
async def service_worker(request):
    sw_path = os.path.join(WEB_STATIC_DIR, 'sw.js')
    with open(sw_path, "r", encoding="utf-8") as f:
        body = f.read().replace("__ASSET_V__", _get_asset_version())
    return web.Response(
        text=body,
        content_type="application/javascript",
        charset="utf-8",
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Service-Worker-Allowed": "/",
        },
    )


@routes.get('/')
async def index(request):
    pwa_login = request.query.get("pwa_login", "").strip()
    if pwa_login:
        uid = verify_pwa_token(pwa_login, purpose="login")
        if uid is not None:
            session_token = sign_pwa_token(uid, ttl_sec=PWA_SESSION_TTL, purpose="session")
            room_param = request.query.get("room", "").strip()
            track_param = request.query.get("track", "").strip()
            if room_param and re.match(r"^[a-zA-Z0-9_-]{4,24}$", room_param):
                redirect_to = f"/?room={room_param}"
            elif track_param and track_param.isdigit():
                redirect_to = f"/?track={track_param}"
            else:
                redirect_to = "/"
            resp = web.HTTPFound(redirect_to)
            resp.set_cookie(
                PWA_SESSION_COOKIE,
                session_token,
                max_age=PWA_SESSION_TTL,
                httponly=True,
                samesite="Lax",
                secure=WEBAPP_URL.startswith("https://"),
                path="/",
            )
            return resp

    html_path = os.path.join(WEB_STATIC_DIR, 'playlist.html')
    with open(html_path, "r", encoding="utf-8") as f:
        html = f.read().replace("__ASSET_V__", _get_asset_version())
    return web.Response(
        text=html,
        content_type="text/html",
        charset="utf-8",
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


@routes.get('/api/auth/me')
async def auth_me(request):
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'authenticated': False}, status=401)
    mode = "telegram" if request.headers.get("X-Telegram-Init-Data", "").strip() else "pwa"
    return web.json_response({'authenticated': True, 'user_id': user_id, 'mode': mode})


@routes.post('/api/pwa/login_link')
async def create_pwa_login_link(request):
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)
    token = sign_pwa_token(user_id, ttl_sec=PWA_LOGIN_TOKEN_TTL, purpose="login")
    return web.json_response({
        'url': f"{WEBAPP_URL}/?pwa_login={token}",
        'expires_in': PWA_LOGIN_TOKEN_TTL,
    })


@routes.get('/api/playlist')
async def get_playlist(request):
    user_id, username, full_name = _get_authenticated_user(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)
    from services.alerts import notify_user_activity
    notify_user_activity(user_id=user_id, username=username, full_name=full_name, source="Mini App")
        
    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute("""
            SELECT p.rowid,
                   p.file_id,
                   COALESCE(p.title, t.title),
                   COALESCE(p.performer, t.performer),
                   t.url,
                   m.loudness_lufs,
                   COALESCE(p.in_all, 1)
            FROM playlist p
            LEFT JOIN tracks t ON p.file_id = t.file_id
            LEFT JOIN track_audio_meta m ON p.file_id = m.file_id
            WHERE p.user_id = ?
            ORDER BY p.rowid DESC
        """, (user_id,)) as cursor:
            rows = await cursor.fetchall()

    tracks = []
    for row_id, file_id, title, performer, raw_url, loudness_lufs, in_all in rows:
        # Если у трека еще нет нормального названия, запускаем фоновую задачу, не задерживая ответ
        if not title or "spotify.com" in title.lower() or title == "Трек из Spotify":
            schedule_metadata_resolution(file_id)
            if title and ("spotify.com" in title.lower() or title == "Трек из Spotify"):
                title = None

        if not title:
            if raw_url and "spotify.com" not in raw_url.lower():
                if " - " in raw_url:
                    perf_part, title_part = raw_url.split(" - ", 1)
                    performer = performer or perf_part.strip().title()
                    title = title_part.strip().title()
                else:
                    title = raw_url.strip().title()
            else:
                title = "Loading title..."

        if not performer:
            performer = "Spotify"

        _cache_rowid_file_id(row_id, file_id)
        item_id = str(row_id)
        exp, sig = sign_media_token(item_id)
        signed_query = urlencode({"id": item_id, "exp": exp, "sig": sig})

        tracks.append({
            "share_id": row_id,
            "file_id": file_id,
            "title": title,
            "performer": performer,
            "name": f"{performer} — {title}",
            "stream_url": f"/api/stream?{signed_query}",
            "cover_url": f"/api/cover?{signed_query}",
            "loudness_lufs": loudness_lufs,
            "in_all": bool(in_all),
        })
        
    return web.json_response({'tracks': tracks})


@routes.get('/api/shared_track')
async def get_shared_track(request):
    """Возвращает метаданные и подписанные ссылки расшаренного трека по share_id (playlist.rowid)."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    raw_id = (request.query.get('id') or '').strip()
    if not raw_id.isdigit():
        return web.json_response({'error': 'Invalid track id'}, status=400)
    row_id = int(raw_id)

    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute("PRAGMA busy_timeout=5000")
        async with conn.execute(
            """
            SELECT p.rowid,
                   p.file_id,
                   COALESCE(p.title, t.title),
                   COALESCE(p.performer, t.performer),
                   m.loudness_lufs
            FROM playlist p
            LEFT JOIN tracks t ON p.file_id = t.file_id
            LEFT JOIN track_audio_meta m ON p.file_id = m.file_id
            WHERE p.rowid = ?
            LIMIT 1
            """,
            (row_id,),
        ) as cur:
            row = await cur.fetchone()
        if not row or not row[1]:
            return web.json_response({'error': 'Track not found'}, status=404)

        found_rowid, file_id, title, performer, loudness_lufs = row
        async with conn.execute(
            "SELECT 1 FROM playlist WHERE user_id = ? AND file_id = ? LIMIT 1",
            (user_id, file_id),
        ) as cur:
            in_playlist = bool(await cur.fetchone())

    _cache_rowid_file_id(found_rowid, file_id)
    item_id = str(found_rowid)
    exp, sig = sign_media_token(item_id)
    signed_query = urlencode({"id": item_id, "exp": exp, "sig": sig})

    clean_title = title or "Untitled"
    clean_performer = performer or "Spotify"
    return web.json_response({
        "track": {
            "share_id": found_rowid,
            "file_id": file_id,
            "title": clean_title,
            "performer": clean_performer,
            "name": f"{clean_performer} — {clean_title}",
            "stream_url": f"/api/stream?{signed_query}",
            "cover_url": f"/api/cover?{signed_query}",
            "loudness_lufs": loudness_lufs,
            "in_playlist": in_playlist,
        }
    })


@routes.post('/api/shared_track/save')
async def save_shared_track(request):
    """Мгновенно сохраняет расшаренный трек в библиотеку текущего пользователя."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({'error': 'Invalid JSON'}, status=400)

    raw_id = str(body.get('share_id') or '').strip()
    if not raw_id.isdigit():
        return web.json_response({'error': 'Invalid share_id'}, status=400)
    row_id = int(raw_id)

    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute("PRAGMA busy_timeout=5000")
        async with conn.execute(
            """
            SELECT p.file_id,
                   COALESCE(p.title, t.title),
                   COALESCE(p.performer, t.performer)
            FROM playlist p
            LEFT JOIN tracks t ON p.file_id = t.file_id
            WHERE p.rowid = ?
            LIMIT 1
            """,
            (row_id,),
        ) as cur:
            row = await cur.fetchone()
        if not row or not row[0]:
            return web.json_response({'error': 'Track not found'}, status=404)

        file_id, title, performer = row
        await conn.execute(
            """
            INSERT INTO playlist (user_id, file_id, title, performer, in_all)
            VALUES (?, ?, ?, ?, 1)
            ON CONFLICT(user_id, file_id) DO UPDATE SET in_all = 1
            """,
            (user_id, file_id, title or "Untitled", performer or "Spotify"),
        )
        await conn.commit()

    notify_user_playlist_updated(user_id, action="added", file_id=file_id)
    return web.json_response({"ok": True, "file_id": file_id})


@routes.post('/api/shared_track/prepare')
async def prepare_shared_track_message(request):
    """Готовит нативное Telegram аудио-сообщение с кнопкой 'Listen in SpotyBoty' для tg.shareMessage()."""
    global _bot_username_cache
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)
    if not bot_instance:
        return web.json_response({'error': 'Bot unavailable'}, status=503)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({'error': 'Invalid JSON'}, status=400)

    raw_id = str(body.get('share_id') or '').strip()
    if not raw_id.isdigit():
        return web.json_response({'error': 'Invalid share_id'}, status=400)
    row_id = int(raw_id)

    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute("PRAGMA busy_timeout=5000")
        async with conn.execute(
            "SELECT file_id FROM playlist WHERE rowid = ? LIMIT 1",
            (row_id,),
        ) as cur:
            row = await cur.fetchone()
    if not row or not row[0]:
        return web.json_response({'error': 'Track not found'}, status=404)

    file_id = row[0]
    if _bot_username_cache is None:
        try:
            me = await bot_instance.get_me()
            _bot_username_cache = me.username or ""
        except Exception:
            _bot_username_cache = ""

    bot_user = (_bot_username_cache or "").strip()
    tg_url = f"https://t.me/{bot_user}?startapp=track_{row_id}" if bot_user else f"{WEBAPP_URL}/t/{row_id}"
    markup = InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text="Listen in SpotyBoty", url=tg_url)]
    ])
    result = InlineQueryResultCachedAudio(
        id=f"track_{row_id}_{int(time.time())}",
        audio_file_id=file_id,
        reply_markup=markup,
    )

    try:
        prepared = await bot_instance.save_prepared_inline_message(
            user_id=user_id,
            result=result,
            allow_user_chats=True,
            allow_group_chats=True,
            allow_channel_chats=True,
        )
        return web.json_response({"prepared_id": prepared.id})
    except Exception as e:
        logger.warning("save_prepared_inline_message failed (row_id=%s): %s", row_id, e)
        return web.json_response({"error": "inline_prepare_failed"}, status=502)


@routes.get('/t/{share_id}/cover.jpg')
async def shared_track_og_cover(request):
    """Публичная обложка для OpenGraph-превью в Telegram-чатах (не протухает по HMAC exp)."""
    raw_id = (request.match_info.get('share_id') or '').strip()
    if not raw_id.isdigit():
        return web.Response(status=404)

    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute("PRAGMA busy_timeout=5000")
        async with conn.execute("SELECT file_id FROM playlist WHERE rowid = ? LIMIT 1", (int(raw_id),)) as cur:
            row = await cur.fetchone()
    if not row or not row[0]:
        return web.Response(status=404)

    cover_path = get_cover_cache_path(row[0])
    if not os.path.exists(cover_path):
        fallback_icon = os.path.join(WEB_STATIC_DIR, "icon-512.png")
        if os.path.exists(fallback_icon):
            return web.FileResponse(fallback_icon, headers={"Cache-Control": "public, max-age=86400"})
        return web.Response(status=404)

    return web.FileResponse(
        cover_path,
        headers={
            "Content-Type": "image/jpeg",
            "Cache-Control": "public, max-age=86400",
        },
    )


@routes.get('/t/{share_id}')
async def shared_track_og_page(request):
    """OpenGraph-страница для красивого превью трека с обложкой в Telegram и перехода в Mini App."""
    global _bot_username_cache
    raw_id = (request.match_info.get('share_id') or '').strip()
    if not raw_id.isdigit():
        return web.HTTPFound("/")
    row_id = int(raw_id)

    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute("PRAGMA busy_timeout=5000")
        async with conn.execute(
            """
            SELECT p.file_id,
                   COALESCE(p.title, t.title),
                   COALESCE(p.performer, t.performer)
            FROM playlist p
            LEFT JOIN tracks t ON p.file_id = t.file_id
            WHERE p.rowid = ?
            LIMIT 1
            """,
            (row_id,),
        ) as cur:
            row = await cur.fetchone()

    if not row or not row[0]:
        return web.HTTPFound("/")

    _fid, raw_title, raw_performer = row
    title = (raw_title or "Track").strip()
    performer = (raw_performer or "SpotyBoty").strip()

    if _bot_username_cache is None and bot_instance:
        try:
            me = await bot_instance.get_me()
            _bot_username_cache = me.username or ""
        except Exception:
            _bot_username_cache = ""

    bot_user = (_bot_username_cache or "").strip()
    tg_url = f"https://t.me/{bot_user}?startapp=track_{row_id}" if bot_user else f"{WEBAPP_URL}/?track={row_id}"
    cover_url = f"{WEBAPP_URL}/t/{row_id}/cover.jpg"
    page_url = f"{WEBAPP_URL}/t/{row_id}"

    esc_title = html.escape(title, quote=True)
    esc_perf = html.escape(performer, quote=True)
    esc_tg = html.escape(tg_url, quote=True)
    esc_cover = html.escape(cover_url, quote=True)
    esc_page = html.escape(page_url, quote=True)

    page_html = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{esc_perf} — {esc_title} | SpotyBoty</title>
<meta property="og:type" content="music.song">
<meta property="og:site_name" content="SpotyBoty">
<meta property="og:title" content="{esc_title}">
<meta property="og:description" content="{esc_perf} · Listen in SpotyBoty">
<meta property="og:url" content="{esc_page}">
<meta property="og:image" content="{esc_cover}">
<meta property="og:image:width" content="400">
<meta property="og:image:height" content="400">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="{esc_title}">
<meta name="twitter:description" content="{esc_perf}">
<meta name="twitter:image" content="{esc_cover}">
<style>
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0c0c0f;color:#fff;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;text-align:center;padding:24px}}
.card{{max-width:320px;width:100%;padding:24px;border-radius:20px;background:#16161d;border:1px solid rgba(255,255,255,.1)}}
img{{width:160px;height:160px;border-radius:14px;object-fit:cover;margin-bottom:14px}}
h1{{font-size:18px;margin:0 0 6px}}
p{{font-size:14px;color:#9ca3af;margin:0 0 18px}}
a{{display:inline-block;padding:11px 22px;border-radius:999px;background:#74d4a7;color:#11111b;font-weight:700;text-decoration:none;font-size:14px}}
</style>
<script>window.location.replace({json.dumps(tg_url)});</script>
</head>
<body>
<div class="card">
<img src="{esc_cover}" alt="">
<h1>{esc_title}</h1>
<p>{esc_perf}</p>
<a href="{esc_tg}">Open in SpotyBoty</a>
</div>
</body>
</html>"""
    return web.Response(text=page_html, content_type="text/html", charset="utf-8")


@routes.get('/api/track/loudness')
async def get_track_loudness(request):
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    file_id = (request.query.get('file_id') or '').strip()
    if not file_id:
        return web.json_response({'error': 'Missing file_id'}, status=400)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            "SELECT loudness_lufs FROM track_audio_meta WHERE file_id = ?",
            (file_id,),
        ) as cur:
            row = await cur.fetchone()
            if row and row[0] is not None:
                return web.json_response({'file_id': file_id, 'loudness_lufs': row[0]})

    # Сначала проверяем JSON, который media_go уже посчитал в фоне при кэшировании трека (0 мс)
    safe_hash = hashlib.md5(file_id.encode("utf-8")).hexdigest()
    wf_json = os.path.join(DATA_DIR, "waveforms", f"{safe_hash}.json")
    if os.path.isfile(wf_json):
        try:
            with open(wf_json, "r", encoding="utf-8") as f:
                wf_data = json.load(f)
            lufs_val = wf_data.get("loudness_lufs")
            if isinstance(lufs_val, (int, float)) and -50.0 <= float(lufs_val) <= 0.0:
                lufs = round(float(lufs_val), 2)
                async with aiosqlite.connect(DB_PATH) as conn:
                    await conn.execute(
                        "INSERT OR REPLACE INTO track_audio_meta (file_id, loudness_lufs) VALUES (?, ?)",
                        (file_id, lufs),
                    )
                    await conn.commit()
                return web.json_response({'file_id': file_id, 'loudness_lufs': lufs})
        except Exception:
            pass

    # Иначе, если трек уже лежит в локальном дисковом кэше media_go — замеряем LUFS за ~0.2 сек без запросов к Telegram
    cached_audio = os.path.join(AUDIO_CACHE_DIR, f"{safe_hash}.mp3")
    if not os.path.isfile(cached_audio):
        return web.json_response({'file_id': file_id, 'loudness_lufs': None})

    async with LOUDNESS_SEMAPHORE:
        lufs = await asyncio.to_thread(measure_loudness_lufs_sync, cached_audio)

    if lufs is not None:
        async with aiosqlite.connect(DB_PATH) as conn:
            await conn.execute(
                "INSERT OR REPLACE INTO track_audio_meta (file_id, loudness_lufs) VALUES (?, ?)",
                (file_id, lufs),
            )
            await conn.commit()

    return web.json_response({'file_id': file_id, 'loudness_lufs': lufs})


@routes.get('/api/waveform')
async def proxy_waveform(request):
    """Проксирует /api/waveform в Go media_go (127.0.0.1:4100), чтобы работало без правок Nginx."""
    qs = request.query_string
    target_url = f"{MEDIA_GO_UPSTREAM}/api/waveform" + (f"?{qs}" if qs else "")
    try:
        session = _get_http_session()
        async with session.get(target_url, timeout=18.0) as resp:
            body = await resp.read()
            headers = {}
            if resp.headers.get("Cache-Control"):
                headers["Cache-Control"] = resp.headers["Cache-Control"]
            if resp.headers.get("X-Media-Cache"):
                headers["X-Media-Cache"] = resp.headers["X-Media-Cache"]
            return web.Response(
                body=body,
                status=resp.status,
                content_type=resp.content_type or "application/json",
                headers=headers,
            )
    except Exception as e:
        logger.debug("Waveform proxy error: %s", e)
        return web.json_response({'error': 'Waveform unavailable'}, status=503)


@routes.delete('/api/playlist')
async def delete_track(request):
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    file_id = request.query.get('file_id')
    if not file_id:
        return web.json_response({'error': 'No file_id'}, status=400)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            "SELECT rowid FROM playlist WHERE user_id = ? AND file_id = ?",
            (user_id, file_id),
        ) as cur:
            row = await cur.fetchone()
            if row:
                _rowid_to_file_id_cache.pop(row[0], None)
        await conn.execute("DELETE FROM playlist WHERE user_id = ? AND file_id = ?", (user_id, file_id))
        await conn.execute(
            """
            DELETE FROM playlist_items
            WHERE file_id = ?
              AND playlist_id IN (SELECT id FROM user_playlists WHERE user_id = ?)
            """,
            (file_id, user_id),
        )
        await conn.commit()
    return web.json_response({'status': 'deleted'})


def _parse_playlist_id(request: web.Request) -> Optional[int]:
    raw = request.match_info.get('id', '')
    if not raw.isdigit():
        return None
    return int(raw)


@routes.get('/api/playlists')
async def list_user_playlists(request):
    """Возвращает пользовательские плейлисты (папки) вместе со списками track_ids."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            "SELECT id, name, emoji FROM user_playlists WHERE user_id = ? ORDER BY position ASC, id ASC",
            (user_id,),
        ) as cur:
            pl_rows = await cur.fetchall()

        async with conn.execute(
            """
            SELECT pi.playlist_id, pi.file_id
            FROM playlist_items pi
            INNER JOIN user_playlists up ON up.id = pi.playlist_id
            INNER JOIN playlist p ON p.user_id = up.user_id AND p.file_id = pi.file_id
            WHERE up.user_id = ?
            ORDER BY pi.position ASC, pi.rowid DESC
            """,
            (user_id,),
        ) as cur:
            item_rows = await cur.fetchall()

    items_by_pl: dict[int, list[str]] = {}
    for pl_id, fid in item_rows:
        items_by_pl.setdefault(pl_id, []).append(fid)

    playlists = [
        {
            "id": pl_id,
            "name": name,
            "emoji": emoji or "🎧",
            "track_ids": items_by_pl.get(pl_id, []),
        }
        for pl_id, name, emoji in pl_rows
    ]
    return web.json_response({"playlists": playlists})


@routes.post('/api/playlists')
async def create_user_playlist(request):
    """Создаёт новый пользовательский плейлист (до MAX_USER_PLAYLISTS штук на пользователя)."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({'error': 'Invalid JSON'}, status=400)

    name = str(body.get('name', '')).strip()[:MAX_PLAYLIST_NAME_LEN]
    emoji = str(body.get('emoji', '🎧')).strip()[:8] or '🎧'
    if not name:
        return web.json_response({'error': 'Name is required'}, status=400)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            "SELECT COUNT(*) FROM user_playlists WHERE user_id = ?",
            (user_id,),
        ) as cur:
            count = (await cur.fetchone())[0]
        if count >= MAX_USER_PLAYLISTS:
            return web.json_response(
                {'error': f'Maximum {MAX_USER_PLAYLISTS} playlists'},
                status=400,
            )

        async with conn.execute(
            "SELECT COALESCE(MAX(position), -1) + 1 FROM user_playlists WHERE user_id = ?",
            (user_id,),
        ) as cur:
            next_pos = (await cur.fetchone())[0]

        now_iso = datetime.now().isoformat()
        cur = await conn.execute(
            "INSERT INTO user_playlists (user_id, name, emoji, position, created_at) VALUES (?, ?, ?, ?, ?)",
            (user_id, name, emoji, next_pos, now_iso),
        )
        pl_id = cur.lastrowid
        await conn.commit()

    return web.json_response(
        {"playlist": {"id": pl_id, "name": name, "emoji": emoji, "track_ids": []}},
        status=201,
    )


@routes.put('/api/playlists/reorder')
async def reorder_user_playlists(request):
    """Сохраняет новый порядок вкладок пользовательских плейлистов."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({'error': 'Invalid JSON'}, status=400)

    raw_ids = body.get('playlist_ids')
    if not isinstance(raw_ids, list):
        return web.json_response({'error': 'playlist_ids list required'}, status=400)

    clean_ids = []
    seen = set()
    for item in raw_ids:
        try:
            pid = int(item)
        except (TypeError, ValueError):
            continue
        if pid not in seen:
            seen.add(pid)
            clean_ids.append(pid)

    async with aiosqlite.connect(DB_PATH) as conn:
        for pos, pid in enumerate(clean_ids):
            await conn.execute(
                "UPDATE user_playlists SET position = ? WHERE id = ? AND user_id = ?",
                (pos, pid, user_id),
            )
        await conn.commit()

    return web.json_response({'status': 'ok'})


@routes.patch('/api/playlists/{id}')
async def update_user_playlist(request):
    """Переименовывает или меняет эмодзи пользовательского плейлиста."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    pl_id = _parse_playlist_id(request)
    if pl_id is None:
        return web.json_response({'error': 'Invalid playlist id'}, status=400)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({'error': 'Invalid JSON'}, status=400)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            "SELECT name, emoji FROM user_playlists WHERE id = ? AND user_id = ?",
            (pl_id, user_id),
        ) as cur:
            row = await cur.fetchone()
        if not row:
            return web.json_response({'error': 'Not found'}, status=404)

        new_name = str(body.get('name', row[0])).strip()[:MAX_PLAYLIST_NAME_LEN] or row[0]
        new_emoji = str(body.get('emoji', row[1])).strip()[:8] or row[1]

        await conn.execute(
            "UPDATE user_playlists SET name = ?, emoji = ? WHERE id = ? AND user_id = ?",
            (new_name, new_emoji, pl_id, user_id),
        )
        await conn.commit()

    return web.json_response({"playlist": {"id": pl_id, "name": new_name, "emoji": new_emoji}})


@routes.delete('/api/playlists/{id}')
async def delete_user_playlist(request):
    """Удаляет пользовательский плейлист (сами треки в 'Все треки' сохраняются)."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    pl_id = _parse_playlist_id(request)
    if pl_id is None:
        return web.json_response({'error': 'Invalid playlist id'}, status=400)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            "SELECT 1 FROM user_playlists WHERE id = ? AND user_id = ?",
            (pl_id, user_id),
        ) as cur:
            if not await cur.fetchone():
                return web.json_response({'error': 'Not found'}, status=404)

        await conn.execute("DELETE FROM playlist_items WHERE playlist_id = ?", (pl_id,))
        await conn.execute("DELETE FROM user_playlists WHERE id = ? AND user_id = ?", (pl_id, user_id))
        # Подчищаем эксклюзивные треки (in_all = 0), которые больше не принадлежат ни одному плейлисту
        await conn.execute(
            """
            DELETE FROM playlist
            WHERE user_id = ?
              AND COALESCE(in_all, 1) = 0
              AND file_id NOT IN (
                  SELECT pi.file_id
                  FROM playlist_items pi
                  JOIN user_playlists up ON up.id = pi.playlist_id
                  WHERE up.user_id = ?
              )
            """,
            (user_id, user_id),
        )
        await conn.commit()

    return web.json_response({'status': 'deleted'})


@routes.post('/api/playlists/{id}/tracks')
async def add_tracks_to_user_playlist(request):
    """Добавляет один или несколько треков (file_ids) в пользовательский плейлист."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    pl_id = _parse_playlist_id(request)
    if pl_id is None:
        return web.json_response({'error': 'Invalid playlist id'}, status=400)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({'error': 'Invalid JSON'}, status=400)

    raw_ids = body.get('file_ids')
    if not isinstance(raw_ids, list) or not raw_ids:
        return web.json_response({'error': 'file_ids list required'}, status=400)

    clean_ids = [str(fid).strip() for fid in raw_ids if str(fid).strip()][:500]
    if not clean_ids:
        return web.json_response({'error': 'No valid file_ids'}, status=400)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            "SELECT 1 FROM user_playlists WHERE id = ? AND user_id = ?",
            (pl_id, user_id),
        ) as cur:
            if not await cur.fetchone():
                return web.json_response({'error': 'Not found'}, status=404)

        # Разрешаем добавлять только треки, которые есть в библиотеке этого пользователя
        placeholders = ",".join("?" for _ in clean_ids)
        async with conn.execute(
            f"SELECT file_id FROM playlist WHERE user_id = ? AND file_id IN ({placeholders})",
            [user_id, *clean_ids],
        ) as cur:
            allowed_ids = {r[0] for r in await cur.fetchall()}

        async with conn.execute(
            "SELECT COALESCE(MIN(position), 0) FROM playlist_items WHERE playlist_id = ?",
            (pl_id,),
        ) as cur:
            min_pos = (await cur.fetchone())[0]

        now_iso = datetime.now().isoformat()
        valid_ids = [fid for fid in clean_ids if fid in allowed_ids]
        to_insert = [
            (pl_id, fid, min_pos - 1 - idx, now_iso)
            for idx, fid in enumerate(valid_ids)
        ]
        if to_insert:
            await conn.executemany(
                "INSERT OR IGNORE INTO playlist_items (playlist_id, file_id, position, added_at) VALUES (?, ?, ?, ?)",
                to_insert,
            )
            await conn.commit()

    return web.json_response({'status': 'ok', 'added': len(to_insert)})


@routes.put('/api/playlists/{id}/reorder')
async def reorder_playlist_tracks(request):
    """Сохраняет ручной порядок треков внутри пользовательского плейлиста."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    pl_id = _parse_playlist_id(request)
    if pl_id is None:
        return web.json_response({'error': 'Invalid playlist id'}, status=400)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({'error': 'Invalid JSON'}, status=400)

    raw_ids = body.get('file_ids')
    if not isinstance(raw_ids, list):
        return web.json_response({'error': 'file_ids list required'}, status=400)

    clean_ids = []
    seen = set()
    for item in raw_ids[:1000]:
        fid = str(item).strip()
        if fid and fid not in seen:
            seen.add(fid)
            clean_ids.append(fid)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            "SELECT 1 FROM user_playlists WHERE id = ? AND user_id = ?",
            (pl_id, user_id),
        ) as cur:
            if not await cur.fetchone():
                return web.json_response({'error': 'Not found'}, status=404)

        await conn.executemany(
            "UPDATE playlist_items SET position = ? WHERE playlist_id = ? AND file_id = ?",
            [(pos, pl_id, fid) for pos, fid in enumerate(clean_ids)],
        )
        await conn.commit()

    return web.json_response({'status': 'ok'})


@routes.delete('/api/playlists/{id}/tracks')
async def remove_track_from_user_playlist(request):
    """Убирает трек только из конкретного пользовательского плейлиста."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    pl_id = _parse_playlist_id(request)
    if pl_id is None:
        return web.json_response({'error': 'Invalid playlist id'}, status=400)

    file_id = request.query.get('file_id')
    if not file_id:
        return web.json_response({'error': 'No file_id'}, status=400)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            "SELECT 1 FROM user_playlists WHERE id = ? AND user_id = ?",
            (pl_id, user_id),
        ) as cur:
            if not await cur.fetchone():
                return web.json_response({'error': 'Not found'}, status=404)

        await conn.execute(
            "DELETE FROM playlist_items WHERE playlist_id = ? AND file_id = ?",
            (pl_id, file_id),
        )
        await conn.commit()

    return web.json_response({'status': 'deleted'})


@routes.get('/api/stream')
async def stream_audio(request):
    """Проксирует аудиопоток с поддержкой Range-запросов и кэшированием Telegram file_path"""
    file_id = await _resolve_file_id_from_request(request)
    if not file_id:
        return web.Response(status=403, text="Forbidden")
    try:
        headers = {}
        if 'Range' in request.headers:
            headers['Range'] = request.headers['Range']

        session = _get_http_session()

        for attempt in range(2):
            file_path = await get_cached_file_path(file_id, force_refresh=(attempt > 0))
            direct_url = f"https://api.telegram.org/file/bot{bot_instance.token}/{file_path}"

            async with session.get(direct_url, headers=headers) as resp:
                if resp.status == 404 and attempt == 0:
                    _file_path_cache.pop(file_id, None)
                    continue

                raw_ct = resp.headers.get('Content-Type', '')
                if not raw_ct or raw_ct == 'application/octet-stream':
                    ext = os.path.splitext(file_path)[1].lower()
                    content_type = {
                        '.m4a': 'audio/mp4',
                        '.mp4': 'audio/mp4',
                        '.ogg': 'audio/ogg',
                        '.opus': 'audio/ogg',
                        '.mp3': 'audio/mpeg',
                    }.get(ext, 'audio/mpeg')
                else:
                    content_type = raw_ct

                response = web.StreamResponse(
                    status=resp.status,
                    headers={
                        'Content-Type': content_type,
                        'Accept-Ranges': 'bytes',
                        'Cache-Control': 'private, max-age=1800',
                    }
                )
                if 'Content-Range' in resp.headers:
                    response.headers['Content-Range'] = resp.headers['Content-Range']
                if 'Content-Length' in resp.headers:
                    response.headers['Content-Length'] = resp.headers['Content-Length']

                await response.prepare(request)
                async for chunk in resp.content.iter_chunked(16384):
                    await response.write(chunk)
                await response.write_eof()
                return response

        return web.Response(status=404, text="File not found")
    except Exception as e:
        logger.warning("Ошибка стриминга %s: %s", file_id, e)
        return web.Response(status=500, text=str(e))


@routes.post('/api/send_track')
async def send_track(request):
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    file_id = request.query.get('file_id')
    if not file_id:
        return web.json_response({'error': 'No file_id'}, status=400)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            "SELECT 1 FROM playlist WHERE user_id = ? AND file_id = ?",
            (user_id, file_id)
        ) as cur:
            if not await cur.fetchone():
                return web.json_response({'error': 'Track not found in playlist'}, status=404)

    try:
        await bot_instance.send_audio(chat_id=user_id, audio=file_id)
        return web.json_response({'status': 'sent'})
    except Exception as e:
        return web.json_response({'error': str(e)}, status=500)


@routes.post('/api/stats/play')
async def record_track_play(request):
    """Записывает прослушивание трека в play_history для персональной статистики."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({'error': 'Invalid JSON'}, status=400)

    file_id = str(body.get('file_id', '')).strip()
    if not file_id:
        return web.json_response({'error': 'file_id required'}, status=400)

    try:
        listened_sec = int(float(body.get('listened_sec', 0)))
    except (TypeError, ValueError):
        listened_sec = 0
    listened_sec = max(1, min(7200, listened_sec))

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            """
            SELECT COALESCE(p.title, t.title), COALESCE(p.performer, t.performer)
            FROM playlist p
            LEFT JOIN tracks t ON p.file_id = t.file_id
            WHERE p.user_id = ? AND p.file_id = ?
            LIMIT 1
            """,
            (user_id, file_id),
        ) as cur:
            row = await cur.fetchone()
        if not row:
            return web.json_response({'error': 'Not found'}, status=404)

        title = row[0] or str(body.get('title', '')).strip()[:160] or 'Untitled'
        performer = row[1] or str(body.get('performer', '')).strip()[:120] or 'Spotify'

        await conn.execute(
            """
            INSERT INTO play_history (user_id, file_id, title, performer, listened_sec, played_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (user_id, file_id, title, performer, listened_sec, datetime.now().isoformat()),
        )
        await conn.commit()

    return web.json_response({'status': 'ok'})


@routes.get('/api/stats')
async def get_user_stats(request):
    """Возвращает персональную статистику прослушиваний (Spotify Wrapped-карточка)."""
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    period = request.query.get('period', 'all')
    since_iso = None
    if period == '7d':
        since_iso = (datetime.now() - timedelta(days=7)).isoformat()
    elif period == '30d':
        since_iso = (datetime.now() - timedelta(days=30)).isoformat()

    where_sql = "WHERE user_id = ?"
    params: list = [user_id]
    if since_iso:
        where_sql += " AND played_at >= ?"
        params.append(since_iso)

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            f"""
            SELECT COUNT(*), COALESCE(SUM(listened_sec), 0), COUNT(DISTINCT file_id)
            FROM play_history
            {where_sql}
            """,
            params,
        ) as cur:
            summary_row = await cur.fetchone()

        total_plays = int(summary_row[0] or 0)
        total_seconds = int(summary_row[1] or 0)
        unique_tracks = int(summary_row[2] or 0)

        async with conn.execute(
            f"""
            SELECT performer, COUNT(*) AS plays, COALESCE(SUM(listened_sec), 0) AS secs
            FROM play_history
            {where_sql} AND performer IS NOT NULL AND TRIM(performer) != ''
            GROUP BY LOWER(TRIM(performer))
            ORDER BY plays DESC, secs DESC
            LIMIT 3
            """,
            params,
        ) as cur:
            artist_rows = await cur.fetchall()

        async with conn.execute(
            f"""
            SELECT h.file_id,
                   MAX(h.title) AS title,
                   MAX(h.performer) AS performer,
                   COUNT(*) AS plays,
                   COALESCE(SUM(h.listened_sec), 0) AS secs,
                   MAX(p.rowid) AS row_id
            FROM play_history h
            LEFT JOIN playlist p ON p.user_id = h.user_id AND p.file_id = h.file_id
            WHERE h.user_id = ? {"AND h.played_at >= ?" if since_iso else ""}
            GROUP BY h.file_id
            ORDER BY plays DESC, secs DESC
            LIMIT 5
            """,
            params,
        ) as cur:
            track_rows = await cur.fetchall()

    top_artists = [
        {"performer": r[0], "plays": int(r[1]), "seconds": int(r[2])}
        for r in artist_rows
    ]

    top_tracks = []
    for fid, title, performer, plays, secs, row_id in track_rows:
        cover_url = None
        if row_id is not None:
            _cache_rowid_file_id(row_id, fid)
            item_id = str(row_id)
            exp, sig = sign_media_token(item_id)
            cover_url = f"/api/cover?{urlencode({'id': item_id, 'exp': exp, 'sig': sig})}"
        top_tracks.append({
            "file_id": fid,
            "title": title or "Untitled",
            "performer": performer or "Spotify",
            "plays": int(plays),
            "seconds": int(secs),
            "cover_url": cover_url,
            "in_library": row_id is not None,
        })

    return web.json_response({
        "period": period,
        "total_plays": total_plays,
        "total_seconds": total_seconds,
        "unique_tracks": unique_tracks,
        "top_artists": top_artists,
        "top_tracks": top_tracks,
    })


@routes.get('/api/cover')
async def get_cover(request):
    file_id = await _resolve_file_id_from_request(request)
    if not file_id:
        return web.Response(status=403, text="Forbidden")
        
    cover_path = get_cover_cache_path(file_id)
    
    if os.path.exists(cover_path):
        if cover_path not in _checked_covers:
            _checked_covers.add(cover_path)
            if len(_checked_covers) > 2000:
                _checked_covers.clear()
            await asyncio.to_thread(optimize_existing_cover_file, cover_path)
        return web.FileResponse(cover_path, headers={"Cache-Control": "public, max-age=21600, immutable"})
        
    await resolve_track_metadata(file_id)
    
    if os.path.exists(cover_path):
        _checked_covers.add(cover_path)
        return web.FileResponse(cover_path, headers={"Cache-Control": "public, max-age=21600, immutable"})

    # Фоллбэк для треков, добавленных из кэша под новым Telegram file_id (без ID3 APIC внутри MP3)
    try:
        async with aiosqlite.connect(DB_PATH) as conn:
            async with conn.execute(
                "SELECT title, performer FROM playlist WHERE file_id = ? LIMIT 1",
                (file_id,),
            ) as cur:
                meta_row = await cur.fetchone()
            if meta_row and meta_row[0]:
                async with conn.execute(
                    "SELECT file_id FROM tracks WHERE LOWER(title) = LOWER(?) AND LOWER(COALESCE(performer, '')) = LOWER(?)",
                    (meta_row[0], meta_row[1] or ""),
                ) as cur:
                    for (other_fid,) in await cur.fetchall():
                        if alias_cached_cover(other_fid, file_id):
                            _checked_covers.add(cover_path)
                            return web.FileResponse(cover_path, headers={"Cache-Control": "public, max-age=21600, immutable"})
    except Exception:
        pass
         
    return web.Response(status=404)


@routes.get('/api/events')
async def playlist_events(request):
    """SSE-поток для мгновенного обновления плейлиста в Mini App при добавлении/удалении треков из бота."""
    user_id = _get_authenticated_user_id(request, allow_query=True)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)

    response = web.StreamResponse(
        status=200,
        headers={
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
    await response.prepare(request)

    queue: asyncio.Queue = asyncio.Queue(maxsize=32)
    user_queues = _playlist_event_queues.setdefault(user_id, set())
    user_queues.add(queue)

    try:
        await response.write(b": connected\n\n")
        while True:
            try:
                payload = await asyncio.wait_for(queue.get(), timeout=25.0)
                await response.write(f"event: playlist_updated\ndata: {payload}\n\n".encode("utf-8"))
            except asyncio.TimeoutError:
                await response.write(b": ping\n\n")
    except (asyncio.CancelledError, ConnectionResetError, BrokenPipeError, RuntimeError):
        pass
    finally:
        user_queues.discard(queue)
        if not user_queues:
            _playlist_event_queues.pop(user_id, None)

    return response


@routes.get('/api/room_config')
async def get_room_config(request):
    global _bot_username_cache
    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({'error': 'Unauthorized'}, status=401)
    if _bot_username_cache is None and bot_instance:
        try:
            me = await bot_instance.get_me()
            _bot_username_cache = me.username or ""
        except Exception as e:
            logger.warning("Не удалось получить username бота: %s", e)
            _bot_username_cache = ""
    return web.json_response({
        "bot_username": _bot_username_cache or "",
        "ws_path": "/ws/rooms/websocket",
        "ws_token": sign_pwa_token(user_id, ttl_sec=24 * 3600, purpose="session"),
    })


@routes.get('/ws/rooms/websocket')
async def proxy_rooms_websocket(request):
    """Проксирует WebSocket-соединения комнат на Elixir-сервис (Phoenix Channels)."""
    upstream_url = ROOMS_WS_UPSTREAM
    if request.query_string:
        upstream_url = f"{upstream_url}?{request.query_string}"

    session = _get_http_session()
    try:
        upstream_ws = await session.ws_connect(upstream_url, heartbeat=25)
    except Exception as e:
        logger.warning("Elixir rooms upstream unavailable (%s): %s", ROOMS_WS_UPSTREAM, e)
        return web.Response(status=503, text="Rooms service unavailable")

    client_ws = web.WebSocketResponse(heartbeat=25)
    await client_ws.prepare(request)

    async def forward_client_to_upstream():
        async for msg in client_ws:
            if msg.type == WSMsgType.TEXT:
                await upstream_ws.send_str(msg.data)
            elif msg.type == WSMsgType.BINARY:
                await upstream_ws.send_bytes(msg.data)
            elif msg.type in (WSMsgType.CLOSE, WSMsgType.ERROR):
                break

    async def forward_upstream_to_client():
        async for msg in upstream_ws:
            if msg.type == WSMsgType.TEXT:
                await client_ws.send_str(msg.data)
            elif msg.type == WSMsgType.BINARY:
                await client_ws.send_bytes(msg.data)
            elif msg.type in (WSMsgType.CLOSE, WSMsgType.ERROR):
                break

    tasks = [
        asyncio.create_task(forward_client_to_upstream()),
        asyncio.create_task(forward_upstream_to_client()),
    ]
    try:
        _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
    finally:
        if not upstream_ws.closed:
            await upstream_ws.close()
        if not client_ws.closed:
            await client_ws.close()

    return client_ws


async def _on_startup(app: web.Application):
    _get_http_session()


async def _on_cleanup(app: web.Application):
    global http_session
    if http_session and not http_session.closed:
        await http_session.close()


def create_web_app(bot: Bot) -> web.Application:
    """Создает единое aiohttp-приложение для WebApp-виджета и Telegram Webhook"""
    global bot_instance
    bot_instance = bot
    from web.discover import discover_routes
    app = web.Application()
    app.add_routes(routes)
    app.add_routes(discover_routes)
    app.router.add_static('/static', WEB_STATIC_DIR)
    app.on_startup.append(_on_startup)
    app.on_cleanup.append(_on_cleanup)
    return app