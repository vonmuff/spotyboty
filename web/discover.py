import asyncio
from datetime import datetime
import logging
import os
import secrets
import tempfile
import time
from typing import Optional

import aiosqlite
from aiohttp import web
from aiogram.types import BufferedInputFile, FSInputFile

from bot.config import (
    COLLECTION_BATCH_SIZE,
    DB_PATH,
    DOWNLOAD_TIMEOUT,
    MAX_COLLECTION_TRACKS,
    STORAGE_CHAT_ID,
)
from bot.database import log_request
from services.cache import (
    DOWNLOAD_SEMAPHORE,
    find_blacklisted_artist,
    find_cached_track,
    get_cookies_path,
)
from services.downloader import (
    _parse_ytm_duration,
    download_cover_bytes,
    download_direct_url_sync,
    download_track_fast_sync,
    get_ytmusic_client,
    inspect_direct_url_sync,
    is_allowed_cover_url,
    measure_loudness_lufs_sync,
    save_cover_to_cache,
)
from services.recommender import VALID_VIBES, get_artist_top_tracks, get_recommendations_for_user
from services.spotify import (
    inspect_spotify_collection_tracks_sync,
    inspect_spotify_metadata_sync,
    normalize_query,
    parse_deezer_track_url,
    parse_external_media_url,
    parse_spotify_url,
    search_deezer_sync,
    search_spotify_sync,
)

logger = logging.getLogger(__name__)

discover_routes = web.RouteTableDef()

MAX_DISCOVER_JOBS = 200
_discover_jobs: dict[str, dict] = {}
_active_user_urls: dict[tuple[int, str], str] = {}
_recommend_refresh_cooldown: dict[int, float] = {}
RECOMMEND_REFRESH_COOLDOWN_SEC = 2.5

# Кэш текстового поиска в Discover (5 минут, до 200 запросов)
_DISCOVER_SEARCH_CACHE: dict[str, tuple[float, list[dict]]] = {}
_DISCOVER_SEARCH_CACHE_TTL = 300.0
_DISCOVER_SEARCH_CACHE_MAX = 200
DISCOVER_SEARCH_LIMIT = 25

# Серверный кэш доверенных метаданных треков (30 минут, до 2000 записей)
# Защищает общую таблицу tracks от подмены метаданных (cache poisoning) со стороны клиента.
_VERIFIED_TRACK_META: dict[str, tuple[float, dict]] = {}
_VERIFIED_TRACK_META_TTL = 1800.0
_VERIFIED_TRACK_META_MAX = 2000


def _validate_and_normalize_track_url(raw_url: str) -> Optional[tuple[str, str]]:
    """
    Валидирует и нормализует URL трека для скачивания/импорта (защита от SSRF).
    Возвращает (canonical_source, canonical_url) или None для неподдерживаемых ссылок.
    """
    if not raw_url or not isinstance(raw_url, str):
        return None
    cleaned = raw_url.strip()
    if not cleaned or len(cleaned) > 1024:
        return None

    sp = parse_spotify_url(cleaned)
    if sp and sp[0] == "track":
        return "spotify", f"https://open.spotify.com/track/{sp[1]}"

    dz_id = parse_deezer_track_url(cleaned)
    if dz_id:
        return "deezer", f"https://www.deezer.com/track/{dz_id}"

    ext = parse_external_media_url(cleaned)
    if ext:
        return ext[0], ext[1]

    return None


def _sanitize_cover_url(raw_url: Optional[str]) -> Optional[str]:
    if not raw_url or not isinstance(raw_url, str):
        return None
    cleaned = raw_url.strip()
    return cleaned if is_allowed_cover_url(cleaned) else None


def _safe_int(val, default: int = 0) -> int:
    if isinstance(val, bool) or val is None:
        return default
    try:
        return max(0, int(val))
    except (TypeError, ValueError):
        return default


def _safe_playlist_id(raw_pl_id) -> Optional[int]:
    if isinstance(raw_pl_id, bool) or raw_pl_id is None:
        return None
    if isinstance(raw_pl_id, int):
        return raw_pl_id if raw_pl_id > 0 else None
    if isinstance(raw_pl_id, str) and raw_pl_id.isdigit():
        val = int(raw_pl_id)
        return val if val > 0 else None
    return None


