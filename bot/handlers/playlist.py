import io
import os
import aiosqlite
from aiogram import F, Router, types

from bot.config import DB_PATH
from bot.keyboards import get_playlist_keyboard
from services.cache import alias_cached_cover, get_cover_path, write_optimized_cover
from web.server import notify_user_playlist_updated

router = Router()


@router.callback_query(F.data == "add_to_pl")
async def cq_add_to_pl(callback: types.CallbackQuery):
    audio = callback.message.audio
    file_id = audio.file_id
    user_id = callback.from_user.id

    title = audio.title or (audio.file_name.rsplit(".", 1)[0] if audio.file_name else None)
    performer = audio.performer or "Неизвестный исполнитель"

    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute(
            "INSERT OR REPLACE INTO playlist (user_id, file_id, title, performer) VALUES (?, ?, ?, ?)",
            (user_id, file_id, title, performer),
        )
        if title:
            await conn.execute(
                "UPDATE tracks SET title = COALESCE(title, ?), performer = COALESCE(performer, ?) WHERE file_id = ?",
                (title, performer, file_id),
            )
        await conn.commit()

        # Если обложка ещё не сохранена под этот file_id — подтягиваем из кэша tracks или из thumbnail сообщения
        cover_path = get_cover_path(file_id)
        if not (os.path.isfile(cover_path) and os.path.getsize(cover_path) > 0):
            aliased = False
            if title:
                async with conn.execute(
                    "SELECT file_id FROM tracks WHERE LOWER(title) = LOWER(?) AND LOWER(COALESCE(performer, '')) = LOWER(?)",
                    (title, performer or ""),
                ) as cur:
                    for (cached_fid,) in await cur.fetchall():
                        if alias_cached_cover(cached_fid, file_id):
                            aliased = True
                            break
            if not aliased and audio.thumbnail:
                try:
                    buf = io.BytesIO()
                    await callback.bot.download(audio.thumbnail.file_id, destination=buf)
                    raw_thumb = buf.getvalue()
                    if raw_thumb:
                        write_optimized_cover(cover_path, raw_thumb)
                except Exception:
                    pass

    notify_user_playlist_updated(user_id, action="added", file_id=file_id)
    await callback.answer("✅ Добавлено в плейлист!")
    markup = await get_playlist_keyboard(user_id, file_id)
    await callback.message.edit_reply_markup(reply_markup=markup)


@router.callback_query(F.data == "remove_from_pl")
async def cq_remove_from_pl(callback: types.CallbackQuery):
    file_id = callback.message.audio.file_id
    user_id = callback.from_user.id
    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute("DELETE FROM playlist WHERE user_id = ? AND file_id = ?", (user_id, file_id))
        await conn.commit()

    notify_user_playlist_updated(user_id, action="removed", file_id=file_id)
    await callback.answer("❌ Удалено из плейлиста!")
    markup = await get_playlist_keyboard(user_id, file_id)
    await callback.message.edit_reply_markup(reply_markup=markup)
