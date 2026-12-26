import asyncio
import hashlib
import io
import os
import re
import shutil
import sys
import threading
import unicodedata
from typing import Optional

import aiosqlite

try:
    from PIL import Image as PILImage
except ImportError:
    PILImage = None

from bot.config import (
    BASE_DIR,
    BLACKLIST_FILE,
    COOKIES_FILE,
    COVERS_DIR,
)

DOWNLOAD_SEMAPHORE = asyncio.Semaphore(2)

_blacklist_cache: tuple[Optional[float], Optional[tuple[Optional[re.Pattern], frozenset[str]]]] = (None, None)

_BLACKLIST_CHAR_TRANS = str.maketrans({
    "ё": "е",
    "’": "'",
    "‘": "'",
    "`": "'",
    "ʼ": "'",
    "´": "'",
    "ø": "o",
    "ł": "l",
    "đ": "d",
    "–": "-",
    "—": "-",
})

_ARTIST_TOKEN_SPLIT_RE = re.compile(
    r"(?:\s*(?:,|;|&|\+|\||\(|\[|\)|\])\s*|\s+[-/×]\s+|\s+(?:feat\.?|ft\.?|featuring|prod\.?(?:\s+by)?|with|vs\.?|x|и|при\s+уч\.?)\s+)",
    re.IGNORECASE,
)
_LEADING_ROLE_RE = re.compile(
    r"^(?:feat\.?|ft\.?|featuring|prod\.?(?:\s+by)?|with|при\s+уч\.?)\s+",
    re.IGNORECASE,
)


def _normalize_blacklist_text(text: str) -> str:
    """Нормализует текст для матчинга: lower, ё->е, апострофы, латинская диакритика."""
    if not text:
        return ""
    s = text.strip().lower().translate(_BLACKLIST_CHAR_TRANS)
    out = []
    for ch in s:
        if "a" <= ch <= "z" or "а" <= ch <= "я" or ch in "іїєґ0123456789":
            out.append(ch)
        else:
            decomp = unicodedata.normalize("NFKD", ch)
            if decomp and "a" <= decomp[0] <= "z":
                out.append(decomp[0])
            else:
                out.append(ch)
    return re.sub(r"\s+", " ", "".join(out)).strip()


def _split_artist_tokens(norm_text: str) -> list[str]:
    """Разбивает строку исполнителей/названия на отдельные токены для exact-матчинга."""
    tokens = [norm_text]
    for part in _ARTIST_TOKEN_SPLIT_RE.split(norm_text):
        cleaned = _LEADING_ROLE_RE.sub("", part.strip(" ._-")).strip()
        if cleaned and cleaned != norm_text:
            tokens.append(cleaned)
    return tokens


def _get_blacklist_data() -> Optional[tuple[Optional[re.Pattern], frozenset[str]]]:
    """Кэширует (regex, exact_set) блэклиста в памяти и обновляет только при изменении mtime файла."""
    global _blacklist_cache
    if not os.path.isfile(BLACKLIST_FILE):
        _blacklist_cache = (None, None)
        return None

    mtime = os.path.getmtime(BLACKLIST_FILE)
    cached_mtime, cached_data = _blacklist_cache
    if cached_mtime == mtime:
        return cached_data

    word_entries: set[str] = set()
    exact_entries: set[str] = set()

    with open(BLACKLIST_FILE, "r", encoding="utf-8") as f:
        for raw_line in f:
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("="):
                norm = _normalize_blacklist_text(line[1:])
                if len(norm) >= 2:
                    exact_entries.add(norm)
            else:
                norm = _normalize_blacklist_text(line)
                if len(norm) >= 2:
                    word_entries.add(norm)

    if not word_entries and not exact_entries:
        _blacklist_cache = (mtime, None)
        return None

    pattern: Optional[re.Pattern] = None
    if word_entries:
        sorted_entries = sorted(word_entries, key=len, reverse=True)
        joined = "|".join(re.escape(e) for e in sorted_entries)
        pattern = re.compile(
            rf"(?<![a-zа-яіїєґ0-9])(?:{joined})(?![a-zа-яіїєґ0-9])",
            re.IGNORECASE,
        )

    data = (pattern, frozenset(exact_entries))
    _blacklist_cache = (mtime, data)
    return data


def _get_blacklist_pattern() -> Optional[re.Pattern]:
    """Обратная совместимость: возвращает скомпилированный regex блэклиста."""
    data = _get_blacklist_data()
    return data[0] if data else None


