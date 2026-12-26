import asyncio
import html
import logging
import os
import re
import tempfile
import time
from datetime import datetime, timedelta
from typing import Any, Optional

import aiohttp
import aiosqlite
from aiogram import F, Router, types
from aiogram.filters import Command
from aiogram.types import BufferedInputFile, FSInputFile, InlineKeyboardButton, InlineKeyboardMarkup

from bot.config import ADMIN_ID, DB_PATH, DOWNLOAD_TIMEOUT, STORAGE_CHAT_ID, TOP_SONGS_FILE
from bot.handlers.downloads import process_and_send_download, process_direct_url_download
from services.cache import (
    DOWNLOAD_SEMAPHORE,
    find_blacklisted_artist,
    find_cached_track,
    get_cookies_path,
    parse_filename_meta,
    remove_cached_cover,
)
from services.downloader import (
    download_cover_bytes,
    download_track_fast_sync,
    download_ytsearch_fallback_sync,
    save_cover_to_cache,
)
from services.monitor import build_server_report
from services.spotify import (
    discover_spotify_tracks_sync,
    inspect_spotify_metadata_sync,
    normalize_query,
    parse_external_media_url,
    parse_spotify_url,
    search_spotify_sync,
)

logger = logging.getLogger(__name__)

router = Router()

_seed_task: Optional[asyncio.Task] = None
_seed_stop_event: Optional[asyncio.Event] = None
_seed_state: dict[str, Any] = {}


SERVER_REFRESH_MARKUP = InlineKeyboardMarkup(inline_keyboard=[
    [InlineKeyboardButton(text="🔄 Обновить", callback_data="srv_refresh")]
])


@router.message(Command("server"))
async def cmd_server(message: types.Message):
    if message.from_user.id != ADMIN_ID:
        return
    report = await build_server_report()
    await message.answer(report, parse_mode="HTML", reply_markup=SERVER_REFRESH_MARKUP)


@router.callback_query(F.data == "srv_refresh")
async def cq_server_refresh(callback: types.CallbackQuery):
    if callback.from_user.id != ADMIN_ID:
        await callback.answer("Нет доступа", show_alert=True)
        return
    report = await build_server_report()
    try:
        await callback.message.edit_text(report, parse_mode="HTML", reply_markup=SERVER_REFRESH_MARKUP)
    except Exception:
        pass
    await callback.answer("🔄 Обновлено")


@router.message(Command("stats"))
async def cmd_stats(message: types.Message):
    if message.from_user.id != ADMIN_ID:
        return

    cutoff_iso = (datetime.now() - timedelta(days=30)).isoformat()

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute("SELECT COUNT(*) FROM tracks") as cur:
            tracks_count = (await cur.fetchone())[0]
        async with conn.execute("SELECT COUNT(DISTINCT user_id) FROM playlist") as cur:
            playlists_count = (await cur.fetchone())[0]
        async with conn.execute("SELECT COUNT(*) FROM request_logs") as cur:
            total_requests = (await cur.fetchone())[0]
        async with conn.execute("SELECT COUNT(*) FROM request_logs WHERE action LIKE 'blocked%'") as cur:
            blocks = (await cur.fetchone())[0]
        async with conn.execute(
            "SELECT COUNT(DISTINCT user_id) FROM request_logs WHERE created_at >= ?",
            (cutoff_iso,),
        ) as cur:
            monthly_users = (await cur.fetchone())[0]

    await message.answer(
        f"📊 <b>Статистика бота:</b>\n\n"
        f"🎵 Треков в кэше: <code>{tracks_count}</code>\n"
        f"👥 Пользователей с плейлистами: <code>{playlists_count}</code>\n"
        f"📅 Активных юзеров (30 дней): <code>{monthly_users}</code>\n"
        f"📈 Всего запросов: <code>{total_requests}</code>\n"
        f"🚫 Блокировок (блэклист): <code>{blocks}</code>",
        parse_mode="HTML",
    )


