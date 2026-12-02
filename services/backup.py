import asyncio
from datetime import datetime
import gzip
import logging
import os
import shutil
import sqlite3
import tempfile
from typing import Optional

from aiogram import Bot
from aiogram.types import FSInputFile

from bot.config import ADMIN_ID, DATA_DIR, DB_PATH

logger = logging.getLogger(__name__)

BACKUPS_DIR = os.path.join(DATA_DIR, "backups")
BACKUP_KEEP_COUNT = 7
BACKUP_INTERVAL_SEC = 24 * 3600

_backup_task: Optional[asyncio.Task] = None


def create_sqlite_backup_sync() -> tuple[str, int]:
    """
    Делает консистентный WAL-безопасный снимок SQLite через sqlite3.backup(),
    сжимает его в .db.gz в DATA_DIR/backups/ и удаляет копии старше BACKUP_KEEP_COUNT.
    Возвращает (путь_к_архиву, размер_в_байтах).
    """
    os.makedirs(BACKUPS_DIR, exist_ok=True)
    ts = datetime.now().strftime("%Y-%m-%d_%H%M%S")
    final_gz = os.path.join(BACKUPS_DIR, f"tracks_cache_{ts}.db.gz")

    tmp_fd, tmp_db = tempfile.mkstemp(prefix="sb_backup_", suffix=".db", dir=BACKUPS_DIR)
    os.close(tmp_fd)
    tmp_gz = final_gz + ".tmp"

    try:
        src = sqlite3.connect(DB_PATH, timeout=15.0)
        dst = sqlite3.connect(tmp_db)
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()

        with open(tmp_db, "rb") as f_in, gzip.open(tmp_gz, "wb", compresslevel=6) as f_out:
            shutil.copyfileobj(f_in, f_out)
        os.replace(tmp_gz, final_gz)
    finally:
        for p in (tmp_db, tmp_gz):
            try:
                if os.path.exists(p):
                    os.unlink(p)
            except OSError:
                pass

    # Ротация: оставляем последние BACKUP_KEEP_COUNT копий
    try:
        files = sorted(
            (
                os.path.join(BACKUPS_DIR, name)
                for name in os.listdir(BACKUPS_DIR)
                if name.startswith("tracks_cache_") and name.endswith(".db.gz")
            ),
            reverse=True,
        )
        for old_path in files[BACKUP_KEEP_COUNT:]:
            try:
                os.unlink(old_path)
            except OSError:
                pass
    except OSError:
        pass

    size = os.path.getsize(final_gz)
    return final_gz, size


async def run_and_send_backup(bot: Bot, chat_id: Optional[int] = None, silent: bool = True) -> tuple[str, int]:
    """Создаёт бэкап в отдельном потоке и отправляет его в Telegram (если указан chat_id или ADMIN_ID)."""
    gz_path, size = await asyncio.to_thread(create_sqlite_backup_sync)
    target_chat = chat_id or ADMIN_ID
    if target_chat:
        size_kb = size / 1024.0
        caption = (
            f"💾 <b>Бэкап SQLite</b>\n"
            f"Файл: <code>{os.path.basename(gz_path)}</code> ({size_kb:.1f} КБ)\n"
            f"На диске хранится до {BACKUP_KEEP_COUNT} последних копий."
        )
        try:
            await bot.send_document(
                chat_id=target_chat,
                document=FSInputFile(gz_path),
                caption=caption,
                parse_mode="HTML",
                disable_notification=silent,
            )
        except Exception as e:
            logger.warning("Failed to send SQLite backup to Telegram: %s", e)
    return gz_path, size


async def _backup_loop(bot: Bot) -> None:
    # Первый автобэкап — через 1 час после старта (если за последние 20 часов бэкапа ещё не было),
    # далее раз в 24 часа.
    await asyncio.sleep(3600)
    while True:
        try:
            should_run = True
            if os.path.isdir(BACKUPS_DIR):
                existing = [
                    os.path.join(BACKUPS_DIR, n)
                    for n in os.listdir(BACKUPS_DIR)
                    if n.startswith("tracks_cache_") and n.endswith(".db.gz")
                ]
                if existing:
                    newest_mtime = max(os.path.getmtime(p) for p in existing)
                    if (datetime.now().timestamp() - newest_mtime) < 20 * 3600:
                        should_run = False

            if should_run:
                gz_path, size = await run_and_send_backup(bot, silent=True)
                logger.info("Daily SQLite backup created: %s (%.1f KB)", gz_path, size / 1024.0)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning("Daily SQLite backup failed: %s", e)

        await asyncio.sleep(BACKUP_INTERVAL_SEC)


def start_backup_scheduler(bot: Bot) -> None:
    global _backup_task
    if _backup_task is not None and not _backup_task.done():
        return
    _backup_task = asyncio.create_task(_backup_loop(bot))


async def stop_backup_scheduler() -> None:
    global _backup_task
    if _backup_task is not None:
        _backup_task.cancel()
        try:
            await _backup_task
        except asyncio.CancelledError:
            pass
        _backup_task = None
