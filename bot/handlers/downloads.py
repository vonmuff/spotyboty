import asyncio
import logging
import os
import tempfile
import time
import zipfile
from datetime import datetime
from typing import Optional

import aiosqlite
from aiogram import types
from aiogram.enums import ChatAction
from aiogram.types import BufferedInputFile, FSInputFile, InlineKeyboardButton, InlineKeyboardMarkup

from bot.config import (
    COLLECTION_BATCH_SIZE,
    COLLECTION_DOWNLOAD_TIMEOUT,
    DB_PATH,
    DOWNLOAD_TIMEOUT,
    MAX_COLLECTION_TRACKS,
)
from bot.database import log_request
from bot.keyboards import get_playlist_keyboard
from services.cache import (
    DOWNLOAD_SEMAPHORE,
    alias_cached_cover,
    find_blacklisted_artist,
    find_cached_track,
    get_cookies_path,
    parse_filename_meta,
)
from services.downloader import (
    download_cover_bytes,
    download_direct_url_sync,
    download_track_fast_sync,
    download_ytsearch_fallback_sync,
    inspect_direct_url_sync,
    measure_loudness_lufs_sync,
    save_cover_to_cache,
)
from services.spotify import (
    inspect_spotify_collection_tracks_sync,
    inspect_spotify_metadata_sync,
    parse_spotify_url,
)

logger = logging.getLogger(__name__)

MAX_DIRECT_AUDIO_DURATION = 20 * 60  # 20 минут (защита от стримов и лимита 50 МБ Telegram)
COLLECTION_FAILED_TTL = 7200  # 2 часа не перекачивать ненайденные треки в рамках докачки
_collection_failed_cache: dict[tuple[int, str], tuple[set[str], float]] = {}


def _build_zip_parts_sync(
    safe_files: list[str],
    temp_dir: str,
    max_zip_size: int = 45 * 1024 * 1024,
) -> list[str]:
    """
    Упаковывает аудиофайлы в один или несколько ZIP-архивов (ZIP_STORED — без траты CPU на
    бессмысленное сжатие уже сжатых m4a/mp3) с дедупликацией имён и гарантированным закрытием FD.
    """
    if not safe_files:
        return []

    zip_parts: list[str] = []
    zip_index = 1
    current_zip_size = 0
    seen_names: set[str] = set()
    current_zip_name = os.path.join(temp_dir, f"Playlist_part{zip_index}.zip")
    zipf = zipfile.ZipFile(current_zip_name, "w", zipfile.ZIP_STORED)

    try:
        for f_path in safe_files:
            file_size = os.path.getsize(f_path)

            if current_zip_size + file_size > max_zip_size and current_zip_size > 0:
                zipf.close()
                zip_parts.append(current_zip_name)

                zip_index += 1
                current_zip_name = os.path.join(temp_dir, f"Playlist_part{zip_index}.zip")
                zipf = zipfile.ZipFile(current_zip_name, "w", zipfile.ZIP_STORED)
                current_zip_size = 0
                seen_names.clear()

            base = os.path.basename(f_path)
            arcname = base
            if arcname.lower() in seen_names:
                stem, ext = os.path.splitext(base)
                suffix = 2
                while f"{stem} ({suffix}){ext}".lower() in seen_names:
                    suffix += 1
                arcname = f"{stem} ({suffix}){ext}"
            seen_names.add(arcname.lower())

            zipf.write(f_path, arcname)
            current_zip_size += file_size
    finally:
        zipf.close()

    if current_zip_size > 0:
        zip_parts.append(current_zip_name)
    elif os.path.exists(current_zip_name):
        try:
            os.remove(current_zip_name)
        except OSError:
            pass

    return zip_parts


def _get_failed_collection_ids(user_id: int, collection_key: str) -> set[str]:
    entry = _collection_failed_cache.get((user_id, collection_key))
    if not entry:
        return set()
    ids, exp = entry
    if exp <= time.monotonic():
        _collection_failed_cache.pop((user_id, collection_key), None)
        return set()
    return set(ids)


def _add_failed_collection_ids(user_id: int, collection_key: str, new_ids: set[str]) -> None:
    if not new_ids:
        return
    existing = _get_failed_collection_ids(user_id, collection_key)
    existing.update(new_ids)
    _collection_failed_cache[(user_id, collection_key)] = (existing, time.monotonic() + COLLECTION_FAILED_TTL)