@router.message(Command("fixcovers"))
async def cmd_fixcovers(message: types.Message):
    """Перезагружает индивидуальные обложки для треков существующего плейлиста без перекачивания аудио."""
    if message.from_user.id != ADMIN_ID:
        return

    parts = (message.text or "").split(maxsplit=1)
    arg = parts[1].strip() if len(parts) > 1 else ""

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute(
            """
            SELECT up.id, up.name, COUNT(pi.file_id)
            FROM user_playlists up
            LEFT JOIN playlist_items pi ON pi.playlist_id = up.id
            WHERE up.user_id = ?
            GROUP BY up.id
            ORDER BY up.position ASC, up.id ASC
            """,
            (message.from_user.id,),
        ) as cur:
            playlists = await cur.fetchall()

        if not arg:
            if not playlists:
                await message.answer("У тебя пока нет пользовательских плейлистов.")
                return
            lines = [f"• <code>{pid}</code> — {html.escape(name or '')} ({cnt} треков)" for pid, name, cnt in playlists]
            await message.answer(
                "🖼 <b>Обновление обложек плейлиста</b>\n\n"
                "Укажи ID или название плейлиста:\n"
                "<code>/fixcovers &lt;id или название&gt;</code>\n\n"
                "Твои плейлисты:\n" + "\n".join(lines),
                parse_mode="HTML",
            )
            return

        target_pl = None
        if arg.isdigit():
            pid_num = int(arg)
            target_pl = next((p for p in playlists if p[0] == pid_num), None)
        if target_pl is None:
            low = arg.lower()
            target_pl = next((p for p in playlists if low in (p[1] or "").lower()), None)

        if target_pl is None:
            await message.answer(
                f"❌ Плейлист «{html.escape(arg)}» не найден. Вызови <code>/fixcovers</code> без аргументов, чтобы увидеть список.",
                parse_mode="HTML",
            )
            return

        pl_id, pl_name, _ = target_pl
        async with conn.execute(
            """
            SELECT pi.file_id,
                   COALESCE(p.title, t.title, '') AS title,
                   COALESCE(p.performer, t.performer, '') AS performer,
                   (SELECT tr.url FROM tracks tr WHERE tr.file_id = pi.file_id LIMIT 1) AS url
            FROM playlist_items pi
            LEFT JOIN playlist p ON p.user_id = ? AND p.file_id = pi.file_id
            LEFT JOIN tracks t ON t.file_id = pi.file_id
            WHERE pi.playlist_id = ?
            GROUP BY pi.file_id
            ORDER BY pi.position ASC, pi.added_at ASC
            """,
            (message.from_user.id, pl_id),
        ) as cur:
            rows = await cur.fetchall()

    if not rows:
        await message.answer(f"В плейлисте «{pl_name}» нет треков.")
        return

    status_msg = await message.answer(f"🖼 Обновляю обложки для «{pl_name}» (0/{len(rows)})...")
    updated = 0
    failed = 0

    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8)) as http_sess:
        for idx, (file_id, title, performer, url) in enumerate(rows, start=1):
            cover_url: Optional[str] = None
            sp_parsed = parse_spotify_url(url or "")
            try:
                if sp_parsed and sp_parsed[0] == "track":
                    meta = await asyncio.to_thread(inspect_spotify_metadata_sync, url)
                    if meta and meta.get("cover_url"):
                        cover_url = meta["cover_url"]
                    if not cover_url:
                        async with http_sess.get(
                            "https://open.spotify.com/oembed",
                            params={"url": f"https://open.spotify.com/track/{sp_parsed[1]}"},
                        ) as resp:
                            if resp.status == 200:
                                data = await resp.json()
                                cover_url = data.get("thumbnail_url")
                elif title:
                    q = f"{performer} {title}".strip()
                    res = await asyncio.to_thread(search_spotify_sync, q, 1, 0)
                    if res and res[0].get("cover_url"):
                        cover_url = res[0]["cover_url"]

                if cover_url:
                    cover_bytes = await download_cover_bytes(cover_url)
                    if cover_bytes:
                        save_cover_to_cache(file_id, cover_bytes)
                        updated += 1
                    else:
                        failed += 1
                else:
                    failed += 1
            except Exception as e:
                logger.warning("fixcovers failed for %s (%s - %s): %s", file_id, performer, title, e)
                failed += 1

            if idx % 5 == 0 or idx == len(rows):
                try:
                    await status_msg.edit_text(
                        f"🖼 Обновляю обложки для «{pl_name}» ({idx}/{len(rows)})...\n"
                        f"✅ Обновлено: {updated} · ⚠️ Пропущено: {failed}"
                    )
                except Exception:
                    pass

    await status_msg.edit_text(
        f"✅ Готово для «{html.escape(pl_name or '')}»!\n"
        f"Обновлено обложек: <b>{updated}</b> из {len(rows)}"
        + (f" (пропущено: {failed})" if failed else "")
        + "\n\nЧтобы увидеть новые обложки в Mini App, перезапусти приложение или очисти кэш обложек.",
        parse_mode="HTML",
    )


