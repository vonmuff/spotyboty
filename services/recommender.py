"""
Локальный графовый рекомендательный движок SpotyBoty (без внешних LLM API).

Пайплайн:
1. Строит вкусовой профиль пользователя из `play_history` (с учётом давности и числа прослушиваний),
   а при нехватке истории — из последних треков `playlist`.
2. Параллельно (aiohttp + asyncio.gather) собирает граф похожих артистов и их топ-треков
   через открытый Deezer Public API (`/search/artist` -> `/artist/{id}/related` -> `/artist/{id}/top`).
3. Для режимов `chill` / `energy` / `discovery` дотягивает `bpm` и `release_date` с `/track/{id}`
   для топ-кандидатов.
4. Ранжирует кандидатов по пересечению графа (co-occurrence boost: артист, похожий сразу на
   несколько любимых артистов пользователя, получает высокий приоритет), отсекает уже
   скачанные треки и `blacklist.txt`, обеспечивает разнообразие (не более 2 треков одного артиста).
"""

import asyncio
from datetime import datetime, timezone
import logging
import math
import random
import re
import time
from typing import Optional

import aiohttp
import aiosqlite

from bot.config import DB_PATH
from services.cache import find_blacklisted_artist
from services.downloader import get_ytmusic_client

logger = logging.getLogger(__name__)

DEEZER_API_BASE = "https://api.deezer.com"
VALID_VIBES = ("for_you", "chill", "energy", "discovery")

# Кэш рекомендаций в памяти: (user_id, vibe) -> (expires_at_monotonic, list[dict])
_RECOMMEND_CACHE: dict[tuple[int, str], tuple[float, list[dict]]] = {}
_RECOMMEND_CACHE_TTL = 1800.0  # 30 минут
_RECOMMEND_CACHE_MAX_ENTRIES = 120

# История недавно показанных рекомендаций: user_id -> {track_id: shown_at_monotonic}
_RECENTLY_SHOWN: dict[int, dict[str, float]] = {}
_RECENTLY_SHOWN_TTL = 24 * 3600.0
_RECENTLY_SHOWN_MAX_PER_USER = 120
_RECENTLY_SHOWN_MAX_USERS = 200

# Счётчик обновлений (↻) на пользователя — для плавного включения 2-го хопа графа
_USER_REFRESH_DEPTH: dict[int, int] = {}

# Кэш соответствия имя артиста -> (deezer_artist_id, canonical_name)
_ARTIST_ID_CACHE: dict[str, tuple[float, Optional[tuple[int, str]]]] = {}
_ARTIST_CACHE_TTL = 24 * 3600.0

# Кэш соответствия (performer|title) -> ytmusic videoId для Track Radio
_YTM_VID_CACHE: dict[str, tuple[float, Optional[str]]] = {}

# Кэш топ-10 треков артиста: normalized_artist_name -> (expires_at, dict)
_ARTIST_TOP_CACHE: dict[str, tuple[float, dict]] = {}
_ARTIST_TOP_CACHE_TTL = 3600.0
_ARTIST_TOP_CACHE_MAX = 150

_PRIMARY_ARTIST_SPLIT_RE = re.compile(r"\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bx\b)\s*", re.I)
_NORM_RE = re.compile(r"[^\w\s]+", re.U)


def normalize_key(text: str) -> str:
    """Нормализует название/исполнителя для дедупликации."""
    cleaned = _NORM_RE.sub(" ", (text or "").lower())
    return re.sub(r"\s+", " ", cleaned).strip()


def extract_primary_artist(performer: str) -> str:
    """Выделяет основного исполнителя из строки вида 'Artist A, Artist B feat. C'."""
    raw = (performer or "").strip()
    if not raw:
        return ""
    part = _PRIMARY_ARTIST_SPLIT_RE.split(raw, maxsplit=1)[0].strip()
    return part or raw


def _format_duration(sec: int) -> str:
    sec = max(0, int(sec or 0))
    return f"{sec // 60}:{sec % 60:02d}"


def _parse_iso_age_days(iso_str: Optional[str], now_utc: datetime) -> float:
    if not iso_str:
        return 14.0
    try:
        dt = datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0.0, (now_utc - dt).total_seconds() / 86400.0)
    except Exception:
        return 14.0