def find_blacklisted_artist(artist_text: str) -> Optional[str]:
    """
    Проверяет строку исполнителя на наличие запрещенных артистов из blacklist.txt.
    Поддерживает:
    - обычные записи (полные совпадения слов/имён по границам слов),
    - записи с префиксом `=` (точное совпадение имени артиста целиком, для коротких/общих слов).
    """
    if not artist_text:
        return None

    data = _get_blacklist_data()
    if data is None:
        return None

    pattern, exact_set = data
    norm_text = _normalize_blacklist_text(artist_text)
    if not norm_text:
        return None

    if exact_set:
        for token in _split_artist_tokens(norm_text):
            if token in exact_set:
                return token

    if pattern is not None:
        match = pattern.search(norm_text)
        if match:
            return match.group(0)

    return None


COVER_MAX_DIM = 400
COVER_JPEG_QUALITY = 82
COVER_RECOMPRESS_THRESHOLD = 45_000  # 45 КБ — всё крупнее автоматически ужимаем до 400x400


def optimize_cover_bytes(raw_bytes: bytes, max_dim: int = COVER_MAX_DIM, quality: int = COVER_JPEG_QUALITY) -> bytes:
    """Сжимает обложку до max_dim×max_dim progressive JPEG (~15-25 КБ вместо 150-300 КБ)."""
    if not raw_bytes or PILImage is None:
        return raw_bytes
    try:
        with PILImage.open(io.BytesIO(raw_bytes)) as img:
            img_format = (img.format or "").upper()
            w, h = img.size
            if img_format == "JPEG" and w <= max_dim and h <= max_dim and len(raw_bytes) <= COVER_RECOMPRESS_THRESHOLD:
                return raw_bytes
            if img.mode != "RGB":
                img = img.convert("RGB")
            if w > max_dim or h > max_dim:
                resample = getattr(PILImage, "Resampling", PILImage).LANCZOS
                img.thumbnail((max_dim, max_dim), resample)
            out = io.BytesIO()
            img.save(out, format="JPEG", quality=quality, optimize=True, progressive=True)
            optimized = out.getvalue()
            if optimized and (len(optimized) < len(raw_bytes) or img_format != "JPEG" or w > max_dim or h > max_dim):
                return optimized
    except Exception:
        pass
    return raw_bytes


def write_optimized_cover(cover_path: str, raw_bytes: bytes) -> None:
    """Атомарно записывает оптимизированную обложку в кэш."""
    data = optimize_cover_bytes(raw_bytes)
    tmp_path = f"{cover_path}.tmp.{os.getpid()}.{threading.get_ident()}"
    try:
        with open(tmp_path, "wb") as f:
            f.write(data)
        os.replace(tmp_path, cover_path)
    except OSError:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise


def optimize_existing_cover_file(cover_path: str) -> None:
    """Однократно сжимает уже существующую тяжёлую обложку (>45 КБ) прямо на диске."""
    if PILImage is None:
        return
    tmp_path = f"{cover_path}.tmp.{os.getpid()}.{threading.get_ident()}"
    try:
        if os.path.getsize(cover_path) <= COVER_RECOMPRESS_THRESHOLD:
            return
        with open(cover_path, "rb") as f:
            raw = f.read()
        optimized = optimize_cover_bytes(raw)
        if optimized and len(optimized) < len(raw):
            with open(tmp_path, "wb") as f:
                f.write(optimized)
            os.replace(tmp_path, cover_path)
    except OSError:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def get_cover_path(file_id: str) -> str:
    safe_hash = hashlib.md5(file_id.encode("utf-8")).hexdigest()
    return os.path.join(COVERS_DIR, f"{safe_hash}.jpg")


def alias_cached_cover(src_file_id: str, dst_file_id: str) -> bool:
    """Копирует готовую обложку из src_file_id под dst_file_id (когда Telegram выдаёт новый file_id при отправке кэша)."""
    if not src_file_id or not dst_file_id or src_file_id == dst_file_id:
        return False
    os.makedirs(COVERS_DIR, exist_ok=True)
    dst_path = get_cover_path(dst_file_id)
    if os.path.isfile(dst_path) and os.path.getsize(dst_path) > 0:
        return True
    src_path = get_cover_path(src_file_id)
    if not os.path.isfile(src_path) or os.path.getsize(src_path) == 0:
        return False
    tmp_path = f"{dst_path}.tmp.{os.getpid()}.{threading.get_ident()}"
    try:
        shutil.copy2(src_path, tmp_path)
        os.replace(tmp_path, dst_path)
        return True
    except OSError:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        return False