@router.message(Command("backup"))
async def cmd_backup(message: types.Message):
    """Ручной запуск WAL-безопасного бэкапа SQLite с отправкой архива в чат."""
    if message.from_user.id != ADMIN_ID:
        return

    from services.backup import run_and_send_backup

    status_msg = await message.answer("💾 Делаю бэкап базы данных...")
    try:
        await run_and_send_backup(message.bot, chat_id=message.chat.id, silent=False)
        await status_msg.delete()
    except Exception as e:
        await status_msg.edit_text(f"❌ Ошибка бэкапа: <code>{html.escape(str(e))}</code>", parse_mode="HTML")


async def _find_cached_rows_by_audio(
    conn: aiosqlite.Connection,
    audio: types.Audio,
) -> list[tuple[str, str, Optional[str], Optional[str]]]:
    """Ищет трек в tracks сначала по file_id, а если Telegram выдал новый file_id — по title/performer."""
    async with conn.execute(
        "SELECT url, file_id, title, performer FROM tracks WHERE file_id = ?",
        (audio.file_id,),
    ) as cur:
        rows = await cur.fetchall()
    if rows:
        return rows

    a_title = (audio.title or "").strip().lower()
    a_perf = (audio.performer or "").strip().lower()
    if not a_title:
        return []

    async with conn.execute(
        "SELECT url, file_id, title, performer FROM tracks WHERE title IS NOT NULL"
    ) as cur:
        all_rows = await cur.fetchall()

    matched = []
    for row in all_rows:
        r_title = (row[2] or "").strip().lower()
        r_perf = (row[3] or "").strip().lower()
        if r_title == a_title and (not a_perf or not r_perf or r_perf == a_perf):
            matched.append(row)
    return matched


async def _find_cached_rows_by_arg(
    conn: aiosqlite.Connection,
    raw_arg: str,
) -> tuple[list[tuple[str, str, Optional[str], Optional[str]]], Optional[str]]:
    """
    Ищет треки в tracks по ссылке (точное совпадение URL) или по названию/исполнителю (кириллица поддерживается).
    Возвращает (rows, error_text).
    """
    norm_arg = await normalize_query(raw_arg)
    is_url = norm_arg.startswith(("http://", "https://")) or any(
        d in norm_arg.lower() for d in ("spotify.com", "deezer.com", "youtube.com", "youtu.be", "soundcloud.com")
    )
    async with conn.execute(
        "SELECT url, file_id, title, performer FROM tracks WHERE url = ? OR lower(url) = ?",
        (norm_arg, norm_arg.lower()),
    ) as cur:
        rows = await cur.fetchall()
    if rows or is_url:
        return rows, None

    words = [w for w in re.findall(r"[a-zа-яёіїєґ0-9]+", raw_arg.lower()) if len(w) >= 2]
    if not words or len(raw_arg.strip()) < 3:
        return [], "⚠️ Слишком короткий запрос для поиска по названию (минимум 3 символа)."

    async with conn.execute("SELECT url, file_id, title, performer FROM tracks") as cur:
        all_rows = await cur.fetchall()

    matched = []
    for row in all_rows:
        haystack = f"{row[3] or ''} {row[2] or ''} {row[0] or ''}".lower()
        if all(w in haystack for w in words):
            matched.append(row)

    if len(matched) > 10:
        return [], (
            f"⚠️ Найдено слишком много треков (<code>{len(matched)}</code>). "
            f"Уточни запрос (исполнитель + название) или используй Reply на аудио."
        )
    return matched, None


async def _delete_cached_rows(
    conn: aiosqlite.Connection,
    rows: list[tuple[str, str, Optional[str], Optional[str]]],
) -> None:
    if not rows:
        return
    urls = list({r[0] for r in rows if r[0]})
    fids = list({r[1] for r in rows if r[1]})
    if urls:
        await conn.executemany("DELETE FROM tracks WHERE url = ?", [(u,) for u in urls])
    if fids:
        await conn.executemany("DELETE FROM track_audio_meta WHERE file_id = ?", [(f,) for f in fids])
    await conn.commit()
    for fid in fids:
        remove_cached_cover(fid)