async def _load_user_taste_profile(user_id: int) -> tuple[list[tuple[str, float]], list[tuple[str, str]], set[str]]:
    """
    Возвращает:
      - seed_pool: [(artist_name, weight), ...] (до 25 артистов)
      - seed_tracks: [(performer, title), ...] (до 15 любимых/свежих треков для YTMusic Track Radio)
      - owned_track_keys: set нормализованных ключей 'artist|title' всех треков в плейлисте пользователя
    """
    now_utc = datetime.now(timezone.utc)
    artist_weights: dict[str, float] = {}
    artist_display: dict[str, str] = {}
    track_weights: dict[str, float] = {}
    track_display: dict[str, tuple[str, str]] = {}
    owned_keys: set[str] = set()

    async with aiosqlite.connect(DB_PATH) as conn:
        await conn.execute("PRAGMA busy_timeout=5000")

        # 1. Все треки пользователя (для фильтрации дублей и фолбэка при пустой истории)
        async with conn.execute(
            "SELECT title, performer FROM playlist WHERE user_id = ? ORDER BY rowid DESC LIMIT 500",
            (user_id,),
        ) as cur:
            pl_rows = await cur.fetchall()

        for title, performer in pl_rows:
            p_norm = normalize_key(extract_primary_artist(performer or ""))
            t_norm = normalize_key(title or "")
            if p_norm and t_norm:
                owned_keys.add(f"{p_norm}|{t_norm}")
            if t_norm:
                owned_keys.add(f"*|{t_norm}")

        # 2. История прослушиваний с временным затуханием (half-life ~21 день)
        async with conn.execute(
            """
            SELECT title, performer, listened_sec, played_at
            FROM play_history
            WHERE user_id = ?
            ORDER BY id DESC
            LIMIT 300
            """,
            (user_id,),
        ) as cur:
            hist_rows = await cur.fetchall()

        for title, performer, listened_sec, played_at in hist_rows:
            primary = extract_primary_artist(performer or "")
            key = normalize_key(primary)
            if not key or key in ("spotify", "youtube", "youtube music", "deezer", "unknown"):
                continue
            if find_blacklisted_artist(primary):
                continue
            age_days = _parse_iso_age_days(played_at, now_utc)
            recency = math.exp(-age_days / 30.0)
            dur_factor = min(1.5, max(0.5, (listened_sec or 60) / 120.0))
            w_inc = recency * dur_factor
            artist_weights[key] = artist_weights.get(key, 0.0) + w_inc
            artist_display.setdefault(key, primary)

            clean_title = (title or "").strip()
            t_key = f"{key}|{normalize_key(clean_title)}"
            if clean_title:
                track_weights[t_key] = track_weights.get(t_key, 0.0) + w_inc
                track_display.setdefault(t_key, (primary, clean_title))

        # 3. Если в истории меньше 12 артистов — дополняем артистами и треками из библиотеки пользователя
        if len(artist_weights) < 12 or len(track_weights) < 6:
            for idx, (title, performer) in enumerate(pl_rows[:120]):
                primary = extract_primary_artist(performer or "")
                key = normalize_key(primary)
                if not key or key in ("spotify", "youtube", "youtube music", "deezer", "unknown"):
                    continue
                if find_blacklisted_artist(primary):
                    continue
                weight = 0.65 * math.exp(-idx / 45.0)
                if len(artist_weights) < 12:
                    artist_weights[key] = artist_weights.get(key, 0.0) + weight
                    artist_display.setdefault(key, primary)
                clean_title = (title or "").strip()
                if clean_title and len(track_weights) < 15:
                    t_key = f"{key}|{normalize_key(clean_title)}"
                    track_weights[t_key] = track_weights.get(t_key, 0.0) + weight
                    track_display.setdefault(t_key, (primary, clean_title))

    ranked = sorted(artist_weights.items(), key=lambda kv: kv[1], reverse=True)
    seed_pool = [(artist_display[k], w) for k, w in ranked[:25]]

    ranked_tracks = sorted(track_weights.items(), key=lambda kv: kv[1], reverse=True)
    seed_tracks = [track_display[k] for k, _w in ranked_tracks[:15]]
    return seed_pool, seed_tracks, owned_keys


def sample_seed_artists(
    seed_pool: list[tuple[str, float]],
    k: int = 6,
    diversify: bool = False,
    rng: Optional[random.Random] = None,
) -> list[tuple[str, float]]:
    """
    Взвешенная выборка сидов без повторов из широкого профиля пользователя (до 25 артистов).
    - diversify=False: закрепляет топ-2..3 любимых артистов + добирает остальных взвешенно.
    - diversify=True (при нажатии ↻): сэмплирует всех k со сглаженными весами (w^0.65).
    """
    if len(seed_pool) <= k:
        return list(seed_pool)

    r = rng or random.Random()
    selected: list[tuple[str, float]] = []
    remaining = list(seed_pool)

    if not diversify:
        pinned = min(3, k, len(remaining))
        selected.extend(remaining[:pinned])
        remaining = remaining[pinned:]

    power = 0.65 if diversify else 0.85
    while len(selected) < k and remaining:
        weights = [max(0.05, w) ** power for _, w in remaining]
        total = sum(weights)
        pick = r.uniform(0.0, total)
        acc = 0.0
        chosen_idx = 0
        for idx, wt in enumerate(weights):
            acc += wt
            if acc >= pick:
                chosen_idx = idx
                break
        selected.append(remaining.pop(chosen_idx))

    return selected