def _remember_verified_tracks(items: list[dict]) -> None:
    """Сохраняет серверные метаданные треков, отданных пользователю через search/recommend/artist_top."""
    now = time.monotonic()
    exp = now + _VERIFIED_TRACK_META_TTL
    for item in items:
        if not isinstance(item, dict):
            continue
        parsed = _validate_and_normalize_track_url(str(item.get("url") or ""))
        if not parsed:
            continue
        source, canonical_url = parsed
        title = str(item.get("title") or "").strip()[:160]
        if not title:
            continue
        performer = str(item.get("performer") or "").strip()[:160]
        if len(_VERIFIED_TRACK_META) >= _VERIFIED_TRACK_META_MAX:
            # Удаляем просроченные; если всё ещё переполнено — очищаем старейшую четверть
            expired_keys = [k for k, (ts, _) in _VERIFIED_TRACK_META.items() if ts <= now]
            for k in expired_keys:
                _VERIFIED_TRACK_META.pop(k, None)
            if len(_VERIFIED_TRACK_META) >= _VERIFIED_TRACK_META_MAX:
                for k in list(_VERIFIED_TRACK_META.keys())[: _VERIFIED_TRACK_META_MAX // 4]:
                    _VERIFIED_TRACK_META.pop(k, None)
        _VERIFIED_TRACK_META[canonical_url] = (
            exp,
            {
                "url": canonical_url,
                "source": source,
                "title": title,
                "performer": performer or ("YouTube Music" if source == "youtube" else "Spotify"),
                "duration_sec": _safe_int(item.get("duration_sec"), 0),
                "cover_url": _sanitize_cover_url(item.get("cover_url")),
                "thumb_url": _sanitize_cover_url(item.get("thumb_url") or item.get("cover_url")),
                "isrc": (str(item.get("isrc")).strip() or None) if item.get("isrc") else None,
                "album": (str(item.get("album")).strip() or None) if item.get("album") else None,
            },
        )


def _get_verified_track_meta(canonical_url: str) -> Optional[dict]:
    entry = _VERIFIED_TRACK_META.get(canonical_url)
    if not entry:
        return None
    exp, meta = entry
    if exp <= time.monotonic():
        _VERIFIED_TRACK_META.pop(canonical_url, None)
        return None
    return dict(meta)


def _format_duration(sec: int) -> str:
    sec = max(0, int(sec or 0))
    m, s = divmod(sec, 60)
    return f"{m}:{s:02d}"


def _set_job_state(job_id: str, **updates) -> dict:
    job = _discover_jobs.get(job_id)
    if job is None:
        if len(_discover_jobs) >= MAX_DISCOVER_JOBS:
            oldest = next(iter(_discover_jobs))
            _discover_jobs.pop(oldest, None)
        job = {"job_id": job_id, "created_at": time.time()}
        _discover_jobs[job_id] = job
    job.update(updates)
    return job


async def _add_track_to_user_library(
    conn: aiosqlite.Connection,
    user_id: int,
    file_id: str,
    title: str,
    performer: str,
    playlist_id: Optional[int] = None,
    in_all: bool = True,
) -> None:
    await conn.execute(
        "INSERT OR IGNORE INTO playlist (user_id, file_id, title, performer, in_all) VALUES (?, ?, ?, ?, ?)",
        (user_id, file_id, title, performer, 1 if in_all else 0),
    )
    if in_all:
        await conn.execute(
            "UPDATE playlist SET in_all = 1 WHERE user_id = ? AND file_id = ? AND in_all = 0",
            (user_id, file_id),
        )
    if playlist_id is not None:
        async with conn.execute(
            "SELECT id FROM user_playlists WHERE id = ? AND user_id = ?",
            (playlist_id, user_id),
        ) as cur:
            if await cur.fetchone():
                async with conn.execute(
                    "SELECT COALESCE(MAX(position), -1) + 1 FROM playlist_items WHERE playlist_id = ?",
                    (playlist_id,),
                ) as pos_cur:
                    next_pos = (await pos_cur.fetchone())[0]
                await conn.execute(
                    """
                    INSERT OR IGNORE INTO playlist_items (playlist_id, file_id, position, added_at)
                    VALUES (?, ?, ?, ?)
                    """,
                    (playlist_id, file_id, next_pos, datetime.now().isoformat()),
                )


async def _run_discover_download_job(
    job_id: str,
    user_id: int,
    url: str,
    title: str,
    performer: str,
    source: str,
    duration_sec: int,
    cover_url: Optional[str],
    thumb_url: Optional[str],
    isrc: Optional[str],
    album: Optional[str],
    playlist_id: Optional[int],
    trusted_for_cache: bool = False,
) -> None:
    from web.server import bot_instance, notify_user_event, notify_user_playlist_updated

    def emit_progress(stage: str, text: str):
        _set_job_state(job_id, status="running", stage=stage, text=text)
        notify_user_event(user_id, "download_progress", {
            "job_id": job_id,
            "url": url,
            "stage": stage,
            "text": text,
        })

    loop = asyncio.get_running_loop()
    try:
        emit_progress("queued", "⏳ Queued...")
        async with DOWNLOAD_SEMAPHORE:
            # Повторная проверка кэша под семафором (защита от двойного скачивания)
            async with aiosqlite.connect(DB_PATH) as conn:
                cached_fid = await find_cached_track(conn, url, f"{performer} - {title}", exact_only=True)
                if cached_fid:
                    await _add_track_to_user_library(
                        conn, user_id, cached_fid, title, performer, playlist_id=playlist_id
                    )
                    await conn.commit()
                    _set_job_state(
                        job_id,
                        status="done",
                        stage="done",
                        text="Done",
                        file_id=cached_fid,
                        title=title,
                        performer=performer,
                    )
                    notify_user_event(user_id, "download_done", {
                        "job_id": job_id,
                        "url": url,
                        "file_id": cached_fid,
                        "title": title,
                        "performer": performer,
                    })
                    notify_user_playlist_updated(user_id, action="added", file_id=cached_fid)
                    return

            cookies_path = get_cookies_path()
            with tempfile.TemporaryDirectory() as temp_dir:
                def _stage_cb(stage_text: str):
                    st = "downloading" if ("Скачиваю" in stage_text or "Downloading" in stage_text) else "searching"
                    label = "⬇️ Downloading..." if st == "downloading" else "🔎 Searching..."
                    loop.call_soon_threadsafe(emit_progress, st, label)

                emit_progress("searching", "🔎 Searching...")
                if source in ("spotify", "deezer") and (not trusted_for_cache or not cover_url or not isrc):
                    try:
                        sp_meta = await asyncio.to_thread(inspect_spotify_metadata_sync, url)
                        if sp_meta and sp_meta.get("type") == "track":
                            if not trusted_for_cache:
                                title = str(sp_meta.get("title") or title).strip()[:160]
                                performer = str(sp_meta.get("performer") or performer).strip()[:160]
                                duration_sec = _safe_int(sp_meta.get("duration_sec"), duration_sec)
                                trusted_for_cache = True
                            cover_url = _sanitize_cover_url(sp_meta.get("cover_url")) or cover_url
                            thumb_url = _sanitize_cover_url(sp_meta.get("thumb_url")) or thumb_url or cover_url
                            isrc = sp_meta.get("isrc") or isrc
                            album = sp_meta.get("album") or album
                    except Exception:
                        pass
                elif source in ("youtube", "soundcloud") and not trusted_for_cache:
                    try:
                        ext_meta = await asyncio.to_thread(inspect_direct_url_sync, url, cookies_path)
                        if ext_meta and not ext_meta.get("is_live"):
                            title = str(ext_meta.get("title") or title).strip()[:160]
                            performer = str(ext_meta.get("performer") or performer).strip()[:160]
                            duration_sec = _safe_int(ext_meta.get("duration_sec"), duration_sec)
                            cover_url = _sanitize_cover_url(ext_meta.get("cover_url")) or cover_url
                            thumb_url = cover_url or thumb_url
                            trusted_for_cache = True
                    except Exception:
                        pass

                if find_blacklisted_artist(performer):
                    raise RuntimeError("Artist is blacklisted")

                if source in ("youtube", "soundcloud"):
                    dl_coro = asyncio.to_thread(
                        download_direct_url_sync,
                        url,
                        temp_dir,
                        title,
                        performer,
                        cookies_path,
                        _stage_cb,
                    )
                else:
                    dl_coro = asyncio.to_thread(
                        download_track_fast_sync,
                        title,
                        performer,
                        temp_dir,
                        duration_sec or None,
                        cookies_path,
                        _stage_cb,
                        isrc,
                        album,
                    )

                audio_path, cover_bytes, thumb_bytes = await asyncio.wait_for(
                    asyncio.gather(
                        dl_coro,
                        download_cover_bytes(cover_url),
                        download_cover_bytes(thumb_url),
                    ),
                    timeout=DOWNLOAD_TIMEOUT,
                )

                if not audio_path or not os.path.isfile(audio_path):
                    raise RuntimeError("Failed to download audio")

                emit_progress("uploading", "📤 Saving to library...")
                lufs_task = asyncio.create_task(asyncio.to_thread(measure_loudness_lufs_sync, audio_path))

                thumb_data = thumb_bytes or cover_bytes
                thumbnail = (
                    BufferedInputFile(thumb_data, filename="cover.jpg")
                    if thumb_data and thumb_data[:2] == b"\xff\xd8" and len(thumb_data) <= 200 * 1024
                    else None
                )

                upload_chat_id = STORAGE_CHAT_ID or user_id
                should_delete_msg = STORAGE_CHAT_ID is None

                try:
                    sent_msg = await bot_instance.send_audio(
                        chat_id=upload_chat_id,
                        audio=FSInputFile(audio_path),
                        title=title,
                        performer=performer,
                        duration=duration_sec or None,
                        thumbnail=thumbnail,
                        disable_notification=True,
                    )
                    lufs = await lufs_task
                except Exception:
                    lufs_task.cancel()
                    await asyncio.gather(lufs_task, return_exceptions=True)
                    raise

                if should_delete_msg:
                    try:
                        await bot_instance.delete_message(chat_id=upload_chat_id, message_id=sent_msg.message_id)
                    except Exception:
                        pass

                file_id = sent_msg.audio.file_id
                saved_title = sent_msg.audio.title or title
                saved_perf = sent_msg.audio.performer or performer

                if cover_bytes or thumb_bytes:
                    save_cover_to_cache(file_id, cover_bytes or thumb_bytes)

                async with aiosqlite.connect(DB_PATH) as conn:
                    if trusted_for_cache:
                        await conn.execute(
                            "INSERT OR IGNORE INTO tracks (url, file_id, title, performer) VALUES (?, ?, ?, ?)",
                            (url, file_id, saved_title, saved_perf),
                        )
                    if lufs is not None:
                        await conn.execute(
                            "INSERT OR REPLACE INTO track_audio_meta (file_id, loudness_lufs) VALUES (?, ?)",
                            (file_id, lufs),
                        )
                    await _add_track_to_user_library(
                        conn, user_id, file_id, saved_title, saved_perf, playlist_id=playlist_id
                    )
                    await conn.commit()

                _set_job_state(
                    job_id,
                    status="done",
                    stage="done",
                    text="Done",
                    file_id=file_id,
                    title=saved_title,
                    performer=saved_perf,
                )
                notify_user_event(user_id, "download_done", {
                    "job_id": job_id,
                    "url": url,
                    "file_id": file_id,
                    "title": saved_title,
                    "performer": saved_perf,
                })
                notify_user_playlist_updated(user_id, action="added", file_id=file_id)

    except asyncio.TimeoutError:
        err_msg = "Download timed out"
        _set_job_state(job_id, status="error", stage="error", error=err_msg)
        notify_user_event(user_id, "download_error", {"job_id": job_id, "url": url, "error": err_msg})
    except Exception as e:
        logger.warning("WebApp discover download failed (%s - %s): %s", performer, title, e)
        err_msg = "Failed to download track"
        _set_job_state(job_id, status="error", stage="error", error=err_msg)
        notify_user_event(user_id, "download_error", {"job_id": job_id, "url": url, "error": err_msg})
    finally:
        if _active_user_urls.get((user_id, url)) == job_id:
            _active_user_urls.pop((user_id, url), None)


def _search_ytmusic_songs_sync(query: str, limit: int = 10) -> list[dict]:
    """Резервный поиск песен на YouTube Music, если Spotify API недоступен или вернул пусто."""
    ytm = get_ytmusic_client()
    items = ytm.search(query, filter="songs", limit=limit) or []
    out = []
    for item in items:
        vid = item.get("videoId")
        if not vid:
            continue
        title = (item.get("title") or "Untitled").strip()
        artists = ", ".join(a.get("name", "").strip() for a in (item.get("artists") or []) if a.get("name"))
        dur_sec = int(item.get("duration_seconds") or _parse_ytm_duration(item.get("duration")) or 0)
        thumbs = item.get("thumbnails") or []
        thumb_url = thumbs[-1].get("url", "") if thumbs else ""
        out.append({
            "id": vid,
            "url": f"https://www.youtube.com/watch?v={vid}",
            "source": "youtube",
            "title": title,
            "performer": artists or "YouTube Music",
            "duration_sec": dur_sec,
            "duration": _format_duration(dur_sec) if dur_sec else (item.get("duration") or ""),
            "cover_url": thumb_url,
            "thumb_url": thumb_url,
            "isrc": None,
            "album": ((item.get("album") or {}).get("name") or None) if isinstance(item.get("album"), dict) else None,
        })
    return out


@discover_routes.get("/api/discover/search")
async def discover_search(request: web.Request):
    from web.server import _get_authenticated_user_id

    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({"error": "Unauthorized"}, status=401)

    raw_q = (request.query.get("q") or "").strip()
    if len(raw_q) < 2:
        return web.json_response({"results": []})

    clean_q = await normalize_query(raw_q)
    raw_items: list[dict] = []
    collection_meta: Optional[dict] = None

    ext_media = parse_external_media_url(clean_q)
    sp_parsed = parse_spotify_url(clean_q)

    if ext_media:
        source_name, canonical_url = ext_media
        meta = await asyncio.to_thread(inspect_direct_url_sync, canonical_url, get_cookies_path())
        if meta and not meta.get("is_live") and (meta.get("duration_sec", 0) <= 20 * 60):
            raw_items.append({
                "id": canonical_url,
                "url": canonical_url,
                "source": source_name,
                "title": meta["title"],
                "performer": meta["performer"],
                "duration_sec": meta.get("duration_sec", 0),
                "duration": _format_duration(meta.get("duration_sec", 0)),
                "cover_url": meta.get("cover_url") or "",
                "thumb_url": meta.get("cover_url") or "",
                "isrc": None,
                "album": None,
            })
    elif sp_parsed and sp_parsed[0] in ("playlist", "album"):
        col = await asyncio.to_thread(
            inspect_spotify_collection_tracks_sync,
            sp_parsed[0],
            sp_parsed[1],
            MAX_COLLECTION_TRACKS,
        )
        if col.get("error"):
            return web.json_response({"results": [], "error": col["error"]})
        raw_items = col.get("tracks") or []
        collection_meta = {
            "type": col.get("type", sp_parsed[0]),
            "title": col.get("title", "Playlist"),
            "cover_url": col.get("cover_url", ""),
            "total_tracks": col.get("total_tracks", len(raw_items)),
            "loaded_tracks": len(raw_items),
            "source": col.get("source", "api"),
            "batch_size": COLLECTION_BATCH_SIZE,
        }
    elif sp_parsed and sp_parsed[0] == "track":
        meta = await asyncio.to_thread(inspect_spotify_metadata_sync, clean_q)
        if meta and meta.get("type") == "track":
            raw_items.append({
                "id": sp_parsed[1],
                "url": meta["url"],
                "source": "spotify",
                "title": meta["title"],
                "performer": meta["performer"],
                "duration_sec": meta.get("duration_sec", 0),
                "duration": _format_duration(meta.get("duration_sec", 0)),
                "cover_url": meta.get("cover_url") or "",
                "thumb_url": meta.get("thumb_url") or meta.get("cover_url") or "",
                "isrc": meta.get("isrc"),
                "album": meta.get("album"),
            })
    else:
        search_cache_key = clean_q.lower()
        now_mono = time.monotonic()
        cached_search = _DISCOVER_SEARCH_CACHE.get(search_cache_key)
        if cached_search and cached_search[0] > now_mono:
            raw_items = list(cached_search[1])
        else:
            # 1) Deezer Public API (keep-alive, до 25 треков за 1 быстрый запрос без Spotify Dev Mode лимита 10)
            try:
                dz_results = await asyncio.to_thread(search_deezer_sync, clean_q, DISCOVER_SEARCH_LIMIT, 0)
                for item in dz_results:
                    raw_items.append({
                        "id": item["id"],
                        "url": item["url"],
                        "source": "deezer",
                        "title": item["title"],
                        "performer": item["performer"],
                        "duration_sec": item.get("duration_sec", 0),
                        "duration": item.get("duration") or _format_duration(item.get("duration_sec", 0)),
                        "cover_url": item.get("cover_url") or "",
                        "thumb_url": item.get("thumb_url") or item.get("cover_url") or "",
                        "isrc": item.get("isrc"),
                        "album": item.get("album"),
                    })
            except Exception as e:
                logger.warning("Discover Deezer search failed for %r: %s", clean_q, e)

            # 2) Фолбэк на Spotify API (если Deezer ничего не вернул)
            if not raw_items:
                try:
                    sp_results = await asyncio.to_thread(search_spotify_sync, clean_q, 10, 0)
                    for item in sp_results:
                        raw_items.append({
                            "id": item["id"],
                            "url": item["url"],
                            "source": "spotify",
                            "title": item["title"],
                            "performer": item["performer"],
                            "duration_sec": item.get("duration_sec", 0),
                            "duration": item.get("duration") or _format_duration(item.get("duration_sec", 0)),
                            "cover_url": item.get("cover_url") or "",
                            "thumb_url": item.get("thumb_url") or item.get("cover_url") or "",
                            "isrc": item.get("isrc"),
                            "album": item.get("album"),
                        })
                except Exception as e:
                    logger.warning("Discover Spotify fallback search failed for %r: %s", clean_q, e)

            # 3) Фолбэк на YouTube Music (до 25 треков)
            if not raw_items:
                try:
                    raw_items = await asyncio.to_thread(_search_ytmusic_songs_sync, clean_q, DISCOVER_SEARCH_LIMIT)
                except Exception as e:
                    logger.warning("Discover YTMusic fallback search failed for %r: %s", clean_q, e)

            if raw_items:
                if len(_DISCOVER_SEARCH_CACHE) >= _DISCOVER_SEARCH_CACHE_MAX:
                    _DISCOVER_SEARCH_CACHE.clear()
                _DISCOVER_SEARCH_CACHE[search_cache_key] = (now_mono + _DISCOVER_SEARCH_CACHE_TTL, list(raw_items))

    # Проверяем, какие треки уже в общем кэше и какие уже в плейлисте пользователя
    from web.server import MAX_PLAYLIST_NAME_LEN

    results = []
    existing_pl_id: Optional[int] = None
    existing_pl_name: Optional[str] = None
    existing_pl_file_ids: set[str] = set()

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute("SELECT file_id, in_all FROM playlist WHERE user_id = ?", (user_id,)) as cur:
            pl_rows = await cur.fetchall()
            user_file_ids = {row[0] for row in pl_rows}
            user_all_file_ids = {row[0] for row in pl_rows if row[1]}

        if collection_meta is not None:
            cand_name = (collection_meta["title"][:MAX_PLAYLIST_NAME_LEN]).strip() or "Spotify Playlist"
            async with conn.execute(
                """
                SELECT id, name FROM user_playlists
                WHERE user_id = ? AND LOWER(name) = LOWER(?)
                ORDER BY id DESC LIMIT 1
                """,
                (user_id, cand_name),
            ) as cur:
                row = await cur.fetchone()
            if row:
                existing_pl_id, existing_pl_name = row[0], row[1]
                async with conn.execute(
                    "SELECT file_id FROM playlist_items WHERE playlist_id = ?",
                    (existing_pl_id,),
                ) as cur:
                    existing_pl_file_ids = {r[0] for r in await cur.fetchall()}

        for item in raw_items:
            if find_blacklisted_artist(item.get("performer", "")):
                continue
            full_title = f"{item['performer']} - {item['title']}"
            cached_fid = await find_cached_track(conn, item["url"], full_title, exact_only=True)
            active_job_id = _active_user_urls.get((user_id, item["url"]))
            results.append({
                **item,
                "cached": bool(cached_fid),
                "file_id": cached_fid,
                "in_playlist": bool(cached_fid and cached_fid in user_file_ids),
                "in_all": bool(cached_fid and cached_fid in user_all_file_ids),
                "in_existing_playlist": bool(cached_fid and cached_fid in existing_pl_file_ids),
                "active_job_id": active_job_id,
            })

    _remember_verified_tracks(results)

    if collection_meta is not None:
        if not results:
            return web.json_response({
                "results": [],
                "error": "Could not load tracks from this playlist (it may be private, empty, or restricted).",
            })
        collection_meta["cached_count"] = sum(1 for r in results if r["cached"])
        collection_meta["in_playlist_count"] = sum(1 for r in results if r["in_playlist"])
        collection_meta["missing_all_count"] = sum(1 for r in results if not r["in_all"])
        if existing_pl_id is not None:
            collection_meta["existing_playlist_id"] = existing_pl_id
            collection_meta["existing_playlist_name"] = existing_pl_name
            collection_meta["existing_playlist_missing_count"] = sum(
                1 for r in results if not r["in_existing_playlist"]
            )
        return web.json_response({"collection": collection_meta, "results": results})

    return web.json_response({"results": results})


@discover_routes.get("/api/discover/recommend")
async def discover_recommend(request: web.Request):
    """Персональные рекомендации на базе локального графового движка (без внешних LLM)."""
    from web.server import _get_authenticated_user_id

    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({"error": "Unauthorized"}, status=401)

    vibe = (request.query.get("vibe") or "for_you").strip().lower()
    if vibe not in VALID_VIBES:
        vibe = "for_you"

    want_refresh = (request.query.get("refresh") or "").strip() in ("1", "true", "yes")
    do_refresh = False
    if want_refresh:
        now = time.monotonic()
        last_refresh = _recommend_refresh_cooldown.get(user_id, 0.0)
        if now - last_refresh >= RECOMMEND_REFRESH_COOLDOWN_SEC:
            _recommend_refresh_cooldown[user_id] = now
            do_refresh = True

    rec_data = await get_recommendations_for_user(
        user_id=user_id,
        vibe=vibe,
        limit=10,
        refresh=do_refresh,
    )
    raw_items = rec_data.get("items") or []

    results = []
    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute("PRAGMA busy_timeout=5000")
        async with conn.execute("SELECT file_id, in_all FROM playlist WHERE user_id = ?", (user_id,)) as cur:
            pl_rows = await cur.fetchall()
            user_file_ids = {row[0] for row in pl_rows}
            user_all_file_ids = {row[0] for row in pl_rows if row[1]}

        for item in raw_items:
            if find_blacklisted_artist(item.get("performer", "")):
                continue
            full_title = f"{item['performer']} - {item['title']}"
            cached_fid = await find_cached_track(conn, item["url"], full_title, exact_only=True)
            active_job_id = _active_user_urls.get((user_id, item["url"]))
            results.append({
                "id": item["id"],
                "url": item["url"],
                "source": item.get("source", "deezer"),
                "title": item["title"],
                "performer": item["performer"],
                "duration_sec": item.get("duration_sec", 0),
                "duration": item.get("duration") or _format_duration(item.get("duration_sec", 0)),
                "cover_url": item.get("cover_url") or "",
                "thumb_url": item.get("thumb_url") or item.get("cover_url") or "",
                "isrc": item.get("isrc"),
                "album": item.get("album"),
                "reason": item.get("reason") or "",
                "cached": bool(cached_fid),
                "file_id": cached_fid,
                "in_playlist": bool(cached_fid and cached_fid in user_file_ids),
                "in_all": bool(cached_fid and cached_fid in user_all_file_ids),
                "active_job_id": active_job_id,
            })

    _remember_verified_tracks(results)

    return web.json_response({
        "vibe": vibe,
        "cached": bool(rec_data.get("cached")),
        "results": results,
    })


@discover_routes.get("/api/discover/artist_top")
async def discover_artist_top(request: web.Request):
    """Возвращает топ-10 самых популярных треков указанного исполнителя (Deezer Public API)."""
    from web.server import _get_authenticated_user_id

    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({"error": "Unauthorized"}, status=401)

    artist_name = (request.query.get("name") or "").strip()
    if len(artist_name) < 1:
        return web.json_response({"error": "Artist name required"}, status=400)

    data = await get_artist_top_tracks(artist_name, limit=10)
    if data.get("blocked"):
        return web.json_response({"artist": None, "results": [], "error": "This artist is blocked."})

    raw_items = data.get("items") or []
    results = []
    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute("PRAGMA busy_timeout=5000")
        async with conn.execute("SELECT file_id, in_all FROM playlist WHERE user_id = ?", (user_id,)) as cur:
            pl_rows = await cur.fetchall()
            user_file_ids = {row[0] for row in pl_rows}
            user_all_file_ids = {row[0] for row in pl_rows if row[1]}

        for item in raw_items:
            if find_blacklisted_artist(item.get("performer", "")):
                continue
            full_title = f"{item['performer']} - {item['title']}"
            cached_fid = await find_cached_track(conn, item["url"], full_title, exact_only=True)
            active_job_id = _active_user_urls.get((user_id, item["url"]))
            results.append({
                "id": item["id"],
                "url": item["url"],
                "source": item.get("source", "deezer"),
                "title": item["title"],
                "performer": item["performer"],
                "duration_sec": item.get("duration_sec", 0),
                "duration": item.get("duration") or _format_duration(item.get("duration_sec", 0)),
                "cover_url": item.get("cover_url") or "",
                "thumb_url": item.get("thumb_url") or item.get("cover_url") or "",
                "isrc": item.get("isrc"),
                "album": item.get("album"),
                "cached": bool(cached_fid),
                "file_id": cached_fid,
                "in_playlist": bool(cached_fid and cached_fid in user_file_ids),
                "in_all": bool(cached_fid and cached_fid in user_all_file_ids),
                "active_job_id": active_job_id,
            })

    _remember_verified_tracks(results)

    return web.json_response({
        "artist": data.get("artist"),
        "results": results,
    })


@discover_routes.post("/api/discover/download")
async def discover_download(request: web.Request):
    from web.server import _get_authenticated_user_id, notify_user_playlist_updated

    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({"error": "Unauthorized"}, status=401)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "Invalid JSON"}, status=400)
    if not isinstance(body, dict):
        return web.json_response({"error": "Invalid JSON body"}, status=400)

    raw_url = str(body.get("url") or "").strip()
    validated = _validate_and_normalize_track_url(raw_url)
    if not validated:
        return web.json_response({"error": "Unsupported or invalid track URL"}, status=400)

    source, url = validated
    verified = _get_verified_track_meta(url)
    if verified:
        title = verified["title"]
        performer = verified["performer"]
        duration_sec = verified["duration_sec"]
        cover_url = verified["cover_url"]
        thumb_url = verified["thumb_url"]
        isrc = verified["isrc"]
        album = verified["album"]
        trusted_for_cache = True
    else:
        title = str(body.get("title") or "").strip()[:160]
        performer = str(body.get("performer") or "").strip()[:160]
        duration_sec = _safe_int(body.get("duration_sec"), 0)
        cover_url = _sanitize_cover_url(body.get("cover_url"))
        thumb_url = _sanitize_cover_url(body.get("thumb_url")) or cover_url
        isrc = str(body.get("isrc") or "").strip()[:32] or None
        album = str(body.get("album") or "").strip()[:160] or None
        trusted_for_cache = False

    playlist_id = _safe_playlist_id(body.get("playlist_id"))

    if not url or not title:
        return web.json_response({"error": "Missing track url or title"}, status=400)

    if find_blacklisted_artist(performer):
        return web.json_response({"error": "Artist is blacklisted"}, status=403)

    await log_request(
        user_id=user_id,
        request=f"{performer} - {title}",
        cache_key=url,
        action="webapp_download",
    )

    # 1. Быстрый путь: трек уже есть в кэше — добавляем в плейлист мгновенно (0 сек)
    async with aiosqlite.connect(DB_PATH) as conn:
        cached_fid = await find_cached_track(conn, url, f"{performer} - {title}", exact_only=True)
        if cached_fid:
            await _add_track_to_user_library(
                conn, user_id, cached_fid, title, performer or "Spotify", playlist_id=playlist_id
            )
            await conn.commit()
            notify_user_playlist_updated(user_id, action="added", file_id=cached_fid)
            return web.json_response({
                "status": "done",
                "cached": True,
                "file_id": cached_fid,
            })

    # 2. Если этот пользователь уже качает этот URL — возвращаем существующий job_id
    existing_job = _active_user_urls.get((user_id, url))
    if existing_job and existing_job in _discover_jobs:
        return web.json_response({"status": "queued", "job_id": existing_job}, status=202)

    job_id = secrets.token_hex(6)
    _active_user_urls[(user_id, url)] = job_id
    _set_job_state(job_id, user_id=user_id, url=url, status="queued", stage="queued", text="⏳ Queued...")

    asyncio.create_task(
        _run_discover_download_job(
            job_id=job_id,
            user_id=user_id,
            url=url,
            title=title,
            performer=performer or "Spotify",
            source=source,
            duration_sec=duration_sec,
            cover_url=cover_url,
            thumb_url=thumb_url,
            isrc=isrc,
            album=album,
            playlist_id=playlist_id,
            trusted_for_cache=trusted_for_cache,
        )
    )
    return web.json_response({"status": "queued", "job_id": job_id}, status=202)


