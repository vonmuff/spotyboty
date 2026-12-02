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

from bot.config import DB_PATH, DOWNLOAD_TIMEOUT, STORAGE_CHAT_ID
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
    measure_loudness_lufs_sync,
    save_cover_to_cache,
)
from services.spotify import (
    inspect_spotify_metadata_sync,
    normalize_query,
    parse_external_media_url,
    parse_spotify_url,
    search_spotify_sync,
)

logger = logging.getLogger(__name__)

discover_routes = web.RouteTableDef()

MAX_DISCOVER_JOBS = 200
_discover_jobs: dict[str, dict] = {}
_active_user_urls: dict[tuple[int, str], str] = {}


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
) -> None:
    await conn.execute(
        "INSERT OR IGNORE INTO playlist (user_id, file_id, title, performer) VALUES (?, ?, ?, ?)",
        (user_id, file_id, title, performer),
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
        emit_progress("queued", "⏳ В очереди...")
        async with DOWNLOAD_SEMAPHORE:
            with tempfile.TemporaryDirectory() as temp_dir:
                def _stage_cb(stage_text: str):
                    st = "downloading" if "Скачиваю" in stage_text else "searching"
                    loop.call_soon_threadsafe(emit_progress, st, stage_text)

                emit_progress("searching", "🔎 Ищу трек...")
                cookies_path = get_cookies_path()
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
                    raise RuntimeError("Не удалось скачать аудио")

                emit_progress("uploading", "📤 Сохраняю в медиатеку...")
                lufs_task = asyncio.create_task(asyncio.to_thread(measure_loudness_lufs_sync, audio_path))

                thumb_data = thumb_bytes or cover_bytes
                thumbnail = (
                    BufferedInputFile(thumb_data, filename="cover.jpg")
                    if thumb_data and thumb_data[:2] == b"\xff\xd8" and len(thumb_data) <= 200 * 1024
                    else None
                )

                upload_chat_id = STORAGE_CHAT_ID or user_id
                should_delete_msg = STORAGE_CHAT_ID is None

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
                    await conn.execute(
                        "INSERT OR REPLACE INTO tracks (url, file_id, title, performer) VALUES (?, ?, ?, ?)",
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
                    text="Готово",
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
        err_msg = "Превышено время ожидания загрузки"
        _set_job_state(job_id, status="error", stage="error", error=err_msg)
        notify_user_event(user_id, "download_error", {"job_id": job_id, "url": url, "error": err_msg})
    except Exception as e:
        logger.warning("WebApp discover download failed (%s - %s): %s", performer, title, e)
        err_msg = "Не удалось скачать трек"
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
        title = (item.get("title") or "Без названия").strip()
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
        sp_results = []
        try:
            # Spotify Dev Mode ограничивает limit максимум до 10
            sp_results = await asyncio.to_thread(search_spotify_sync, clean_q, 10, 0)
        except Exception as e:
            logger.warning("Discover Spotify search failed for %r: %s", clean_q, e)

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

        if not raw_items:
            try:
                raw_items = await asyncio.to_thread(_search_ytmusic_songs_sync, clean_q, 10)
            except Exception as e:
                logger.warning("Discover YTMusic fallback search failed for %r: %s", clean_q, e)

    # Проверяем, какие треки уже в общем кэше и какие уже в плейлисте пользователя
    results = []
    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute("SELECT file_id FROM playlist WHERE user_id = ?", (user_id,)) as cur:
            user_file_ids = {row[0] for row in await cur.fetchall()}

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
                "active_job_id": active_job_id,
            })

    return web.json_response({"results": results})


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

    url = str(body.get("url") or "").strip()
    title = str(body.get("title") or "").strip()[:160]
    performer = str(body.get("performer") or "").strip()[:160]
    source = str(body.get("source") or "spotify").strip().lower()
    duration_sec = int(body.get("duration_sec") or 0)
    cover_url = str(body.get("cover_url") or "").strip() or None
    thumb_url = str(body.get("thumb_url") or "").strip() or None
    isrc = str(body.get("isrc") or "").strip() or None
    album = str(body.get("album") or "").strip() or None
    raw_pl_id = body.get("playlist_id")
    playlist_id = int(raw_pl_id) if isinstance(raw_pl_id, int) or (isinstance(raw_pl_id, str) and raw_pl_id.isdigit()) else None

    if not url or not title:
        return web.json_response({"error": "Missing track url or title"}, status=400)

    if find_blacklisted_artist(performer):
        return web.json_response({"error": "Исполнитель находится в чёрном списке"}, status=403)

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
    _set_job_state(job_id, user_id=user_id, url=url, status="queued", stage="queued", text="⏳ В очереди...")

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
        )
    )
    return web.json_response({"status": "queued", "job_id": job_id}, status=202)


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
    })