def _get_recently_shown_ids(user_id: int) -> set[str]:
    now = time.monotonic()
    bucket = _RECENTLY_SHOWN.get(user_id)
    if not bucket:
        return set()
    expired = [tid for tid, ts in bucket.items() if now - ts > _RECENTLY_SHOWN_TTL]
    for tid in expired:
        bucket.pop(tid, None)
    return set(bucket.keys())


def _mark_recently_shown(user_id: int, items: list[dict]) -> None:
    if not items:
        return
    now = time.monotonic()
    if len(_RECENTLY_SHOWN) >= _RECENTLY_SHOWN_MAX_USERS and user_id not in _RECENTLY_SHOWN:
        _RECENTLY_SHOWN.clear()
    bucket = _RECENTLY_SHOWN.setdefault(user_id, {})
    for item in items:
        tid = str(item.get("id") or "")
        if tid:
            bucket[tid] = now
    if len(bucket) > _RECENTLY_SHOWN_MAX_PER_USER:
        oldest = sorted(bucket.items(), key=lambda kv: kv[1])[: len(bucket) - _RECENTLY_SHOWN_MAX_PER_USER]
        for tid, _ in oldest:
            bucket.pop(tid, None)


async def _deezer_get_json(session: aiohttp.ClientSession, path: str, params: Optional[dict] = None) -> Optional[dict]:
    try:
        async with session.get(f"{DEEZER_API_BASE}{path}", params=params) as resp:
            if resp.status != 200:
                return None
            data = await resp.json(content_type=None)
            if not isinstance(data, dict) or data.get("error"):
                return None
            return data
    except Exception as e:
        logger.debug("Deezer GET %s error: %s", path, e)
        return None


async def _resolve_deezer_artist_id(
    session: aiohttp.ClientSession,
    artist_name: str,
) -> Optional[tuple[int, str]]:
    key = normalize_key(artist_name)
    now = time.monotonic()
    cached = _ARTIST_ID_CACHE.get(key)
    if cached and cached[0] > now:
        return cached[1]

    data = await _deezer_get_json(session, "/search/artist", {"q": artist_name, "limit": 3})
    result: Optional[tuple[int, str]] = None
    if data:
        items = data.get("data") or []
        for item in items:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            cand_name = (item.get("name") or "").strip()
            if normalize_key(cand_name) == key:
                result = (int(item["id"]), cand_name)
                break
        if result is None and items and isinstance(items[0], dict) and items[0].get("id"):
            result = (int(items[0]["id"]), (items[0].get("name") or artist_name).strip())

    if len(_ARTIST_ID_CACHE) > 500:
        _ARTIST_ID_CACHE.clear()
    _ARTIST_ID_CACHE[key] = (now + _ARTIST_CACHE_TTL, result)
    return result


async def _fetch_related_artists(
    session: aiohttp.ClientSession,
    artist_id: int,
    limit: int = 8,
) -> list[dict]:
    data = await _deezer_get_json(session, f"/artist/{artist_id}/related", {"limit": limit})
    if not data:
        return []
    return [a for a in (data.get("data") or []) if isinstance(a, dict) and a.get("id")]


async def _fetch_artist_top_tracks(
    session: aiohttp.ClientSession,
    artist_id: int,
    limit: int = 6,
) -> list[dict]:
    data = await _deezer_get_json(session, f"/artist/{artist_id}/top", {"limit": limit})
    if not data:
        return []
    return [t for t in (data.get("data") or []) if isinstance(t, dict) and t.get("id")]


async def _enrich_track_audio_features(
    session: aiohttp.ClientSession,
    track_id: int,
) -> tuple[float, str, Optional[str]]:
    """Возвращает (bpm, release_date, isrc) с /track/{id}."""
    data = await _deezer_get_json(session, f"/track/{track_id}")
    if not data:
        return 0.0, "", None
    bpm = float(data.get("bpm") or 0.0)
    release_date = str(data.get("release_date") or "")
    isrc = data.get("isrc")
    return bpm, release_date, isrc