@router.message(Command("delcache"))
async def cmd_delcache(message: types.Message):
    """Удаление битого трека из кэша: Reply на аудио или /delcache <ссылка или название>."""
    if message.from_user.id != ADMIN_ID:
        return

    removed_rows: list[tuple[str, str, Optional[str], Optional[str]]] = []

    if message.reply_to_message and message.reply_to_message.audio:
        audio = message.reply_to_message.audio
        async with aiosqlite.connect(DB_PATH) as conn:
            removed_rows = await _find_cached_rows_by_audio(conn, audio)
            await _delete_cached_rows(conn, removed_rows)
        remove_cached_cover(audio.file_id)
    else:
        parts = (message.text or "").split(maxsplit=1)
        if len(parts) < 2 or not parts[1].strip():
            await message.answer(
                "Использование:\n"
                "• Ответь (Reply) командой <code>/delcache</code> на неправильное аудио\n"
                "• Или напиши <code>/delcache &lt;ссылка или название&gt;</code>",
                parse_mode="HTML",
            )
            return
        raw_arg = parts[1].strip()
        async with aiosqlite.connect(DB_PATH) as conn:
            removed_rows, err_text = await _find_cached_rows_by_arg(conn, raw_arg)
            if err_text:
                await message.answer(err_text, parse_mode="HTML")
                return
            await _delete_cached_rows(conn, removed_rows)

    if not removed_rows:
        await message.answer("ℹ️ Этот трек не найден в кэше (таблице <code>tracks</code>).", parse_mode="HTML")
        return

    lines = []
    for url, _, title, performer in removed_rows[:10]:
        label = f"{performer} — {title}" if (title or performer) else url
        lines.append(f"• {html.escape(label)} (<code>{html.escape(url)}</code>)")
    await message.answer(
        f"🗑 Удалено из кэша записей: <code>{len(removed_rows)}</code>\n" + "\n".join(lines),
        parse_mode="HTML",
    )


@router.message(Command("recache"))
async def cmd_recache(message: types.Message):
    """Удаляет трек из кэша и сразу перекачивает его заново (Reply на аудио или /recache <ссылка>)."""
    if message.from_user.id != ADMIN_ID:
        return

    target_url: Optional[str] = None
    removed_fids: list[str] = []

    if message.reply_to_message and message.reply_to_message.audio:
        audio = message.reply_to_message.audio
        async with aiosqlite.connect(DB_PATH) as conn:
            rows = await _find_cached_rows_by_audio(conn, audio)
            await _delete_cached_rows(conn, rows)
        removed_fids = [audio.file_id] + [r[1] for r in rows if r[1]]
        if rows:
            target_url = rows[0][0]
    else:
        parts = (message.text or "").split(maxsplit=1)
        if len(parts) >= 2 and parts[1].strip():
            raw_arg = parts[1].strip()
            async with aiosqlite.connect(DB_PATH) as conn:
                rows, err_text = await _find_cached_rows_by_arg(conn, raw_arg)
                if err_text:
                    await message.answer(err_text, parse_mode="HTML")
                    return
                await _delete_cached_rows(conn, rows)
            removed_fids = [r[1] for r in rows if r[1]]
            target_url = rows[0][0] if rows else await normalize_query(raw_arg)

    for fid in set(removed_fids):
        remove_cached_cover(fid)

    if not target_url:
        await message.answer(
            "Использование:\n"
            "• Ответь (Reply) командой <code>/recache</code> на аудио из кэша\n"
            "• Или напиши <code>/recache &lt;ссылка или название&gt;</code>",
            parse_mode="HTML",
        )
        return

    ext_media = parse_external_media_url(target_url)
    if ext_media:
        source_name, canonical_url = ext_media
        await process_direct_url_download(
            target_message=message,
            user_id=message.from_user.id,
            source_name=source_name,
            clean_url=canonical_url,
        )
    else:
        cache_key = target_url if "spotify.com" in target_url else target_url.lower()
        await process_and_send_download(
            target_message=message,
            user_id=message.from_user.id,
            clean_query=target_url,
            cache_key=cache_key,
            status_text="🔄 Перекачиваю трек заново...",
        )


