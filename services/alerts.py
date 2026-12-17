import asyncio
import html
import logging
import time
from typing import Optional

import aiohttp
from aiogram import Bot

from bot.config import ADMIN_ID

logger = logging.getLogger(__name__)

_bot: Optional[Bot] = None
_loop: Optional[asyncio.AbstractEventLoop] = None
_watchdog_task: Optional[asyncio.Task] = None
_last_alert_at: dict[str, float] = {}

COOKIE_ALERT_COOLDOWN_SEC = 6 * 3600
YTDLP_ERROR_ALERT_COOLDOWN_SEC = 4 * 3600
SPOTIFY_KEY_ALERT_COOLDOWN_SEC = 12 * 3600
USER_ACTIVITY_ALERT_COOLDOWN_SEC = 30 * 60
WATCHDOG_INTERVAL_SEC = 60
WATCHDOG_FAIL_THRESHOLD = 2

WATCHED_SERVICES = (
    ("media_go", "Media-прокси (Go)", "http://127.0.0.1:4100/health"),
    ("rooms_elixir", "Jam-комнаты (Elixir)", "http://127.0.0.1:4000/health"),
)

_COOKIE_ERROR_MARKERS = (
    "sign in to confirm",
    "not a bot",
    "cookies are no longer valid",
    "cookies have expired",
    "invalid cookie",
)

_YTDLP_SYSTEM_ERROR_MARKERS = (
    "requested format is not available",
    "signature solving failed",
    "challenge solving failed",
    "only images are available",
    "http error 403",
    "new_player_ytcfg",
)


def register_alerts(bot: Bot) -> None:
    """Регистрирует экземпляр бота и event loop для отправки алертов админу."""
    global _bot, _loop
    _bot = bot
    try:
        _loop = asyncio.get_running_loop()
    except RuntimeError:
        _loop = None


async def send_admin_alert(key: str, text: str, cooldown_sec: float = 0.0) -> None:
    """Отправляет уведомление ADMIN_ID с опциональным антиспам-cooldown."""
    if not _bot or not ADMIN_ID:
        return
    now = time.monotonic()
    if cooldown_sec > 0 and (now - _last_alert_at.get(key, 0.0)) < cooldown_sec:
        return
    _last_alert_at[key] = now
    try:
        await _bot.send_message(chat_id=ADMIN_ID, text=text, parse_mode="HTML")
    except Exception as e:
        logger.warning("Failed to send admin alert (%s): %s", key, e)


def notify_user_activity(
    user_id: int,
    username: Optional[str] = None,
    full_name: Optional[str] = None,
    source: str = "Чат бота",
    detail: str = "",
) -> None:
    """Шлёт админу уведомление с тегом пользователя при его активности (не чаще 1 раза в 30 мин на юзера)."""
    if not _bot or not ADMIN_ID or not user_id or user_id == ADMIN_ID:
        return

    safe_name = html.escape((full_name or "").strip())
    clean_username = (username or "").strip().lstrip("@")
    if clean_username:
        tag = f"@{html.escape(clean_username)}"
        who = f"{tag} ({safe_name})" if safe_name else tag
    else:
        label = safe_name or f"id {user_id}"
        who = f'<a href="tg://user?id={user_id}">{label}</a>'

    lines = [
        f"👤 <b>Активность в боте</b> ({html.escape(source)})",
        f"Пользователь: {who} · <code>{user_id}</code>",
    ]
    clean_detail = (detail or "").strip()
    if clean_detail:
        lines.append(f"Запрос: <code>{html.escape(clean_detail[:80])}</code>")

    msg = "\n".join(lines)
    key = f"user_activity:{user_id}"
    try:
        asyncio.create_task(send_admin_alert(key, msg, USER_ACTIVITY_ALERT_COOLDOWN_SEC))
    except RuntimeError:
        pass