def _score_candidate(
    base_graph_score: float,
    vibe: str,
    bpm: float,
    rank: int,
    release_date: str,
    jitter: float,
) -> float:
    """Считает итоговый балл кандидата с учётом выбранного настроения (vibe)."""
    score = base_graph_score
    pop_norm = min(1.0, math.log10(max(10, rank)) / 6.0) if rank > 0 else 0.5

    if vibe == "for_you":
        score += pop_norm * 1.4
    elif vibe == "chill":
        if bpm > 0:
            if 60 <= bpm <= 108:
                score += 3.2
            elif bpm <= 116:
                score += 1.0
            else:
                score -= 2.2
        score += pop_norm * 0.6
    elif vibe == "energy":
        if bpm > 0:
            if bpm >= 118:
                score += 3.4
            elif bpm >= 110:
                score += 1.0
            else:
                score -= 2.2
        score += pop_norm * 0.8
    elif vibe == "discovery":
        # Меньше мейнстрима + бонус за свежие релизы
        score += (1.0 - pop_norm) * 2.2
        if release_date:
            try:
                year = int(release_date[:4])
                cur_year = datetime.now(timezone.utc).year
                if year >= cur_year - 1:
                    score += 1.8
                elif year >= cur_year - 3:
                    score += 0.8
            except ValueError:
                pass

    return score + jitter


def _parse_ytm_length_sec(length_str: Optional[str]) -> int:
    if not length_str:
        return 0
    parts = str(length_str).strip().split(":")
    try:
        nums = [int(p) for p in parts]
        if len(nums) == 2:
            return nums[0] * 60 + nums[1]
        if len(nums) == 3:
            return nums[0] * 3600 + nums[1] * 60 + nums[2]
    except ValueError:
        return 0
    return 0


def _fetch_ytmusic_radio_candidates_sync(seed_tracks: list[tuple[str, str]], per_seed: int = 12) -> list[dict]:
    """
    Второй источник рекомендаций: YouTube Music Track Radio (`get_watch_playlist`).
    Ловит вайб конкретного трека, а не только артиста. Выполняется в отдельном потоке параллельно с Deezer.
    """
    if not seed_tracks:
        return []
    try:
        ytm = get_ytmusic_client()
    except Exception as e:
        logger.debug("YTMusic client init failed for radio: %s", e)
        return []

    now = time.monotonic()
    candidates: list[dict] = []

    for performer, title in seed_tracks:
        cache_k = f"{normalize_key(performer)}|{normalize_key(title)}"
        cached = _YTM_VID_CACHE.get(cache_k)
        vid: Optional[str] = None
        if cached and cached[0] > now:
            vid = cached[1]
        else:
            try:
                found = ytm.search(f"{performer} {title}", filter="songs", limit=1)
                if found and isinstance(found[0], dict):
                    vid = found[0].get("videoId")
            except Exception as e:
                logger.debug("YTMusic radio seed search failed (%s - %s): %s", performer, title, e)
            if len(_YTM_VID_CACHE) > 500:
                _YTM_VID_CACHE.clear()
            _YTM_VID_CACHE[cache_k] = (now + _ARTIST_CACHE_TTL, vid)

        if not vid:
            continue

        try:
            watch = ytm.get_watch_playlist(videoId=vid, limit=per_seed + 4, radio=True)
        except Exception as e:
            logger.debug("YTMusic get_watch_playlist failed (%s): %s", vid, e)
            continue

        tracks = (watch or {}).get("tracks") or []
        for pos, t in enumerate(tracks[1 : per_seed + 1]):
            if not isinstance(t, dict):
                continue
            t_vid = t.get("videoId")
            t_title = (t.get("title") or "").strip()
            artists = ", ".join(
                a.get("name", "").strip()
                for a in (t.get("artists") or [])
                if isinstance(a, dict) and a.get("name")
            )
            if not t_vid or not t_title or not artists:
                continue
            if find_blacklisted_artist(artists):
                continue

            thumbs = t.get("thumbnail") or []
            cover_url = thumbs[-1].get("url", "") if isinstance(thumbs, list) and thumbs else ""
            thumb_url = thumbs[0].get("url", cover_url) if isinstance(thumbs, list) and thumbs else cover_url
            dur_sec = _parse_ytm_length_sec(t.get("length"))

            candidates.append({
                "id": f"yt_{t_vid}",
                "url": f"https://www.youtube.com/watch?v={t_vid}",
                "source": "youtube",
                "title": t_title,
                "performer": artists,
                "duration_sec": dur_sec,
                "duration": _format_duration(dur_sec) if dur_sec else (t.get("length") or ""),
                "cover_url": cover_url,
                "thumb_url": thumb_url,
                "album": (t.get("album") or {}).get("name") if isinstance(t.get("album"), dict) else None,
                "isrc": None,
                "rank": 450000,
                "bpm": 0.0,
                "release_date": "",
                "graph_score": 4.2 * (1.0 - pos * 0.04),
                "seed_sources": [f"«{title}»"],
                "radio_origin": True,
            })

    return candidates