async def _run_seed_job(
    bot,
    admin_chat_id: int,
    status_msg: types.Message,
    tracks: list[dict],
    stop_event: asyncio.Event,
):
    global _seed_task, _seed_state
    total = len(tracks)
    saved = 0
    skipped = 0
    failed = 0
    upload_chat_id = STORAGE_CHAT_ID or admin_chat_id
    should_delete_msg = STORAGE_CHAT_ID is None

    _seed_state = {
        "total": total,
        "processed": 0,
        "saved": 0,
        "skipped": 0,
        "failed": 0,
        "started_at": time.monotonic(),
    }

    async def _update_status(force: bool = False):
        processed = _seed_state["processed"]
        if not force and processed % 5 != 0 and processed != total:
            return
        elapsed = int(time.monotonic() - _seed_state["started_at"])
        mins, secs = divmod(elapsed, 60)
        try:
            await status_msg.edit_text(
                f"🌱 <b>Пополнение базы данных</b>\n\n"
                f"Прогресс: <code>{processed}/{total}</code>\n"
                f"✅ Сохранено: <code>{saved}</code>\n"
                f"⏭ Пропущено (кэш/блэклист): <code>{skipped}</code>\n"
                f"❌ Ошибок: <code>{failed}</code>\n"
                f"⏱ Прошло: <code>{mins}м {secs}с</code>\n\n"
                f"Остановить: /seed_stop",
                parse_mode="HTML",
            )
        except Exception:
            pass

    try:
        for idx, track in enumerate(tracks, 1):
            if stop_event.is_set():
                break

            url = track["url"]
            full_label = f"{track['performer']} - {track['title']}"

            async with aiosqlite.connect(DB_PATH) as conn:
                if await find_cached_track(conn, url, full_label, exact_only=True):
                    skipped += 1
                    _seed_state.update(processed=idx, skipped=skipped)
                    await _update_status()
                    continue

            if find_blacklisted_artist(track["performer"]):
                skipped += 1
                _seed_state.update(processed=idx, skipped=skipped)
                await _update_status()
                continue

            async with DOWNLOAD_SEMAPHORE:
                if stop_event.is_set():
                    break
                with tempfile.TemporaryDirectory() as temp_dir:
                    try:
                        file_path, cover_bytes, thumb_bytes = await asyncio.wait_for(
                            asyncio.gather(
                                asyncio.to_thread(
                                    download_track_fast_sync,
                                    track["title"],
                                    track["performer"],
                                    temp_dir,
                                    track.get("duration_sec") or None,
                                    get_cookies_path(),
                                    None,
                                    track.get("isrc"),
                                    track.get("album"),
                                ),
                                download_cover_bytes(track.get("cover_url")),
                                download_cover_bytes(track.get("thumb_url")),
                            ),
                            timeout=DOWNLOAD_TIMEOUT,
                        )

                        if not file_path or not os.path.isfile(file_path):
                            try:
                                file_path = await asyncio.wait_for(
                                    asyncio.to_thread(
                                        download_ytsearch_fallback_sync,
                                        f"{track['performer']} - {track['title']}",
                                        temp_dir,
                                        track["title"],
                                        track["performer"],
                                        get_cookies_path(),
                                    ),
                                    timeout=DOWNLOAD_TIMEOUT,
                                )
                            except asyncio.TimeoutError:
                                failed += 1
                                _seed_state.update(processed=idx, failed=failed)
                                await _update_status()
                                continue

                            if not file_path or not os.path.isfile(file_path):
                                failed += 1
                                _seed_state.update(processed=idx, failed=failed)
                                await _update_status()
                                continue

                        f_title, f_perf = parse_filename_meta(file_path)
                        if find_blacklisted_artist(f_perf):
                            skipped += 1
                            _seed_state.update(processed=idx, skipped=skipped)
                            await _update_status()
                            continue

                        thumb_data = thumb_bytes or cover_bytes
                        thumbnail = (
                            BufferedInputFile(thumb_data, filename="cover.jpg")
                            if thumb_data else None
                        )
                        sent_msg = await bot.send_audio(
                            chat_id=upload_chat_id,
                            audio=FSInputFile(file_path),
                            title=track["title"] or f_title,
                            performer=track["performer"] or f_perf,
                            duration=track.get("duration_sec") or None,
                            thumbnail=thumbnail,
                            disable_notification=True,
                        )
                        file_id = sent_msg.audio.file_id
                        title = sent_msg.audio.title or track["title"] or f_title
                        performer = sent_msg.audio.performer or track["performer"] or f_perf

                        if cover_bytes or thumb_bytes:
                            save_cover_to_cache(file_id, cover_bytes or thumb_bytes)

                        async with aiosqlite.connect(DB_PATH) as conn:
                            await conn.execute(
                                "INSERT OR REPLACE INTO tracks (url, file_id, title, performer) VALUES (?, ?, ?, ?)",
                                (url, file_id, title, performer),
                            )
                            await conn.commit()

                        if should_delete_msg:
                            try:
                                await bot.delete_message(chat_id=upload_chat_id, message_id=sent_msg.message_id)
                            except Exception:
                                pass

                        saved += 1
                    except asyncio.CancelledError:
                        raise
                    except Exception as e:
                        logger.warning("Seed track error (%s): %s", url, e)
                        failed += 1

            _seed_state.update(processed=idx, saved=saved, skipped=skipped, failed=failed)
            await _update_status()
            await asyncio.sleep(2)

        elapsed = int(time.monotonic() - _seed_state["started_at"])
        mins, secs = divmod(elapsed, 60)
        header = "🛑 <b>Пополнение базы остановлено</b>" if stop_event.is_set() else "✅ <b>Пополнение базы завершено!</b>"
        await status_msg.edit_text(
            f"{header}\n\n"
            f"Обработано: <code>{_seed_state['processed']}/{total}</code>\n"
            f"✅ Сохранено в БД: <code>{saved}</code>\n"
            f"⏭ Пропущено: <code>{skipped}</code>\n"
            f"❌ Ошибок: <code>{failed}</code>\n"
            f"⏱ Затрачено: <code>{mins}м {secs}с</code>",
            parse_mode="HTML",
        )
    except asyncio.CancelledError:
        logger.info("Seed job cancelled")
    except Exception as e:
        logger.exception("Seed job failed unexpectedly: %s", e)
        try:
            await status_msg.edit_text(f"❌ Критическая ошибка пополнения: {e}")
        except Exception:
            pass
    finally:
        _seed_task = None
        _seed_state = {}