async def reset_collection_download_progress(user_id: int, col_kind: str, col_id: str) -> None:
    """Сбрасывает историю скачанных треков коллекции для пользователя."""
    collection_key = f"spotify:{col_kind}:{col_id}"
    _collection_failed_cache.pop((user_id, collection_key), None)
    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute(
            "DELETE FROM collection_downloads WHERE user_id = ? AND collection_key = ?",
            (user_id, collection_key),
        )
        await conn.commit()


async def process_and_send_download(
    target_message: types.Message,
    user_id: int,
    clean_query: str,
    cache_key: str,
    status_text: str,
    existing_status_msg: Optional[types.Message] = None,
    extra_lookup_text: Optional[str] = None,
):
    """
    1) Мгновенно получает метаданные из Spotify API и проверяет автора по блэклисту ДО запуска загрузки.
    2) Если автор разрешен — проверяет локальный кэш.
    3) Если в кэше нет — ставит скачивание в очередь семафора, отправляет трек и сохраняет в БД.
    """
    meta = await asyncio.to_thread(inspect_spotify_metadata_sync, clean_query)
    if meta:
        bad_artist = find_blacklisted_artist(meta["performer"])
        if bad_artist:
            await log_request(
                user_id=user_id,
                request=clean_query,
                cache_key=cache_key,
                action="blocked_by_metadata_precheck",
                details={
                    "blocked_artist": bad_artist,
                    "performer": meta["performer"],
                    "title": meta["title"],
                },
            )

            block_text = f"🚫 Скачивание запрещено: исполнитель «{meta['performer']}» находится в черном списке."
            if existing_status_msg:
                await existing_status_msg.edit_text(block_text)
            else:
                await target_message.answer(block_text)
            return

        if not extra_lookup_text and meta.get("type") == "track":
            extra_lookup_text = f"{meta['performer']} - {meta['title']}"

    lookup_text = extra_lookup_text or clean_query
    is_url_key = cache_key.startswith(("http://", "https://"))

    async with aiosqlite.connect(DB_PATH) as conn:
        cached_file_id = await find_cached_track(conn, cache_key, lookup_text, exact_only=is_url_key)

    if cached_file_id:
        markup = await get_playlist_keyboard(user_id, cached_file_id)
        sent_cached = await target_message.answer_audio(
            audio=cached_file_id,
            caption="⚡️ Моментально из кэша",
            reply_markup=markup,
        )
        if sent_cached.audio and sent_cached.audio.file_id != cached_file_id:
            alias_cached_cover(cached_file_id, sent_cached.audio.file_id)
        if existing_status_msg:
            try:
                await existing_status_msg.delete()
            except Exception:
                pass
        return

    if existing_status_msg:
        status_msg = existing_status_msg
        if DOWNLOAD_SEMAPHORE.locked():
            try:
                await status_msg.edit_text("⏳ Сервер занят другими загрузками, ваш запрос в очереди...")
            except Exception:
                pass
        else:
            try:
                await status_msg.edit_text(status_text)
            except Exception:
                pass
    else:
        if DOWNLOAD_SEMAPHORE.locked():
            status_msg = await target_message.answer("⏳ Сервер занят другими загрузками, ваш запрос в очереди...")
        else:
            status_msg = await target_message.answer(status_text)

    async with DOWNLOAD_SEMAPHORE:
        async with aiosqlite.connect(DB_PATH) as conn:
            cached_file_id = await find_cached_track(conn, cache_key, lookup_text, exact_only=is_url_key)

        if cached_file_id:
            markup = await get_playlist_keyboard(user_id, cached_file_id)
            sent_cached = await target_message.answer_audio(
                audio=cached_file_id,
                caption="⚡️ Моментально из кэша",
                reply_markup=markup,
            )
            if sent_cached.audio and sent_cached.audio.file_id != cached_file_id:
                alias_cached_cover(cached_file_id, sent_cached.audio.file_id)
            try:
                await status_msg.delete()
            except Exception:
                pass
            return

        try:
            await status_msg.edit_text(status_text)
        except Exception:
            pass

        with tempfile.TemporaryDirectory() as temp_dir:
            try:
                start_time = time.time()

                # Быстрый путь в памяти (ytmusicapi + yt-dlp в m4a без перекодировки ffmpeg) для одиночного трека
                if meta and meta.get("type") == "track":
                    loop = asyncio.get_running_loop()
                    track_header = f"🎧 {meta['performer']} — {meta['title']}"
                    stage_state = {"last_text": "", "closed": False, "task": None}

                    async def _apply_stage_edit(text: str):
                        if stage_state["closed"]:
                            return
                        try:
                            await status_msg.edit_text(text)
                        except Exception:
                            pass

                    def _on_stage(stage: str):
                        if stage_state["closed"]:
                            return
                        text = f"{track_header}\n{stage}"
                        if text == stage_state["last_text"]:
                            return
                        stage_state["last_text"] = text

                        def _schedule():
                            if stage_state["closed"]:
                                return
                            stage_state["task"] = asyncio.create_task(_apply_stage_edit(text))

                        loop.call_soon_threadsafe(_schedule)

                    try:
                        fast_file, cover_bytes, thumb_bytes = await asyncio.wait_for(
                            asyncio.gather(
                                asyncio.to_thread(
                                    download_track_fast_sync,
                                    meta["title"],
                                    meta["performer"],
                                    temp_dir,
                                    meta.get("duration_sec") or None,
                                    get_cookies_path(),
                                    _on_stage,
                                    meta.get("isrc"),
                                    meta.get("album"),
                                ),
                                download_cover_bytes(meta.get("cover_url")),
                                download_cover_bytes(meta.get("thumb_url")),
                            ),
                            timeout=DOWNLOAD_TIMEOUT,
                        )
                    except asyncio.TimeoutError:
                        fast_file, cover_bytes, thumb_bytes = None, None, None
                        logger.warning("Fast download timed out for %r, falling back to ytsearch", clean_query)
                    except Exception as e:
                        fast_file, cover_bytes, thumb_bytes = None, None, None
                        logger.warning("Fast download error for %r: %s", clean_query, e)
                    finally:
                        stage_state["closed"] = True
                        pending = stage_state["task"]
                        if pending is not None and not pending.done():
                            pending.cancel()

                    if fast_file and os.path.isfile(fast_file):
                        try:
                            await status_msg.edit_text(f"{track_header}\n📤 Отправляю в Telegram...")
                            await target_message.bot.send_chat_action(
                                chat_id=target_message.chat.id,
                                action=ChatAction.UPLOAD_DOCUMENT,
                            )
                        except Exception:
                            pass

                        download_time = round(time.time() - start_time, 2)
                        thumb_data = thumb_bytes or cover_bytes
                        thumbnail = (
                            BufferedInputFile(thumb_data, filename="cover.jpg")
                            if thumb_data else None
                        )
                        t_upload_start = time.time()
                        lufs_task = asyncio.create_task(asyncio.to_thread(measure_loudness_lufs_sync, fast_file))
                        try:
                            sent_msg = await target_message.answer_audio(
                                audio=FSInputFile(fast_file),
                                title=meta["title"],
                                performer=meta["performer"],
                                duration=meta.get("duration_sec") or None,
                                thumbnail=thumbnail,
                                caption=f"⏱ Загружено за {download_time} сек.",
                            )
                            lufs = await lufs_task
                        except Exception:
                            lufs_task.cancel()
                            await asyncio.gather(lufs_task, return_exceptions=True)
                            raise
                        logger.info(
                            "Fast upload timing [%s - %s]: upload=%.2fs total=%.2fs lufs=%s",
                            meta["performer"],
                            meta["title"],
                            time.time() - t_upload_start,
                            time.time() - start_time,
                            lufs,
                        )
                        file_id = sent_msg.audio.file_id
                        title = sent_msg.audio.title or meta["title"]
                        performer = sent_msg.audio.performer or meta["performer"]

                        if cover_bytes or thumb_bytes:
                            save_cover_to_cache(file_id, cover_bytes or thumb_bytes)

                        async with aiosqlite.connect(DB_PATH) as conn:
                            await conn.execute(
                                "INSERT OR REPLACE INTO tracks (url, file_id, title, performer) VALUES (?, ?, ?, ?)",
                                (cache_key, file_id, title, performer),
                            )
                            if lufs is not None:
                                await conn.execute(
                                    "INSERT OR REPLACE INTO track_audio_meta (file_id, loudness_lufs) VALUES (?, ?)",
                                    (file_id, lufs),
                                )
                            await conn.commit()

                        markup = await get_playlist_keyboard(user_id, file_id)
                        await target_message.bot.edit_message_reply_markup(
                            chat_id=target_message.chat.id,
                            message_id=sent_msg.message_id,
                            reply_markup=markup,
                        )
                        await status_msg.delete()
                        return

                    try:
                        await status_msg.edit_text(f"{track_header}\n🔄 Пробую резервный загрузчик...")
                    except Exception:
                        pass

                parsed_sp = parse_spotify_url(clean_query)
                is_collection = (meta and meta.get("type") in ("album", "playlist")) or (
                    parsed_sp is not None and parsed_sp[0] in ("album", "playlist")
                )

                downloaded_files: list[str] = []
                downloaded_track_ids: dict[str, str] = {}
                fallback_cover_bytes: Optional[bytes] = None
                col_ctx: Optional[dict] = None

                if is_collection and parsed_sp:
                    col_kind, col_id = parsed_sp
                    collection_key = f"spotify:{col_kind}:{col_id}"
                    col_data = await asyncio.to_thread(
                        inspect_spotify_collection_tracks_sync,
                        col_kind,
                        col_id,
                        MAX_COLLECTION_TRACKS,
                    )
                    col_tracks = (col_data or {}).get("tracks") or []
                    if not col_tracks:
                        err_msg = (col_data or {}).get("error") or "❌ Не удалось получить треки плейлиста или альбома."
                        await status_msg.edit_text(err_msg)
                        return

                    col_title = (col_data.get("title") or ("Альбом Spotify" if col_kind == "album" else "Плейлист Spotify")).strip()
                    col_source = col_data.get("source") or "api"
                    col_total_raw = int(col_data.get("total_tracks") or len(col_tracks))
                    all_track_ids = {tr["id"] for tr in col_tracks if tr.get("id")}

                    async with aiosqlite.connect(DB_PATH) as conn:
                        async with conn.execute(
                            "SELECT track_id FROM collection_downloads WHERE user_id = ? AND collection_key = ?",
                            (user_id, collection_key),
                        ) as cur:
                            already_ids = {row[0] for row in await cur.fetchall()}

                    failed_ids = _get_failed_collection_ids(user_id, collection_key)
                    pending_tracks = [
                        tr for tr in col_tracks
                        if tr.get("id") and tr["id"] not in already_ids and tr["id"] not in failed_ids
                    ]

                    if not pending_tracks:
                        done_cnt = len(already_ids & all_track_ids)
                        reset_markup = InlineKeyboardMarkup(
                            inline_keyboard=[
                                [
                                    InlineKeyboardButton(
                                        text="🔄 Скачать заново",
                                        callback_data=f"col_reset:{col_kind}:{col_id}",
                                    )
                                ]
                            ]
                        )
                        extra_note = (
                            "\nℹ️ Spotify Embed отдаёт максимум 100 треков."
                            if col_source == "embed" and col_total_raw >= 100
                            else ""
                        )
                        await status_msg.edit_text(
                            f"✅ Все доступные треки из «{col_title}» уже скачаны ({done_cnt} из {len(col_tracks)}).{extra_note}",
                            reply_markup=reset_markup,
                        )
                        return

                    batch_tracks = pending_tracks[:COLLECTION_BATCH_SIZE]
                    already_done = len(already_ids & all_track_ids)
                    batch_total = len(batch_tracks)
                    total_col = len(col_tracks)
                    batch_header = (
                        f"🎵 {col_title}\n"
                        f"📥 Часть: {batch_total} треков ({already_done + 1}–{already_done + batch_total} из {total_col})"
                    )
                    try:
                        await status_msg.edit_text(f"{batch_header}\n⏳ Скачиваю 0 из {batch_total}...")
                    except Exception:
                        pass

                    deadline = time.monotonic() + COLLECTION_DOWNLOAD_TIMEOUT
                    cookies_path = get_cookies_path()
                    last_ui_update = 0.0
                    batch_failed_ids: set[str] = set()

                    for idx, tr in enumerate(batch_tracks, 1):
                        if time.monotonic() >= deadline:
                            break
                        tid = tr.get("id") or ""
                        t_title = tr.get("title") or "Track"
                        t_perf = tr.get("performer") or "Spotify"
                        if find_blacklisted_artist(t_perf):
                            if tid:
                                batch_failed_ids.add(tid)
                            continue

                        per_track_timeout = min(DOWNLOAD_TIMEOUT, max(10, int(deadline - time.monotonic())))
                        track_temp_dir = os.path.join(temp_dir, f"t_{idx}")
                        os.makedirs(track_temp_dir, exist_ok=True)
                        f_path = None
                        try:
                            f_path = await asyncio.wait_for(
                                asyncio.to_thread(
                                    download_track_fast_sync,
                                    t_title,
                                    t_perf,
                                    track_temp_dir,
                                    tr.get("duration_sec") or None,
                                    cookies_path,
                                    None,
                                    tr.get("isrc"),
                                    tr.get("album"),
                                ),
                                timeout=per_track_timeout,
                            )
                        except (asyncio.TimeoutError, Exception):
                            f_path = None

                        if not f_path or not os.path.isfile(f_path):
                            rem = max(10, int(deadline - time.monotonic()))
                            if time.monotonic() < deadline:
                                try:
                                    f_path = await asyncio.wait_for(
                                        asyncio.to_thread(
                                            download_ytsearch_fallback_sync,
                                            f"{t_perf} - {t_title}",
                                            track_temp_dir,
                                            t_title,
                                            t_perf,
                                            cookies_path,
                                        ),
                                        timeout=min(DOWNLOAD_TIMEOUT, rem),
                                    )
                                except (asyncio.TimeoutError, Exception):
                                    f_path = None

                        if f_path and os.path.isfile(f_path):
                            downloaded_files.append(f_path)
                            if tid:
                                downloaded_track_ids[f_path] = tid
                        elif tid and time.monotonic() < deadline:
                            batch_failed_ids.add(tid)

                        now_m = time.monotonic()
                        if now_m - last_ui_update >= 3.0 or idx == batch_total:
                            last_ui_update = now_m
                            try:
                                await status_msg.edit_text(
                                    f"{batch_header}\n📥 Скачано {len(downloaded_files)} из {batch_total}..."
                                )
                            except Exception:
                                pass

                    _add_failed_collection_ids(user_id, collection_key, batch_failed_ids)
                    col_ctx = {
                        "kind": col_kind,
                        "id": col_id,
                        "key": collection_key,
                        "title": col_title,
                        "source": col_source,
                        "total_raw": col_total_raw,
                        "total_available": total_col,
                        "all_track_ids": all_track_ids,
                        "already_ids": already_ids,
                        "failed_ids": failed_ids | batch_failed_ids,
                    }
                else:
                    if meta and meta.get("title") and meta.get("performer"):
                        search_q = f"{meta['performer']} - {meta['title']}"
                        fb_title = meta["title"]
                        fb_perf = meta["performer"]
                    elif parsed_sp:
                        await status_msg.edit_text("❌ Не удалось получить название трека по ссылке Spotify.")
                        return
                    else:
                        search_q = clean_query
                        fb_title = None
                        fb_perf = None

                    try:
                        f_path, fallback_cover_bytes = await asyncio.wait_for(
                            asyncio.gather(
                                asyncio.to_thread(
                                    download_ytsearch_fallback_sync,
                                    search_q,
                                    temp_dir,
                                    fb_title,
                                    fb_perf,
                                    get_cookies_path(),
                                ),
                                download_cover_bytes(meta.get("cover_url") if meta else None),
                            ),
                            timeout=DOWNLOAD_TIMEOUT,
                        )
                    except asyncio.TimeoutError:
                        await status_msg.edit_text(
                            "⏱ Превышено время ожидания скачивания. Попробуй еще раз позже или выбери отдельный трек."
                        )
                        return

                    if f_path and os.path.isfile(f_path):
                        downloaded_files.append(f_path)

                download_time = round(time.time() - start_time, 2)

                if downloaded_files:
                    safe_files = []

                    for file_path in downloaded_files:
                        f_title, f_perf = parse_filename_meta(file_path)
                        bad_artist = find_blacklisted_artist(f_perf)
                        if bad_artist:
                            await log_request(
                                user_id=user_id,
                                request=clean_query,
                                cache_key=cache_key,
                                action="blocked_by_file",
                                details={
                                    "blocked_artist": bad_artist,
                                    "filename": os.path.basename(file_path),
                                },
                            )
                        else:
                            safe_files.append(file_path)

                    if not safe_files:
                        await status_msg.edit_text("🚫 Исполнитель этого трека находится в черном списке.")
                        return

                    if len(safe_files) == 1 and not col_ctx:
                        file_path = safe_files[0]
                        f_title, f_perf = parse_filename_meta(file_path)
                        title = (meta["title"] if meta else None) or f_title
                        performer = (meta["performer"] if meta else None) or f_perf
                        thumbnail = (
                            BufferedInputFile(fallback_cover_bytes, filename="cover.jpg")
                            if fallback_cover_bytes
                            and fallback_cover_bytes[:2] == b"\xff\xd8"
                            and len(fallback_cover_bytes) <= 200 * 1024
                            else None
                        )

                        lufs_task = asyncio.create_task(asyncio.to_thread(measure_loudness_lufs_sync, file_path))
                        try:
                            sent_msg = await target_message.answer_audio(
                                audio=FSInputFile(file_path),
                                title=title,
                                performer=performer,
                                duration=(meta.get("duration_sec") or None) if meta else None,
                                thumbnail=thumbnail,
                                caption=f"⏱ Загружено с нуля за {download_time} сек.",
                            )
                            lufs = await lufs_task
                        except Exception:
                            lufs_task.cancel()
                            await asyncio.gather(lufs_task, return_exceptions=True)
                            raise
                        file_id = sent_msg.audio.file_id
                        saved_title = sent_msg.audio.title or title
                        saved_perf = sent_msg.audio.performer or performer

                        if fallback_cover_bytes:
                            save_cover_to_cache(file_id, fallback_cover_bytes)

                        async with aiosqlite.connect(DB_PATH) as conn:
                            await conn.execute(
                                "INSERT OR REPLACE INTO tracks (url, file_id, title, performer) VALUES (?, ?, ?, ?)",
                                (cache_key, file_id, saved_title, saved_perf),
                            )
                            if lufs is not None:
                                await conn.execute(
                                    "INSERT OR REPLACE INTO track_audio_meta (file_id, loudness_lufs) VALUES (?, ?)",
                                    (file_id, lufs),
                                )
                            await conn.commit()

                        markup = await get_playlist_keyboard(user_id, file_id)
                        await target_message.bot.edit_message_reply_markup(
                            chat_id=target_message.chat.id,
                            message_id=sent_msg.message_id,
                            reply_markup=markup,
                        )
                    else:
                        await status_msg.edit_text(f"🚀 Упаковываем плейлист ({len(safe_files)} треков) в ZIP-архивы...")

                        zip_parts = await asyncio.to_thread(_build_zip_parts_sync, safe_files, temp_dir)

                        for idx, part_name in enumerate(zip_parts, 1):
                            cap = (
                                f"📦 {col_ctx['title']} (архив {idx}/{len(zip_parts)})"
                                if col_ctx
                                else f"📦 Плейлист (Часть {idx} из {len(zip_parts)})"
                            )
                            await target_message.answer_document(
                                document=FSInputFile(part_name),
                                caption=cap,
                            )
                            await asyncio.sleep(1)

                        if col_ctx:
                            succeeded_ids = {
                                downloaded_track_ids[fp]
                                for fp in safe_files
                                if fp in downloaded_track_ids
                            }
                            if succeeded_ids:
                                now_iso = datetime.now().isoformat()
                                async with aiosqlite.connect(DB_PATH) as conn:
                                    await conn.executemany(
                                        """
                                        INSERT OR IGNORE INTO collection_downloads
                                            (user_id, collection_key, track_id, downloaded_at)
                                        VALUES (?, ?, ?, ?)
                                        """,
                                        [
                                            (user_id, col_ctx["key"], tid, now_iso)
                                            for tid in succeeded_ids
                                        ],
                                    )
                                    await conn.commit()

                            done_ids = col_ctx["already_ids"] | succeeded_ids
                            done_now = len(done_ids & col_ctx["all_track_ids"])
                            remaining_after = len(
                                col_ctx["all_track_ids"] - done_ids - col_ctx["failed_ids"]
                            )
                            embed_note = (
                                "\nℹ️ Spotify Embed отдаёт максимум 100 треков."
                                if col_ctx["source"] == "embed" and col_ctx["total_raw"] >= 100
                                else ""
                            )

                            if remaining_after > 0:
                                next_batch = min(COLLECTION_BATCH_SIZE, remaining_after)
                                more_markup = InlineKeyboardMarkup(
                                    inline_keyboard=[
                                        [
                                            InlineKeyboardButton(
                                                text=f"⬇️ Докачать следующие {next_batch}",
                                                callback_data=f"col_more:{col_ctx['kind']}:{col_ctx['id']}",
                                            )
                                        ]
                                    ]
                                )
                                await target_message.answer(
                                    f"✅ Готово: скачано {len(safe_files)} треков "
                                    f"({done_now} из {col_ctx['total_available']}, осталось {remaining_after})."
                                    f"{embed_note}",
                                    reply_markup=more_markup,
                                )
                            else:
                                await target_message.answer(
                                    f"✅ «{col_ctx['title']}» скачан полностью "
                                    f"({done_now} из {col_ctx['total_available']})."
                                    f"{embed_note}"
                                )

                    await status_msg.delete()
                else:
                    if col_ctx:
                        remaining_after = len(
                            col_ctx["all_track_ids"] - col_ctx["already_ids"] - col_ctx["failed_ids"]
                        )
                        if remaining_after > 0:
                            next_batch = min(COLLECTION_BATCH_SIZE, remaining_after)
                            more_markup = InlineKeyboardMarkup(
                                inline_keyboard=[
                                    [
                                        InlineKeyboardButton(
                                            text=f"⬇️ Попробовать следующие {next_batch}",
                                            callback_data=f"col_more:{col_ctx['kind']}:{col_ctx['id']}",
                                        )
                                    ]
                                ]
                            )
                            await status_msg.edit_text(
                                f"⚠️ Не удалось скачать треки из этой части. Осталось ещё {remaining_after}.",
                                reply_markup=more_markup,
                            )
                        else:
                            await status_msg.edit_text("❌ Не удалось скачать оставшиеся треки коллекции.")
                    else:
                        logger.warning("Fallback downloader returned no files for query=%r", clean_query)
                        await status_msg.edit_text("❌ Ничего не найдено.")
            except Exception as e:
                logger.exception("Download processing error for query=%r", clean_query)
                await status_msg.edit_text(f"❌ Ошибка: {e}")