def _build_reason(
    seed_sources: list[str],
    vibe: str,
    bpm: float,
    release_date: str,
    is_radio: bool = False,
) -> str:
    unique_seeds = []
    for s in seed_sources:
        if s not in unique_seeds:
            unique_seeds.append(s)
    seeds_str = ", ".join(unique_seeds[:2])

    if is_radio and seeds_str:
        return f"Track radio · like {seeds_str}"
    if vibe == "energy" and bpm >= 115:
        return f"{int(round(bpm))} BPM · similar to {seeds_str}" if seeds_str else f"High energy · {int(round(bpm))} BPM"
    if vibe == "chill" and 55 <= bpm <= 112:
        return f"Chill {int(round(bpm))} BPM · like {seeds_str}" if seeds_str else f"Chill · {int(round(bpm))} BPM"
    if vibe == "discovery" and release_date and len(release_date) >= 4:
        return f"{release_date[:4]} find · like {seeds_str}" if seeds_str else f"Fresh find · {release_date[:4]}"
    if len(unique_seeds) >= 2:
        return f"Matches {unique_seeds[0]} & {unique_seeds[1]}"
    if seeds_str:
        return f"Similar to {seeds_str}"
    return "Recommended for you"


def rank_and_select_candidates(
    candidates: list[dict],
    owned_keys: set[str],
    vibe: str = "for_you",
    limit: int = 10,
    max_per_artist: int = 2,
    exclude_ids: Optional[set[str]] = None,
    jitter_scale: float = 0.45,
    rng: Optional[random.Random] = None,
) -> list[dict]:
    """
    Чистая функция ранжирования и фильтрации (удобно покрывать юнит-тестами).
    Убирает дубли из библиотеки, блэклист, недавно показанные `exclude_ids`,
    ограничивает повторы артистов и формирует `reason`.
    """
    r = rng or random.Random()
    excluded = exclude_ids or set()
    seen_ids: set[str] = set()
    seen_title_keys: set[str] = set()
    scored: list[tuple[float, dict]] = []

    for c in candidates:
        tid = str(c.get("id") or "")
        title = (c.get("title") or "").strip()
        performer = (c.get("performer") or "").strip()
        if not tid or not title or not performer:
            continue
        if tid in seen_ids or tid in excluded:
            continue
        if find_blacklisted_artist(performer):
            continue

        p_norm = normalize_key(extract_primary_artist(performer))
        t_norm = normalize_key(title)
        pair_key = f"{p_norm}|{t_norm}"
        if pair_key in owned_keys or f"*|{t_norm}" in owned_keys or pair_key in seen_title_keys:
            continue

        seen_ids.add(tid)
        seen_title_keys.add(pair_key)

        bpm = float(c.get("bpm") or 0.0)
        rank = int(c.get("rank") or 0)
        release_date = str(c.get("release_date") or "")
        seed_sources = list(c.get("seed_sources") or [])
        base_score = float(c.get("graph_score") or 1.0)

        final_score = _score_candidate(
            base_graph_score=base_score,
            vibe=vibe,
            bpm=bpm,
            rank=rank,
            release_date=release_date,
            jitter=r.uniform(0.0, max(0.0, jitter_scale)),
        )
        out = dict(c)
        out["score"] = round(final_score, 3)
        out["reason"] = _build_reason(
            seed_sources,
            vibe,
            bpm,
            release_date,
            is_radio=bool(c.get("radio_origin")),
        )
        scored.append((final_score, out))

    scored.sort(key=lambda pair: pair[0], reverse=True)

    selected: list[dict] = []
    artist_counts: dict[str, int] = {}
    for _score, item in scored:
        a_key = normalize_key(extract_primary_artist(item["performer"]))
        if artist_counts.get(a_key, 0) >= max_per_artist:
            continue
        artist_counts[a_key] = artist_counts.get(a_key, 0) + 1
        selected.append(item)
        if len(selected) >= limit:
            break

    return selected