async def _run_collection_import_job(
    job_id: str,
    user_id: int,
    tracks: list[dict],
    playlist_id: Optional[int],
) -> None:
    from web.server import bot_instance, notify_user_event, notify_user_playlist_updated

    total = len(tracks)
    completed = 0
    added = 0
    failed = 0

    def emit_col(event_name: str, status: str):
        pct = int(round((completed / max(1, total)) * 100))
        _set_job_state(
            job_id,
            status=status,
            stage=status,
            completed=completed,
            total=total,
            added=added,
            failed=failed,
            pct=pct,
            playlist_id=playlist_id,
        )
        notify_user_event(user_id, event_name, {
            "job_id": job_id,
            "completed": completed,
            "total": total,
            "added": added,
            "failed": failed,
            "pct": pct,
            "playlist_id": playlist_id,
        })

    emit_col("collection_progress", "running")
    cookies_path = get_cookies_path()

    for item in tracks:
        if not isinstance(item, dict):
            completed += 1
            emit_col("collection_progress", "running")
            continue

        validated = _validate_and_normalize_track_url(str(item.get("url") or ""))
        if not validated:
            completed += 1
            emit_col("collection_progress", "running")
            continue

        source, url = validated
        verified = _get_verified_track_meta(url)
        if verified:
            title = verified["title"]
            performer = verified["performer"]
            duration_sec = verified["duration_sec"]
            cover_url = verified["cover_url"]
            thumb_url = verified["thumb_url"]
            isrc = verified["isrc"]
            album = verified["album"]
            trusted_for_cache = True
        else:
            title = str(item.get("title") or "").strip()[:160]
            performer = str(item.get("performer") or "Spotify").strip()[:160]
            duration_sec = _safe_int(item.get("duration_sec"), 0)
            cover_url = _sanitize_cover_url(item.get("cover_url"))
            thumb_url = _sanitize_cover_url(item.get("thumb_url")) or cover_url
            isrc = str(item.get("isrc") or "").strip()[:32] or None
            album = str(item.get("album") or "").strip()[:160] or None
            trusted_for_cache = False

        if not url or not title or find_blacklisted_artist(performer):
            completed += 1
            emit_col("collection_progress", "running")
            continue

        try:
            # 1. Мгновенный кэш-хит (0 сек)
            async with aiosqlite.connect(DB_PATH) as conn:
                cached_fid = await find_cached_track(conn, url, f"{performer} - {title}", exact_only=True)
                if cached_fid:
                    await _add_track_to_user_library(
                        conn,
                        user_id,
                        cached_fid,
                        title,
                        performer,
                        playlist_id=playlist_id,
                        in_all=(playlist_id is None),
                    )
                    await conn.commit()
                    added += 1
                    completed += 1
                    notify_user_playlist_updated(user_id, action="added", file_id=cached_fid)
                    emit_col("collection_progress", "running")
                    continue

            # 2. Скачивание нового трека под семафором (по 1 треку, без перегрузки B1s)
            async with DOWNLOAD_SEMAPHORE:
                async with aiosqlite.connect(DB_PATH) as conn:
                    cached_fid = await find_cached_track(conn, url, f"{performer} - {title}", exact_only=True)
                    if cached_fid:
                        await _add_track_to_user_library(
                            conn,
                            user_id,
                            cached_fid,
                            title,
                            performer,
                            playlist_id=playlist_id,
                            in_all=(playlist_id is None),
                        )
                        await conn.commit()
                        added += 1
                        completed += 1
                        notify_user_playlist_updated(user_id, action="added", file_id=cached_fid)
                        emit_col("collection_progress", "running")
                        continue

                if source in ("spotify", "deezer") and (not trusted_for_cache or not cover_url or not isrc):
                    try:
                        sp_meta = await asyncio.to_thread(inspect_spotify_metadata_sync, url)
                        if sp_meta and sp_meta.get("type") == "track":
                            if not trusted_for_cache:
                                title = str(sp_meta.get("title") or title).strip()[:160]
                                performer = str(sp_meta.get("performer") or performer).strip()[:160]
                                duration_sec = _safe_int(sp_meta.get("duration_sec"), duration_sec)
                                trusted_for_cache = True
                            cover_url = _sanitize_cover_url(sp_meta.get("cover_url")) or cover_url
                            thumb_url = _sanitize_cover_url(sp_meta.get("thumb_url")) or thumb_url or cover_url
                            isrc = sp_meta.get("isrc") or isrc
                            album = sp_meta.get("album") or album
                    except Exception:
                        pass
                elif source in ("youtube", "soundcloud") and not trusted_for_cache:
                    try:
                        ext_meta = await asyncio.to_thread(inspect_direct_url_sync, url, cookies_path)
                        if ext_meta and not ext_meta.get("is_live"):
                            title = str(ext_meta.get("title") or title).strip()[:160]
                            performer = str(ext_meta.get("performer") or performer).strip()[:160]
                            duration_sec = _safe_int(ext_meta.get("duration_sec"), duration_sec)
                            cover_url = _sanitize_cover_url(ext_meta.get("cover_url")) or cover_url
                            thumb_url = cover_url or thumb_url
                            trusted_for_cache = True
                    except Exception:
                        pass

                if find_blacklisted_artist(performer):
                    completed += 1
                    emit_col("collection_progress", "running")
                    continue

                with tempfile.TemporaryDirectory() as temp_dir:
                    if source in ("youtube", "soundcloud"):
                        dl_coro = asyncio.to_thread(
                            download_direct_url_sync,
                            url,
                            temp_dir,
                            title,
                            performer,
                            cookies_path,
                            None,
                        )
                    else:
                        dl_coro = asyncio.to_thread(
                            download_track_fast_sync,
                            title,
                            performer,
                            temp_dir,
                            duration_sec or None,
                            cookies_path,
                            None,
                            isrc,
                            album,
                        )
                    audio_path, cover_bytes, thumb_bytes = await asyncio.wait_for(
                        asyncio.gather(
                            dl_coro,
                            download_cover_bytes(cover_url),
                            download_cover_bytes(thumb_url),
                        ),
                        timeout=DOWNLOAD_TIMEOUT,
                    )

                    if not audio_path or not os.path.isfile(audio_path):
                        raise RuntimeError("download_failed")

                    lufs_task = asyncio.create_task(asyncio.to_thread(measure_loudness_lufs_sync, audio_path))
                    thumb_data = thumb_bytes or cover_bytes
                    thumbnail = (
                        BufferedInputFile(thumb_data, filename="cover.jpg")
                        if thumb_data and thumb_data[:2] == b"\xff\xd8" and len(thumb_data) <= 200 * 1024
                        else None
                    )
                    upload_chat_id = STORAGE_CHAT_ID or user_id
                    should_delete_msg = STORAGE_CHAT_ID is None

                    try:
                        sent_msg = await bot_instance.send_audio(
                            chat_id=upload_chat_id,
                            audio=FSInputFile(audio_path),
                            title=title,
                            performer=performer,
                            duration=duration_sec or None,
                            thumbnail=thumbnail,
                            disable_notification=True,
                        )
                        lufs = await lufs_task
                    except Exception:
                        lufs_task.cancel()
                        await asyncio.gather(lufs_task, return_exceptions=True)
                        raise

                    if should_delete_msg:
                        try:
                            await bot_instance.delete_message(chat_id=upload_chat_id, message_id=sent_msg.message_id)
                        except Exception:
                            pass

                    file_id = sent_msg.audio.file_id
                    saved_title = sent_msg.audio.title or title
                    saved_perf = sent_msg.audio.performer or performer

                    if cover_bytes or thumb_bytes:
                        save_cover_to_cache(file_id, cover_bytes or thumb_bytes)

                    async with aiosqlite.connect(DB_PATH) as conn:
                        if trusted_for_cache:
                            await conn.execute(
                                "INSERT OR IGNORE INTO tracks (url, file_id, title, performer) VALUES (?, ?, ?, ?)",
                                (url, file_id, saved_title, saved_perf),
                            )
                        if lufs is not None:
                            await conn.execute(
                                "INSERT OR REPLACE INTO track_audio_meta (file_id, loudness_lufs) VALUES (?, ?)",
                                (file_id, lufs),
                            )
                        await _add_track_to_user_library(
                            conn,
                            user_id,
                            file_id,
                            saved_title,
                            saved_perf,
                            playlist_id=playlist_id,
                            in_all=(playlist_id is None),
                        )
                        await conn.commit()

                    added += 1
                    notify_user_playlist_updated(user_id, action="added", file_id=file_id)

            # Мягкая пауза между новыми загрузками, чтобы YouTube не троттлил
            await asyncio.sleep(0.5)
        except Exception as e:
            logger.warning("Collection import track failed (%s - %s): %s", performer, title, e)
            failed += 1

        completed += 1
        emit_col("collection_progress", "running")

    emit_col("collection_done", "done")