@router.message(Command("seed"))
async def cmd_seed(message: types.Message):
    """Массовое пополнение БД треками: /seed [кол-во] [ссылка_или_запрос]."""
    global _seed_task, _seed_stop_event
    if message.from_user.id != ADMIN_ID:
        return

    if _seed_task is not None and not _seed_task.done():
        await message.answer(
            "⏳ Пополнение базы уже запущено!\n"
            "Проверить прогресс: /seed_status\n"
            "Остановить: /seed_stop"
        )
        return

    parts = (message.text or "").split(maxsplit=2)
    target_count = 100
    source: Optional[str] = None

    if len(parts) >= 2:
        if parts[1].isdigit():
            target_count = max(1, min(int(parts[1]), 500))
            if len(parts) == 3:
                source = await normalize_query(parts[2])
        else:
            raw_source = (message.text or "").split(maxsplit=1)[1]
            source = await normalize_query(raw_source)

    status_msg = await message.answer(
        f"🔎 Подбираю до <code>{target_count}</code> новых треков из Spotify...",
        parse_mode="HTML",
    )

    async with aiosqlite.connect(DB_PATH) as conn:
        async with conn.execute("SELECT url FROM tracks") as cur:
            existing_urls = {row[0] for row in await cur.fetchall() if row[0]}

    try:
        tracks = await asyncio.to_thread(
            discover_spotify_tracks_sync,
            target_count,
            source,
            existing_urls,
        )
    except Exception as e:
        logger.warning("Seed discovery failed: %s", e)
        await status_msg.edit_text(f"❌ Не удалось получить треки из Spotify API: {e}")
        return

    if not tracks:
        await status_msg.edit_text("ℹ️ Новых треков для скачивания не найдено (все уже есть в базе или в блэклисте).")
        return

    _seed_stop_event = asyncio.Event()
    _seed_task = asyncio.create_task(
        _run_seed_job(
            bot=message.bot,
            admin_chat_id=message.chat.id,
            status_msg=status_msg,
            tracks=tracks,
            stop_event=_seed_stop_event,
        )
    )