async def process_direct_url_download(
    target_message: types.Message,
    user_id: int,
    source_name: str,
    clean_url: str,
    existing_status_msg: Optional[types.Message] = None,
):
    """Скачивает аудио напрямую по ссылке YouTube / YouTube Music / SoundCloud с кэшем и блэклистом."""
    async with aiosqlite.connect(DB_PATH) as conn:
        cached_file_id = await find_cached_track(conn, clean_url, clean_url, exact_only=True)

    if cached_file_id:
        markup = await get_playlist_keyboard(user_id, cached_file_id)
        sent_cached = await target_message.answer_audio(
            audio=cached_file_id,
            caption="⚡️ Моментально из кэша",
            reply_markup=markup,
        )
        if sent_cached.audio and sent_cached.audio.file_id != cached_file_id:
            alias_cached_cover(cached_file_id, sent_cached.audio.file_id)
        if existing_status_msg:
            try:
                await existing_status_msg.delete()
            except Exception:
                pass
        return

    label = "YouTube" if source_name == "youtube" else "SoundCloud"
    if existing_status_msg:
        status_msg = existing_status_msg
        try:
            await status_msg.edit_text(f"🔎 Получаю информацию с {label}...")
        except Exception:
            pass
    else:
        status_msg = await target_message.answer(f"🔎 Получаю информацию с {label}...")

    meta = await asyncio.to_thread(inspect_direct_url_sync, clean_url, get_cookies_path())
    if not meta:
        await status_msg.edit_text(f"❌ Не удалось получить трек с {label}. Проверь ссылку или попробуй позже.")
        return

    if meta.get("is_live"):
        await status_msg.edit_text("🚫 Прямые эфиры и стримы нельзя скачать.")
        return

    duration_sec = meta.get("duration_sec") or 0
    if duration_sec > MAX_DIRECT_AUDIO_DURATION:
        mins = duration_sec // 60
        await status_msg.edit_text(
            f"🚫 Трек слишком длинный ({mins} мин). Максимальная длительность: {MAX_DIRECT_AUDIO_DURATION // 60} мин."
        )
        return

    title = meta["title"]
    performer = meta["performer"]

    bad_artist = find_blacklisted_artist(performer) or find_blacklisted_artist(title)
    if bad_artist:
        await log_request(
            user_id=user_id,
            request=clean_url,
            cache_key=clean_url,
            action="blocked_by_direct_url",
            details={
                "source": source_name,
                "blocked_artist": bad_artist,
                "performer": performer,
                "title": title,
            },
        )
        await status_msg.edit_text(f"🚫 Скачивание запрещено: исполнитель «{performer}» находится в черном списке.")
        return

    track_header = f"🎧 {performer} — {title}"
    if DOWNLOAD_SEMAPHORE.locked():
        try:
            await status_msg.edit_text(f"{track_header}\n⏳ Сервер занят другими загрузками, ваш запрос в очереди...")
        except Exception:
            pass
    else:
        try:
            await status_msg.edit_text(f"{track_header}\n⬇️ Скачиваю аудио...")
        except Exception:
            pass

    async with DOWNLOAD_SEMAPHORE:
        try:
            await status_msg.edit_text(f"{track_header}\n⬇️ Скачиваю аудио...")
        except Exception:
            pass

        with tempfile.TemporaryDirectory() as temp_dir:
            try:
                start_time = time.time()
                file_path, cover_bytes = await asyncio.wait_for(
                    asyncio.gather(
                        asyncio.to_thread(
                            download_direct_url_sync,
                            clean_url,
                            temp_dir,
                            title,
                            performer,
                            get_cookies_path(),
                        ),
                        download_cover_bytes(meta.get("cover_url")),
                    ),
                    timeout=DOWNLOAD_TIMEOUT,
                )
            except asyncio.TimeoutError:
                await status_msg.edit_text("⏱ Превышено время ожидания скачивания. Попробуй ещё раз позже.")
                return
            except Exception as e:
                logger.exception("Direct URL download error (%s): %s", clean_url, e)
                await status_msg.edit_text(f"❌ Ошибка загрузки: {e}")
                return

            if not file_path or not os.path.isfile(file_path):
                await status_msg.edit_text(f"❌ Не удалось скачать аудио с {label} (возможно, файл превышает 48 МБ или ограничен).")
                return

            try:
                await status_msg.edit_text(f"{track_header}\n📤 Отправляю в Telegram...")
                await target_message.bot.send_chat_action(
                    chat_id=target_message.chat.id,
                    action=ChatAction.UPLOAD_DOCUMENT,
                )
            except Exception:
                pass

            download_time = round(time.time() - start_time, 2)
            thumbnail = (
                BufferedInputFile(cover_bytes, filename="cover.jpg")
                if cover_bytes and cover_bytes[:2] == b"\xff\xd8" and len(cover_bytes) <= 200 * 1024
                else None
            )

            lufs_task = asyncio.create_task(asyncio.to_thread(measure_loudness_lufs_sync, file_path))
            try:
                sent_msg = await target_message.answer_audio(
                    audio=FSInputFile(file_path),
                    title=title,
                    performer=performer,
                    duration=duration_sec or None,
                    thumbnail=thumbnail,
                    caption=f"⏱ Загружено с {label} за {download_time} сек.",
                )
                lufs = await lufs_task
            except Exception:
                lufs_task.cancel()
                await asyncio.gather(lufs_task, return_exceptions=True)
                raise
            file_id = sent_msg.audio.file_id
            saved_title = sent_msg.audio.title or title
            saved_perf = sent_msg.audio.performer or performer

            if cover_bytes:
                save_cover_to_cache(file_id, cover_bytes)

            async with aiosqlite.connect(DB_PATH) as conn:
                await conn.execute(
                    "INSERT OR REPLACE INTO tracks (url, file_id, title, performer) VALUES (?, ?, ?, ?)",
                    (clean_url, file_id, saved_title, saved_perf),
                )
                if lufs is not None:
                    await conn.execute(
                        "INSERT OR REPLACE INTO track_audio_meta (file_id, loudness_lufs) VALUES (?, ?)",
                        (file_id, lufs),
                    )
                await conn.commit()

            markup = await get_playlist_keyboard(user_id, file_id)
            await target_message.bot.edit_message_reply_markup(
                chat_id=target_message.chat.id,
                message_id=sent_msg.message_id,
                reply_markup=markup,
            )
            try:
                await status_msg.delete()
            except Exception:
                pass