@discover_routes.post("/api/discover/import_collection")
async def discover_import_collection(request: web.Request):
    from web.server import (
        MAX_PLAYLIST_NAME_LEN,
        MAX_USER_PLAYLISTS,
        _get_authenticated_user_id,
        notify_user_playlist_updated,
    )

    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({"error": "Unauthorized"}, status=401)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "Invalid JSON"}, status=400)
    if not isinstance(body, dict):
        return web.json_response({"error": "Invalid JSON body"}, status=400)

    mode = str(body.get("mode") or "all").strip().lower()
    raw_title = str(body.get("title") or "Spotify Playlist").strip()
    tracks = body.get("tracks")
    if not isinstance(tracks, list) or len(tracks) == 0:
        return web.json_response({"error": "Track list is empty"}, status=400)

    valid_tracks: list[dict] = []
    for tr in tracks[:MAX_COLLECTION_TRACKS]:
        if not isinstance(tr, dict):
            continue
        validated = _validate_and_normalize_track_url(str(tr.get("url") or ""))
        if not validated:
            continue
        src, canon_url = validated
        verified = _get_verified_track_meta(canon_url)
        if verified:
            valid_tracks.append(verified)
        else:
            t_title = str(tr.get("title") or "").strip()[:160]
            if not t_title:
                continue
            valid_tracks.append({
                "url": canon_url,
                "source": src,
                "title": t_title,
                "performer": str(tr.get("performer") or "Spotify").strip()[:160],
                "duration_sec": _safe_int(tr.get("duration_sec"), 0),
                "cover_url": _sanitize_cover_url(tr.get("cover_url")),
                "thumb_url": _sanitize_cover_url(tr.get("thumb_url")) or _sanitize_cover_url(tr.get("cover_url")),
                "isrc": str(tr.get("isrc") or "").strip()[:32] or None,
                "album": str(tr.get("album") or "").strip()[:160] or None,
            })

    if not valid_tracks:
        return web.json_response({"error": "No valid tracks to import"}, status=400)

    tracks = valid_tracks
    playlist_id: Optional[int] = None
    requested_pl_id = _safe_playlist_id(body.get("playlist_id"))

    if mode == "existing_playlist":
        if requested_pl_id is None:
            return web.json_response({"error": "Target playlist not specified"}, status=400)
        async with aiosqlite.connect(DB_PATH) as conn:
            async with conn.execute(
                "SELECT id FROM user_playlists WHERE id = ? AND user_id = ?",
                (requested_pl_id, user_id),
            ) as cur:
                if not await cur.fetchone():
                    return web.json_response({"error": "Playlist not found"}, status=404)
        playlist_id = requested_pl_id

    # Отфильтровываем треки, которые уже добавлены в целевое место, и берём порцию COLLECTION_BATCH_SIZE
    missing_tracks = []
    if mode in ("existing_playlist", "all"):
        async with aiosqlite.connect(DB_PATH) as conn:
            if mode == "existing_playlist" and playlist_id is not None:
                async with conn.execute(
                    "SELECT file_id FROM playlist_items WHERE playlist_id = ?",
                    (playlist_id,),
                ) as cur:
                    existing_fids = {r[0] for r in await cur.fetchall()}
            else:
                async with conn.execute(
                    "SELECT file_id FROM playlist WHERE user_id = ? AND in_all = 1",
                    (user_id,),
                ) as cur:
                    existing_fids = {r[0] for r in await cur.fetchall()}

            for tr in tracks:
                t_url = str(tr.get("url") or "").strip()
                t_title = str(tr.get("title") or "").strip()
                t_perf = str(tr.get("performer") or "").strip()
                if not t_url or not t_title:
                    continue
                cached_fid = await find_cached_track(conn, t_url, f"{t_perf} - {t_title}", exact_only=True)
                if cached_fid and cached_fid in existing_fids:
                    continue
                missing_tracks.append(tr)
    else:
        missing_tracks = [
            tr for tr in tracks
            if str(tr.get("url") or "").strip() and str(tr.get("title") or "").strip()
        ]

    if not missing_tracks:
        return web.json_response(
            {"error": "All available tracks from this collection are already added"},
            status=400,
        )

    batch_tracks = missing_tracks[:COLLECTION_BATCH_SIZE]
    remaining = max(0, len(missing_tracks) - len(batch_tracks))

    if mode == "new_playlist":
        pl_name = (raw_title[:MAX_PLAYLIST_NAME_LEN]).strip() or "Spotify Playlist"
        async with aiosqlite.connect(DB_PATH) as conn:
            async with conn.execute(
                "SELECT COUNT(*) FROM user_playlists WHERE user_id = ?",
                (user_id,),
            ) as cur:
                count = (await cur.fetchone())[0]
            if count >= MAX_USER_PLAYLISTS:
                return web.json_response(
                    {"error": f"Playlist limit reached ({MAX_USER_PLAYLISTS})"},
                    status=400,
                )
            async with conn.execute(
                "SELECT COALESCE(MAX(position), -1) + 1 FROM user_playlists WHERE user_id = ?",
                (user_id,),
            ) as cur:
                next_pos = (await cur.fetchone())[0]
            cur = await conn.execute(
                """
                INSERT INTO user_playlists (user_id, name, emoji, position, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (user_id, pl_name, "🎧", next_pos, datetime.now().isoformat()),
            )
            playlist_id = cur.lastrowid
            await conn.commit()
        notify_user_playlist_updated(user_id, action="playlist_created", file_id="")

    await log_request(
        user_id=user_id,
        request=f"collection:{raw_title} ({len(batch_tracks)}/{len(missing_tracks)} tracks, mode={mode})",
        action="webapp_collection_import",
    )

    job_id = secrets.token_hex(6)
    _set_job_state(
        job_id,
        user_id=user_id,
        url=f"collection:{job_id}",
        status="running",
        stage="running",
        completed=0,
        total=len(batch_tracks),
        added=0,
        failed=0,
        pct=0,
        playlist_id=playlist_id,
        remaining=remaining,
    )

    asyncio.create_task(
        _run_collection_import_job(
            job_id=job_id,
            user_id=user_id,
            tracks=batch_tracks,
            playlist_id=playlist_id,
        )
    )

    return web.json_response(
        {
            "status": "queued",
            "job_id": job_id,
            "total": len(batch_tracks),
            "remaining": remaining,
            "playlist_id": playlist_id,
        },
        status=202,
    )


@discover_routes.get("/api/discover/status")
async def discover_status(request: web.Request):
    from web.server import _get_authenticated_user_id

    user_id = _get_authenticated_user_id(request)
    if user_id is None:
        return web.json_response({"error": "Unauthorized"}, status=401)

    job_id = (request.query.get("job_id") or "").strip()
    job = _discover_jobs.get(job_id)
    if not job or job.get("user_id") != user_id:
        return web.json_response({"error": "Not found"}, status=404)

    return web.json_response({
        "job_id": job_id,
        "url": job.get("url"),
        "status": job.get("status"),
        "stage": job.get("stage"),
        "text": job.get("text"),
        "file_id": job.get("file_id"),
        "error": job.get("error"),
        "pct": job.get("pct"),
        "completed": job.get("completed"),
        "total": job.get("total"),
        "playlist_id": job.get("playlist_id"),
    })