def check_ytdlp_error_for_cookies(err_text: str) -> None:
    """Thread-safe проверка ошибки yt-dlp: шлёт алерт админу при протухших cookies или системном сбое yt-dlp."""
    if not err_text or not _bot or not ADMIN_ID or not _loop:
        return
    low = err_text.lower()
    snippet = html.escape(err_text.strip().splitlines()[0][:200])

    if any(marker in low for marker in _COOKIE_ERROR_MARKERS):
        msg = (
            "🍪 <b>Пора обновить cookies.txt!</b>\n\n"
            f"YouTube отклонил запрос <code>yt-dlp</code>:\n<code>{snippet}</code>"
        )
        try:
            _loop.call_soon_threadsafe(
                lambda: asyncio.create_task(send_admin_alert("yt_cookies", msg, COOKIE_ALERT_COOLDOWN_SEC))
            )
        except RuntimeError:
            pass
        return

    if any(marker in low for marker in _YTDLP_SYSTEM_ERROR_MARKERS):
        msg = (
            "⚠️ <b>Сбой загрузчика yt-dlp!</b>\n\n"
            f"Ошибка:\n<code>{snippet}</code>\n\n"
            "Проверь обновление <code>yt-dlp</code>, <code>yt-dlp-ejs</code> или <code>cookies.txt</code>."
        )
        try:
            _loop.call_soon_threadsafe(
                lambda: asyncio.create_task(send_admin_alert("ytdlp_error", msg, YTDLP_ERROR_ALERT_COOLDOWN_SEC))
            )
        except RuntimeError:
            pass


def notify_spotify_keys_failed(err_text: str) -> None:
    """Thread-safe алерт админу, если ключи Spotify API перестали действовать."""
    if not _bot or not ADMIN_ID or not _loop:
        return
    raw = (err_text or "unknown error").strip()
    snippet = html.escape((raw.splitlines()[0] if raw else "unknown error")[:200])
    msg = (
        "🔑 <b>Ключи Spotify API перестали работать!</b>\n\n"
        "Бот автоматически переключился на резервный режим (Embed + YouTube Music).\n"
        f"Ошибка:\n<code>{snippet}</code>"
    )
    try:
        _loop.call_soon_threadsafe(
            lambda: asyncio.create_task(send_admin_alert("spotify_keys", msg, SPOTIFY_KEY_ALERT_COOLDOWN_SEC))
        )
    except RuntimeError:
        pass


async def _watchdog_loop() -> None:
    await asyncio.sleep(30)  # Grace period после старта/деплоя
    fail_counts = {key: 0 for key, _, _ in WATCHED_SERVICES}
    is_down = {key: False for key, _, _ in WATCHED_SERVICES}

    timeout = aiohttp.ClientTimeout(total=4)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        while True:
            for key, label, url in WATCHED_SERVICES:
                ok = False
                err_detail = ""
                try:
                    async with session.get(url) as resp:
                        ok = resp.status == 200
                        if not ok:
                            err_detail = f"HTTP {resp.status}"
                except Exception as e:
                    err_detail = type(e).__name__

                if ok:
                    if is_down[key]:
                        is_down[key] = False
                        await send_admin_alert(
                            f"up:{key}",
                            f"✅ <b>{label}</b> снова в строю.",
                        )
                    fail_counts[key] = 0
                else:
                    fail_counts[key] += 1
                    if fail_counts[key] >= WATCHDOG_FAIL_THRESHOLD and not is_down[key]:
                        is_down[key] = True
                        await send_admin_alert(
                            f"down:{key}",
                            f"🚨 <b>{label} недоступен!</b>\n"
                            f"Проверка <code>{url}</code> не прошла {fail_counts[key]} раза подряд ({err_detail}).",
                        )
            await asyncio.sleep(WATCHDOG_INTERVAL_SEC)


def start_service_watchdog(bot: Bot) -> None:
    global _watchdog_task
    register_alerts(bot)
    if not ADMIN_ID:
        return
    if _watchdog_task is None or _watchdog_task.done():
        _watchdog_task = asyncio.create_task(_watchdog_loop())


async def stop_service_watchdog() -> None:
    global _watchdog_task
    if _watchdog_task and not _watchdog_task.done():
        _watchdog_task.cancel()
        try:
            await _watchdog_task
        except asyncio.CancelledError:
            pass
    _watchdog_task = None
