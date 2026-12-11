import json
import logging
import os
from datetime import datetime
from typing import Optional

import aiosqlite
from bot.config import DB_PATH, LOG_FILE

logger = logging.getLogger(__name__)


async def init_db():
    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute("PRAGMA journal_mode=WAL")
        await conn.execute("PRAGMA synchronous=NORMAL")
        await conn.execute("PRAGMA busy_timeout=5000")

        await conn.execute("""
            CREATE TABLE IF NOT EXISTS tracks (
                url TEXT PRIMARY KEY,
                file_id TEXT,
                title TEXT,
                performer TEXT
            )
        """)
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_tracks_file_id ON tracks(file_id)")
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS playlist (
                user_id INTEGER,
                file_id TEXT,
                title TEXT,
                performer TEXT,
                UNIQUE(user_id, file_id)
            )
        """)
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS request_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at TEXT NOT NULL,
                user_id INTEGER NOT NULL,
                username TEXT,
                full_name TEXT,
                request TEXT,
                cache_key TEXT,
                action TEXT NOT NULL,
                details TEXT
            )
        """)
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_request_logs_created_at ON request_logs(created_at)")
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_request_logs_action ON request_logs(action)")
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_request_logs_user_id ON request_logs(user_id)")

        await conn.execute("""
            CREATE TABLE IF NOT EXISTS user_playlists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                emoji TEXT NOT NULL DEFAULT '🎧',
                position INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            )
        """)
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS playlist_items (
                playlist_id INTEGER NOT NULL,
                file_id TEXT NOT NULL,
                position INTEGER NOT NULL DEFAULT 0,
                added_at TEXT NOT NULL,
                UNIQUE(playlist_id, file_id)
            )
        """)
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_user_playlists_user_id ON user_playlists(user_id)")
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_playlist_items_playlist_id ON playlist_items(playlist_id)")
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_playlist_items_file_id ON playlist_items(file_id)")

        await conn.execute("""
            CREATE TABLE IF NOT EXISTS play_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                file_id TEXT NOT NULL,
                title TEXT,
                performer TEXT,
                listened_sec INTEGER NOT NULL DEFAULT 0,
                played_at TEXT NOT NULL
            )
        """)
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_play_history_user_id ON play_history(user_id)")
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_play_history_user_played_at ON play_history(user_id, played_at)")

        await conn.execute("""
            CREATE TABLE IF NOT EXISTS track_audio_meta (
                file_id TEXT PRIMARY KEY,
                loudness_lufs REAL
            )
        """)

        await conn.execute("""
            CREATE TABLE IF NOT EXISTS collection_downloads (
                user_id INTEGER NOT NULL,
                collection_key TEXT NOT NULL,
                track_id TEXT NOT NULL,
                downloaded_at TEXT NOT NULL,
                UNIQUE(user_id, collection_key, track_id)
            )
        """)
        await conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_col_dl_user_key ON collection_downloads(user_id, collection_key)"
        )

        for table in ("tracks", "playlist"):
            for col in ("title", "performer"):
                try:
                    await conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} TEXT")
                except aiosqlite.OperationalError:
                    pass

        for table in ("user_playlists", "playlist_items"):
            try:
                await conn.execute(f"ALTER TABLE {table} ADD COLUMN position INTEGER NOT NULL DEFAULT 0")
            except aiosqlite.OperationalError:
                pass

        try:
            await conn.execute("ALTER TABLE playlist ADD COLUMN in_all INTEGER NOT NULL DEFAULT 1")
        except aiosqlite.OperationalError:
            pass

        await _migrate_jsonl_logs(conn)
        await conn.commit()


async def _migrate_jsonl_logs(conn: aiosqlite.Connection):
    """Однократно переносит историю из bot_log.jsonl в SQLite, если таблица request_logs пуста."""
    if not os.path.isfile(LOG_FILE):
        return

    async with conn.execute("SELECT COUNT(*) FROM request_logs") as cur:
        existing_count = (await cur.fetchone())[0]
    if existing_count > 0:
        return

    rows = []
    try:
        with open(LOG_FILE, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                created_at = entry.get("timestamp") or datetime.now().isoformat()
                user_id = entry.get("user_id")
                if user_id is None:
                    continue
                extra = {
                    k: v for k, v in entry.items()
                    if k not in {"timestamp", "user_id", "username", "full_name", "request", "cache_key", "action"}
                }
                rows.append((
                    created_at,
                    int(user_id),
                    entry.get("username"),
                    entry.get("full_name"),
                    entry.get("request"),
                    entry.get("cache_key"),
                    entry.get("action", "allowed"),
                    json.dumps(extra, ensure_ascii=False) if extra else None,
                ))
    except OSError as e:
        logger.warning("Failed to read legacy log file %s: %s", LOG_FILE, e)
        return

    if rows:
        await conn.executemany(
            """
            INSERT INTO request_logs (created_at, user_id, username, full_name, request, cache_key, action, details)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            rows,
        )
        logger.info("Migrated %d log records from %s to SQLite", len(rows), LOG_FILE)


async def log_request(
    user_id: int,
    request: str,
    action: str,
    cache_key: Optional[str] = None,
    username: Optional[str] = None,
    full_name: Optional[str] = None,
    details: Optional[dict] = None,
):
    try:
        async with aiosqlite.connect(DB_PATH) as conn:
            await conn.execute("PRAGMA busy_timeout=5000")
            await conn.execute(
                """
                INSERT INTO request_logs (created_at, user_id, username, full_name, request, cache_key, action, details)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    datetime.now().isoformat(),
                    user_id,
                    username,
                    full_name,
                    request,
                    cache_key,
                    action,
                    json.dumps(details, ensure_ascii=False) if details else None,
                ),
            )
            await conn.commit()
    except Exception as e:
        logger.exception("Failed to write request log to SQLite: %s", e)