@router.message(Command("seed_stop"))
async def cmd_seed_stop(message: types.Message):
    if message.from_user.id != ADMIN_ID:
        return
    if _seed_task is None or _seed_task.done():
        await message.answer("ℹ️ Сейчас пополнение базы не запущено.")
        return
    if _seed_stop_event:
        _seed_stop_event.set()
    await message.answer("🛑 Останавливаю пополнение после завершения текущего трека...")


@router.message(Command("seed_status"))
async def cmd_seed_status(message: types.Message):
    if message.from_user.id != ADMIN_ID:
        return
    if _seed_task is None or _seed_task.done() or not _seed_state:
        await message.answer("ℹ️ Сейчас пополнение базы не запущено.")
        return
    elapsed = int(time.monotonic() - _seed_state["started_at"])
    mins, secs = divmod(elapsed, 60)
    await message.answer(
        f"🌱 <b>Статус пополнения:</b>\n\n"
        f"Обработано: <code>{_seed_state['processed']}/{_seed_state['total']}</code>\n"
        f"✅ Сохранено: <code>{_seed_state['saved']}</code>\n"
        f"⏭ Пропущено: <code>{_seed_state['skipped']}</code>\n"
        f"❌ Ошибок: <code>{_seed_state['failed']}</code>\n"
        f"⏱ Прошло: <code>{mins}м {secs}с</code>",
        parse_mode="HTML",
    )


@router.message(Command("preload"))
async def cmd_preload(message: types.Message):
    if message.from_user.id != ADMIN_ID:
        return
    if not os.path.exists(TOP_SONGS_FILE):
        return
    with open(TOP_SONGS_FILE, "r", encoding="utf-8") as f:
        tracks = [line.strip() for line in f if line.strip()]
    await message.answer(f"🚀 Начинаю прогрев. Треков: {len(tracks)}")

    for query in tracks:
        cache_key = query.lower()
        async with aiosqlite.connect(DB_PATH) as conn:
            if await find_cached_track(conn, cache_key, query):
                continue

        meta = await asyncio.to_thread(inspect_spotify_metadata_sync, query)
        if meta and find_blacklisted_artist(meta["performer"]):
            continue

        async with DOWNLOAD_SEMAPHORE:
            with tempfile.TemporaryDirectory() as temp_dir:
                try:
                    file_path = None
                    if meta and meta.get("type") == "track":
                        try:
                            file_path = await asyncio.wait_for(
                                asyncio.to_thread(
                                    download_track_fast_sync,
                                    meta["title"],
                                    meta["performer"],
                                    temp_dir,
                                    meta.get("duration_sec") or None,
                                    get_cookies_path(),
                                    None,
                                    meta.get("isrc"),
                                    meta.get("album"),
                                ),
                                timeout=DOWNLOAD_TIMEOUT,
                            )
                        except asyncio.TimeoutError:
                            file_path = None
                    if not file_path or not os.path.isfile(file_path):
                        try:
                            file_path = await asyncio.wait_for(
                                asyncio.to_thread(
                                    download_ytsearch_fallback_sync,
                                    query,
                                    temp_dir,
                                    meta["title"] if meta else None,
                                    meta["performer"] if meta else None,
                                    get_cookies_path(),
                                ),
                                timeout=DOWNLOAD_TIMEOUT,
                            )
                        except asyncio.TimeoutError:
                            continue
                    if file_path and os.path.isfile(file_path):
                        f_title, f_perf = parse_filename_meta(file_path)
                        sent_msg = await message.answer_audio(
                            audio=FSInputFile(file_path),
                            title=(meta["title"] if meta else None) or f_title,
                            performer=(meta["performer"] if meta else None) or f_perf,
                            disable_notification=True,
                        )
                        title = sent_msg.audio.title or f_title
                        performer = sent_msg.audio.performer or f_perf
                        async with aiosqlite.connect(DB_PATH) as conn:
                            await conn.execute(
                                "INSERT OR IGNORE INTO tracks (url, file_id, title, performer) VALUES (?, ?, ?, ?)",
                                (cache_key, sent_msg.audio.file_id, title, performer),
                            )
                            await conn.commit()
                        await asyncio.sleep(3)
                except Exception:
                    pass
    await message.answer("✅ Прогрев завершен!")