async def get_recommendations_for_user(
    user_id: int,
    vibe: str = "for_you",
    limit: int = 10,
    refresh: bool = False,
) -> dict:
    """
    Главная точка входа рекомендательного движка.
    Возвращает:
      {
        "vibe": str,
        "seed_artists": [str, ...],
        "items": [ {id, url, source, title, performer, duration, duration_sec, cover_url, thumb_url, album, isrc, reason}, ... ],
        "cached": bool,
      }
    """
    if vibe not in VALID_VIBES:
        vibe = "for_you"

    cache_key = (user_id, vibe)
    now = time.monotonic()
    if not refresh:
        cached = _RECOMMEND_CACHE.get(cache_key)
        if cached and cached[0] > now:
            return {
                "vibe": vibe,
                "items": cached[1][:limit],
                "cached": True,
            }

    seed_pool, seed_tracks_pool, owned_keys = await _load_user_taste_profile(user_id)
    if not seed_pool:
        return {
            "vibe": vibe,
            "seed_artists": [],
            "items": [],
            "cached": False,
        }

    seed_artists = sample_seed_artists(seed_pool, k=6, diversify=refresh)
    recently_shown = _get_recently_shown_ids(user_id)

    if refresh:
        refresh_depth = (_USER_REFRESH_DEPTH.get(user_id, 0) + 1) % 6
        _USER_REFRESH_DEPTH[user_id] = refresh_depth
    else:
        refresh_depth = _USER_REFRESH_DEPTH.get(user_id, 0)

    # Запускаем YTMusic Track Radio параллельно с Deezer Graph (1-2 случайных трека из профиля)
    radio_seeds: list[tuple[str, str]] = []
    if seed_tracks_pool:
        radio_pool = seed_tracks_pool if refresh else seed_tracks_pool[:6]
        radio_seeds = random.sample(radio_pool, k=min(2, len(radio_pool)))
    ytm_radio_task = asyncio.create_task(
        asyncio.wait_for(asyncio.to_thread(_fetch_ytmusic_radio_candidates_sync, radio_seeds, 10), timeout=5.5)
    ) if radio_seeds else None

    raw_candidates: list[dict] = []
    valid_seeds: list[tuple[int, str, float]] = []

    timeout = aiohttp.ClientTimeout(total=10, connect=4)
    connector = aiohttp.TCPConnector(limit=12)
    async with aiohttp.ClientSession(timeout=timeout, connector=connector) as session:
        # 1. Находим Deezer Artist ID для seed-артистов параллельно
        resolved = await asyncio.gather(
            *(_resolve_deezer_artist_id(session, name) for name, _w in seed_artists),
            return_exceptions=True,
        )

        seed_artist_ids: set[int] = set()
        for (orig_name, weight), res in zip(seed_artists, resolved):
            if isinstance(res, tuple) and res[0]:
                aid, canonical = res
                if aid not in seed_artist_ids:
                    seed_artist_ids.add(aid)
                    valid_seeds.append((aid, canonical or orig_name, weight))

        if valid_seeds:
            # 2. Собираем related-артистов (1-й хоп) параллельно
            related_lists = await asyncio.gather(
                *(_fetch_related_artists(session, aid, limit=8) for aid, _name, _w in valid_seeds),
                return_exceptions=True,
            )

            # Считаем графовый вес каждого похожего артиста (co-occurrence boost!)
            related_graph: dict[int, dict] = {}
            for (_seed_aid, seed_name, seed_w), rel_list in zip(valid_seeds, related_lists):
                if not isinstance(rel_list, list):
                    continue
                for pos, rel in enumerate(rel_list):
                    rid = int(rel["id"])
                    rname = (rel.get("name") or "").strip()
                    if not rname or find_blacklisted_artist(rname):
                        continue
                    if rid in seed_artist_ids:
                        continue
                    pos_decay = 1.0 / (1.0 + pos * 0.25)
                    contrib = math.log1p(seed_w) * pos_decay
                    entry = related_graph.get(rid)
                    if entry is None:
                        related_graph[rid] = {
                            "id": rid,
                            "name": rname,
                            "score": contrib,
                            "seeds": [seed_name],
                            "hop": 1,
                        }
                    else:
                        entry["score"] += contrib + 1.6  # co-occurrence bonus!
                        if seed_name not in entry["seeds"]:
                            entry["seeds"].append(seed_name)

            ranked_rel = sorted(related_graph.values(), key=lambda x: x["score"], reverse=True)

            # 2b. Расширение до 2-го хопа графа (похожие на похожих) при повторных ↻ или в режиме discovery/Fresh
            want_second_hop = (vibe == "discovery") or (refresh and refresh_depth >= 1)
            if want_second_hop and ranked_rel:
                hop1_bridges = random.sample(ranked_rel[:10], k=min(3, len(ranked_rel[:10])))
                hop2_lists = await asyncio.gather(
                    *(_fetch_related_artists(session, b["id"], limit=6) for b in hop1_bridges),
                    return_exceptions=True,
                )
                for bridge, h2_list in zip(hop1_bridges, hop2_lists):
                    if not isinstance(h2_list, list):
                        continue
                    for pos, rel in enumerate(h2_list):
                        rid = int(rel["id"])
                        rname = (rel.get("name") or "").strip()
                        if not rname or rid in seed_artist_ids or rid in related_graph:
                            continue
                        if find_blacklisted_artist(rname):
                            continue
                        h2_score = bridge["score"] * 0.72 * (1.0 / (1.0 + pos * 0.22))
                        related_graph[rid] = {
                            "id": rid,
                            "name": rname,
                            "score": h2_score,
                            "seeds": [bridge["name"]],
                            "hop": 2,
                        }
                ranked_rel = sorted(related_graph.values(), key=lambda x: x["score"], reverse=True)

            # Берём 10 похожих артистов: при refresh перемешиваем внутри топ-26 (включая 2-й хоп)
            if refresh and len(ranked_rel) > 10:
                rel_pool = ranked_rel[:26]
                sampled_rel: list[dict] = []
                while len(sampled_rel) < 10 and rel_pool:
                    wts = [max(0.1, x["score"]) ** 0.7 for x in rel_pool]
                    pick = random.uniform(0.0, sum(wts))
                    acc = 0.0
                    c_idx = 0
                    for idx_r, wt in enumerate(wts):
                        acc += wt
                        if acc >= pick:
                            c_idx = idx_r
                            break
                    sampled_rel.append(rel_pool.pop(c_idx))
                target_artists = sampled_rel
            elif vibe == "discovery" and len(ranked_rel) > 10:
                hop2_only = [a for a in ranked_rel if a.get("hop") == 2]
                target_artists = (hop2_only[:6] + ranked_rel[3:10])[:10]
            else:
                target_artists = ranked_rel[:10]

            if target_artists:
                # 3. Параллельно забираем до 15 топ-треков у каждого похожего артиста
                top_lists = await asyncio.gather(
                    *(_fetch_artist_top_tracks(session, a["id"], limit=15) for a in target_artists),
                    return_exceptions=True,
                )

                for artist_info, tracks in zip(target_artists, top_lists):
                    if not isinstance(tracks, list):
                        continue
                    for t_idx, t in enumerate(tracks):
                        tid = t.get("id")
                        if not tid:
                            continue
                        album = t.get("album") or {}
                        dur_sec = int(t.get("duration") or 0)
                        cover_url = (
                            album.get("cover_xl")
                            or album.get("cover_big")
                            or album.get("cover_medium")
                            or album.get("cover")
                            or ""
                        )
                        thumb_url = album.get("cover_medium") or album.get("cover_big") or cover_url
                        raw_candidates.append({
                            "id": str(tid),
                            "url": f"https://www.deezer.com/track/{tid}",
                            "source": "deezer",
                            "title": (t.get("title") or t.get("title_short") or "Untitled").strip(),
                            "performer": ((t.get("artist") or {}).get("name") or artist_info["name"]).strip(),
                            "duration_sec": dur_sec,
                            "duration": _format_duration(dur_sec),
                            "cover_url": cover_url,
                            "thumb_url": thumb_url,
                            "album": (album.get("title") or "").strip() or None,
                            "isrc": t.get("isrc"),
                            "rank": int(t.get("rank") or 0),
                            "bpm": 0.0,
                            "release_date": "",
                            "graph_score": artist_info["score"] * (1.0 - t_idx * 0.08),
                            "seed_sources": artist_info["seeds"],
                        })

                # 4. Для chill / energy / discovery дотягиваем BPM и release_date у топ-18 ещё не показанных кандидатов
                if vibe in ("chill", "energy", "discovery") and raw_candidates:
                    fresh_pool = [c for c in raw_candidates if str(c["id"]) not in recently_shown]
                    pool_for_bpm = fresh_pool if len(fresh_pool) >= 8 else raw_candidates
                    prelim = sorted(pool_for_bpm, key=lambda x: x["graph_score"], reverse=True)[:18]
                    details = await asyncio.gather(
                        *(_enrich_track_audio_features(session, int(c["id"])) for c in prelim),
                        return_exceptions=True,
                    )
                    for cand, det in zip(prelim, details):
                        if isinstance(det, tuple):
                            cand["bpm"], cand["release_date"], isrc = det
                            if isrc and not cand.get("isrc"):
                                cand["isrc"] = isrc

    # Подмешиваем результаты YouTube Music Track Radio (если успели прийти за таймаут)
    if ytm_radio_task is not None:
        try:
            ytm_items = await ytm_radio_task
            if isinstance(ytm_items, list) and ytm_items:
                raw_candidates.extend(ytm_items)
        except Exception as e:
            logger.debug("YTMusic radio gather skipped: %s", e)

    jitter_scale = 1.25 if refresh else 0.55
    items = rank_and_select_candidates(
        candidates=raw_candidates,
        owned_keys=owned_keys,
        vibe=vibe,
        limit=max(limit, 12),
        max_per_artist=2,
        exclude_ids=recently_shown,
        jitter_scale=jitter_scale,
    )

    # Если пул свежих треков исчерпан — мягко сбрасываем историю показа и делаем новый круг
    if len(items) < min(limit, 5) and recently_shown:
        _RECENTLY_SHOWN.pop(user_id, None)
        items = rank_and_select_candidates(
            candidates=raw_candidates,
            owned_keys=owned_keys,
            vibe=vibe,
            limit=max(limit, 12),
            max_per_artist=2,
            exclude_ids=None,
            jitter_scale=1.4,
        )

    _mark_recently_shown(user_id, items[:limit])

    if len(_RECOMMEND_CACHE) >= _RECOMMEND_CACHE_MAX_ENTRIES:
        _RECOMMEND_CACHE.clear()
    _RECOMMEND_CACHE[cache_key] = (now + _RECOMMEND_CACHE_TTL, items)

    return {
        "vibe": vibe,
        "seed_artists": [n for _, n, _ in valid_seeds],
        "items": items[:limit],
        "cached": False,
    }