def remove_cached_cover_thumbs(file_id: str) -> None:
    """Удаляет сгенерированные media_go миниатюры обложки (128/256 webp/jpg)."""
    if not file_id:
        return
    safe_hash = hashlib.md5(file_id.encode("utf-8")).hexdigest()
    thumbs_dir = os.path.join(COVERS_DIR, "thumbs")
    for size in (128, 256):
        for ext in ("webp", "jpg"):
            thumb_path = os.path.join(thumbs_dir, f"{safe_hash}_{size}.{ext}")
            if os.path.isfile(thumb_path):
                try:
                    os.unlink(thumb_path)
                except OSError:
                    pass


def remove_cached_cover(file_id: str) -> None:
    if not file_id:
        return
    safe_hash = hashlib.md5(file_id.encode("utf-8")).hexdigest()
    cover_path = os.path.join(COVERS_DIR, f"{safe_hash}.jpg")
    if os.path.isfile(cover_path):
        try:
            os.unlink(cover_path)
        except OSError:
            pass
    remove_cached_cover_thumbs(file_id)


async def find_cached_track(
    conn: aiosqlite.Connection,
    cache_key: str,
    raw_query: str,
    exact_only: bool = False,
) -> Optional[str]:
    """
    Ищет трек в локальной базе:
    1) Сначала по точному совпадению ключа (ссылка или текст запроса).
    2) Если exact_only=False и запрос текстовый (минимум 2 слова) — ищет по словам в title/performer.
    Для прямых ссылок (Spotify/YouTube/SoundCloud) всегда используется только точное совпадение URL.
    """
    async with conn.execute("SELECT file_id FROM tracks WHERE url = ?", (cache_key,)) as cur:
        row = await cur.fetchone()
        if row:
            return row[0]

    if exact_only or cache_key.startswith(("http://", "https://")):
        return None

    low_q = raw_query.lower()
    if any(domain in low_q for domain in ("spotify.com", "youtube.com", "youtu.be", "soundcloud.com")):
        return None

    words = [w for w in re.findall(r"[a-zа-яёіїєґ0-9]+", raw_query.lower()) if len(w) >= 2]
    if len(words) < 2:
        return None

    async with conn.execute(
        "SELECT file_id, title, performer, url FROM tracks WHERE title IS NOT NULL OR performer IS NOT NULL"
    ) as cur:
        rows = await cur.fetchall()

    best_file_id = None
    best_score = None

    for file_id, title, performer, url in rows:
        t_low = (title or "").lower()
        p_low = (performer or "").lower()
        u_low = (url or "").lower()
        combined = f"{p_low} {t_low}"
        full_haystack = f"{combined} {u_low}"

        if all(w in full_haystack for w in words):
            in_meta = all(w in combined for w in words)
            score = (0 if in_meta else 1, len(combined))
            if best_score is None or score < best_score:
                best_score = score
                best_file_id = file_id

    return best_file_id


def get_subprocess_env() -> dict:
    """Формирует окружение с правильным PATH без хардкода домашних путей."""
    env = os.environ.copy()
    candidates = [
        os.path.dirname(sys.executable),
        os.path.expanduser("~/.deno/bin"),
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
    ]
    current_parts = [p for p in env.get("PATH", "").split(":") if p]
    extra_paths = [p for p in candidates if os.path.isdir(p) and p not in current_parts]
    if extra_paths:
        env["PATH"] = ":".join(extra_paths + current_parts)
    return env


def get_cookies_path() -> Optional[str]:
    if os.path.isfile(COOKIES_FILE):
        return COOKIES_FILE
    fallback = os.path.join(BASE_DIR, "cookies.txt")
    return fallback if os.path.isfile(fallback) else None


def parse_filename_meta(file_path: str) -> tuple[str, str]:
    """Извлекает исполнителя и название из имени аудиофайла (Artist - Title.ext)."""
    base = os.path.splitext(os.path.basename(file_path))[0]
    if " - " in base:
        performer, title = base.split(" - ", 1)
        return title.strip(), performer.strip()
    return base.strip(), "Spotify"