async def get_artist_top_tracks(artist_name: str, limit: int = 10) -> dict:
    """
    Возвращает профиль артиста и топ-10 его самых популярных треков через Deezer Public API.
    """
    primary = extract_primary_artist(artist_name)
    key = normalize_key(primary)
    if not key or key in ("spotify", "youtube", "youtube music", "deezer", "unknown"):
        return {"artist": None, "items": []}

    if find_blacklisted_artist(primary):
        return {"artist": None, "items": [], "blocked": True}

    now = time.monotonic()
    cached = _ARTIST_TOP_CACHE.get(key)
    if cached and cached[0] > now:
        return cached[1]

    timeout = aiohttp.ClientTimeout(total=10, connect=4)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        search_data = await _deezer_get_json(session, "/search/artist", {"q": primary, "limit": 5})
        artist_obj = None
        if search_data:
            for cand in search_data.get("data") or []:
                if not isinstance(cand, dict) or not cand.get("id"):
                    continue
                if normalize_key(cand.get("name") or "") == key:
                    artist_obj = cand
                    break
            if artist_obj is None:
                items = [c for c in (search_data.get("data") or []) if isinstance(c, dict) and c.get("id")]
                if items:
                    artist_obj = items[0]

        if not artist_obj:
            return {"artist": None, "items": []}

        artist_id = int(artist_obj["id"])
        canonical_name = (artist_obj.get("name") or primary).strip()
        if find_blacklisted_artist(canonical_name):
            return {"artist": None, "items": [], "blocked": True}

        top_raw = await _fetch_artist_top_tracks(session, artist_id, limit=max(1, min(limit, 20)))

    tracks = []
    for t in top_raw:
        tid = t.get("id")
        if not tid:
            continue
        performer = ((t.get("artist") or {}).get("name") or canonical_name).strip()
        if find_blacklisted_artist(performer):
            continue
        album = t.get("album") or {}
        dur_sec = int(t.get("duration") or 0)
        cover_url = (
            album.get("cover_xl")
            or album.get("cover_big")
            or album.get("cover_medium")
            or album.get("cover")
            or ""
        )
        thumb_url = album.get("cover_medium") or album.get("cover_big") or cover_url
        tracks.append({
            "id": str(tid),
            "url": f"https://www.deezer.com/track/{tid}",
            "source": "deezer",
            "title": (t.get("title") or t.get("title_short") or "Untitled").strip(),
            "performer": performer,
            "duration_sec": dur_sec,
            "duration": _format_duration(dur_sec),
            "cover_url": cover_url,
            "thumb_url": thumb_url,
            "album": (album.get("title") or "").strip() or None,
            "isrc": t.get("isrc"),
        })

    result = {
        "artist": {
            "id": artist_id,
            "name": canonical_name,
            "picture": artist_obj.get("picture_medium") or artist_obj.get("picture_big") or artist_obj.get("picture") or "",
            "fans": int(artist_obj.get("nb_fan") or 0),
        },
        "items": tracks[:limit],
    }

    if len(_ARTIST_TOP_CACHE) >= _ARTIST_TOP_CACHE_MAX:
        _ARTIST_TOP_CACHE.clear()
    _ARTIST_TOP_CACHE[key] = (now + _ARTIST_TOP_CACHE_TTL, result)
    return result
