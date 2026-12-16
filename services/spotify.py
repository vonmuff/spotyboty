import json
import logging
import random
import re
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Optional

import aiohttp
import requests
import spotipy
from spotipy.oauth2 import SpotifyClientCredentials

from bot.config import SPOTIPY_CLIENT_ID, SPOTIPY_CLIENT_SECRET
from services.alerts import notify_spotify_keys_failed
from services.cache import find_blacklisted_artist

logger = logging.getLogger(__name__)

SPOTIFY_URL_RE = re.compile(
    r"(?:https?://)?open\.spotify\.com/(?:intl-[a-zA-Z0-9-]+/)?(?:user/[^/\s]+/)?(track|album|playlist)/([A-Za-z0-9]+)"
)
SHORT_SPOTIFY_URL_RE = re.compile(r"https?://(?:spotify\.link|spoti\.fi)/\S+")
YOUTUBE_URL_RE = re.compile(
    r"https?://(?:(?:www|m|music)\.)?(?:youtube\.com/(?:watch\?[^\s]*v=|shorts/)|youtu\.be/)([A-Za-z0-9_-]{11})"
)
SOUNDCLOUD_URL_RE = re.compile(r"https?://(?:(?:www|m)\.)?soundcloud\.com/([^\s?#/]+/[^\s?#/]+)")
SHORT_SOUNDCLOUD_URL_RE = re.compile(r"https?://on\.soundcloud\.com/\S+")
DEEZER_TRACK_URL_RE = re.compile(r"(?:https?://)?(?:www\.)?deezer\.com/(?:[a-z]{2}/)?track/(\d+)")

SEED_DISCOVERY_QUERIES = [
    "year:2026",
    "year:2025",
    "year:2024",
    "year:2023",
    "genre:pop",
    "genre:hip-hop",
    "genre:rock",
    "genre:electronic",
    "genre:dance",
    "genre:indie",
    "genre:r-n-b",
    "genre:latin",
    "genre:alt-rock",
    "genre:house",
    "genre:metal",
    "genre:jazz",
    "genre:soul",
    "genre:punk",
    "ukrainian hits",
    "top hits",
    "viral hits",
    "club hits",
    "workout hits",
    "chill hits",
]

_spotify_client: Optional[spotipy.Spotify] = None
_spotify_api_cooldown_until: float = 0.0
SPOTIFY_API_COOLDOWN_SEC = 300.0

# Keep-alive HTTP-сессия для Deezer Public API (убирает повторный TCP/TLS handshake ~300ms)
_deezer_http = requests.Session()
_deezer_http.headers.update({"Accept": "application/json"})


def _has_spotify_credentials() -> bool:
    return bool((SPOTIPY_CLIENT_ID or "").strip() and (SPOTIPY_CLIENT_SECRET or "").strip())


def is_spotify_api_available() -> bool:
    """Возвращает True, если ключи Spotify заданы и API не находится в паузе после ошибки авторизации."""
    if not _has_spotify_credentials():
        return False
    return time.monotonic() >= _spotify_api_cooldown_until


def _handle_spotify_api_error(err: Exception) -> bool:
    """
    Если ошибка похожа на недействительные/отозванные ключи Spotify API,
    включает паузу на 5 минут, чтобы запросы сразу шли в резервный режим (Embed + YouTube Music).
    Возвращает True, если ошибка авторизационная.
    """
    global _spotify_api_cooldown_until
    msg = str(err).lower()
    is_auth_err = any(
        token in msg
        for token in (
            "invalid_client",
            "invalid client",
            "client_id",
            "client_secret",
            "http status: 401",
            "401",
            "unauthorized",
            "access token",
            "spotifyoautherror",
            "premium",
        )
    )
    if is_auth_err:
        now = time.monotonic()
        if now >= _spotify_api_cooldown_until:
            logger.warning(
                "Spotify API credentials look invalid/unavailable (%s) — switching to Embed/YTMusic fallback for %ds",
                err,
                int(SPOTIFY_API_COOLDOWN_SEC),
            )
        _spotify_api_cooldown_until = now + SPOTIFY_API_COOLDOWN_SEC
        notify_spotify_keys_failed(str(err))
    return is_auth_err


def parse_spotify_url(text: str) -> Optional[tuple[str, str]]:
    """Извлекает (type, id) из любой ссылки open.spotify.com (включая /intl-xx/)."""
    match = SPOTIFY_URL_RE.search(text)
    if match:
        return match.group(1), match.group(2)
    return None


def parse_deezer_track_url(text: str) -> Optional[str]:
    """Извлекает track_id из ссылки deezer.com/track/<id>."""
    match = DEEZER_TRACK_URL_RE.search(text or "")
    return match.group(1) if match else None


def parse_external_media_url(text: str) -> Optional[tuple[str, str]]:
    """Распознаёт и нормализует ссылки YouTube / YouTube Music / SoundCloud."""
    yt_match = YOUTUBE_URL_RE.search(text)
    if yt_match:
        video_id = yt_match.group(1)
        return "youtube", f"https://www.youtube.com/watch?v={video_id}"

    sc_match = SOUNDCLOUD_URL_RE.search(text)
    if sc_match:
        path = sc_match.group(1).rstrip("/")
        return "soundcloud", f"https://soundcloud.com/{path}"

    return None


async def resolve_short_url(url: str) -> str:
    """Разворачивает короткие ссылки (spotify.link / spoti.fi / on.soundcloud.com) по редиректу."""
    try:
        timeout = aiohttp.ClientTimeout(total=8)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.get(url, allow_redirects=True) as resp:
                return str(resp.url)
    except Exception as e:
        logger.warning("Short link resolve error: %s", e)
        return url


async def normalize_query(raw_query: str) -> str:
    """Нормализует ссылки Spotify, YouTube / YT Music и SoundCloud в канонический вид."""
    query = raw_query.strip()

    short_sp = SHORT_SPOTIFY_URL_RE.search(query)
    if short_sp:
        resolved = await resolve_short_url(short_sp.group(0))
        parsed = parse_spotify_url(resolved)
        if parsed:
            return f"https://open.spotify.com/{parsed[0]}/{parsed[1]}"
        return resolved.split("?")[0].strip()

    short_sc = SHORT_SOUNDCLOUD_URL_RE.search(query)
    if short_sc:
        resolved = await resolve_short_url(short_sc.group(0))
        ext_media = parse_external_media_url(resolved)
        if ext_media:
            return ext_media[1]
        return resolved.split("?")[0].strip()

    parsed = parse_spotify_url(query)
    if parsed:
        return f"https://open.spotify.com/{parsed[0]}/{parsed[1]}"

    ext_media = parse_external_media_url(query)
    if ext_media:
        return ext_media[1]

    if "open.spotify.com/" in query:
        return query.split("?")[0].strip()

    return query


def get_spotify_client() -> spotipy.Spotify:
    """Инициализирует официальный клиент Spotipy для мгновенного получения метаданных и поиска."""
    global _spotify_client
    if _spotify_client is None:
        client_id = SPOTIPY_CLIENT_ID.strip() if SPOTIPY_CLIENT_ID else ""
        client_secret = SPOTIPY_CLIENT_SECRET.strip() if SPOTIPY_CLIENT_SECRET else ""
        auth_manager = SpotifyClientCredentials(
            client_id=client_id,
            client_secret=client_secret,
        )
        _spotify_client = spotipy.Spotify(auth_manager=auth_manager, requests_timeout=10)
    return _spotify_client


def extract_spotify_covers(item: dict) -> tuple[Optional[str], Optional[str]]:
    """Возвращает (cover_url для WebApp 640px, thumb_url для Telegram ~300px)."""
    images = (item.get("album") or {}).get("images") or []
    if not images:
        return None, None
    cover_url = images[0].get("url")
    thumb_url = images[1].get("url") if len(images) > 1 else cover_url
    return cover_url, thumb_url


def search_spotify_sync(query: str, limit: int = 5, offset: int = 0) -> list[dict]:
    """Синхронный поиск треков в Spotify API с поддержкой пагинации (вызывается через asyncio.to_thread)."""
    if not is_spotify_api_available():
        return []
    try:
        sp = get_spotify_client()
        results = sp.search(q=query, limit=limit, offset=offset, type="track")
    except Exception as e:
        _handle_spotify_api_error(e)
        raise
    items = results.get("tracks", {}).get("items", [])
    tracks = []
    for item in items:
        track_id = item.get("id")
        if not track_id:
            continue
        title = item.get("name", "Без названия")
        artists = ", ".join(a.get("name", "") for a in item.get("artists", []) if a.get("name"))
        duration_ms = item.get("duration_ms", 0)
        total_sec = duration_ms // 1000
        duration_str = f"{total_sec // 60}:{total_sec % 60:02d}"
        cover_url, thumb_url = extract_spotify_covers(item)
        tracks.append({
            "id": track_id,
            "url": f"https://open.spotify.com/track/{track_id}",
            "title": title,
            "performer": artists or "Spotify",
            "duration": duration_str,
            "duration_sec": total_sec,
            "cover_url": cover_url,
            "thumb_url": thumb_url,
            "isrc": (item.get("external_ids") or {}).get("isrc"),
            "album": (item.get("album") or {}).get("name"),
        })
    return tracks


def _format_deezer_track(item: dict) -> Optional[dict]:
    """Преобразует объект трека Deezer Public API в единый формат метаданных SpotyBoty."""
    track_id = item.get("id")
    if not track_id:
        return None
    title = (item.get("title") or item.get("title_short") or "Без названия").strip()
    contributors = item.get("contributors") or []
    artists = ", ".join(
        c.get("name", "").strip()
        for c in contributors
        if isinstance(c, dict) and c.get("name")
    )
    if not artists:
        artists = ((item.get("artist") or {}).get("name") or "").strip()
    total_sec = int(item.get("duration") or 0)
    duration_str = f"{total_sec // 60}:{total_sec % 60:02d}"
    album = item.get("album") or {}
    cover_url = (
        album.get("cover_xl")
        or album.get("cover_big")
        or album.get("cover_medium")
        or album.get("cover")
    )
    thumb_url = album.get("cover_medium") or album.get("cover_big") or cover_url
    return {
        "id": str(track_id),
        "url": f"https://www.deezer.com/track/{track_id}",
        "source": "deezer",
        "title": title,
        "performer": artists or "Deezer",
        "duration": duration_str,
        "duration_sec": total_sec,
        "cover_url": cover_url,
        "thumb_url": thumb_url,
        "isrc": item.get("isrc"),
        "album": (album.get("title") or "").strip() or None,
    }


def search_deezer_sync(query: str, limit: int = 5, offset: int = 0) -> list[dict]:
    """
    Публичный поиск треков в Deezer API (без ключей и OAuth).
    Используется как прослойка чистых метаданных перед YouTube Music при недоступности Spotify API.
    """
    q = (query or "").strip()
    if not q:
        return []
    try:
        resp = _deezer_http.get(
            "https://api.deezer.com/search/track",
            params={"q": q, "limit": max(1, min(limit, 25)), "index": max(0, offset)},
            timeout=6,
        )
        if resp.status_code != 200:
            return []
        data = resp.json()
        if not isinstance(data, dict) or data.get("error"):
            return []
        tracks = []
        for item in data.get("data") or []:
            if not isinstance(item, dict):
                continue
            formatted = _format_deezer_track(item)
            if formatted:
                tracks.append(formatted)
        return tracks
    except Exception as e:
        logger.warning("Deezer search error for %r: %s", q, e)
        return []


def inspect_deezer_track_sync(track_id: str) -> Optional[dict]:
    """Получает полные метаданные трека Deezer (включая ISRC, альбом, всех артистов и cover_xl)."""
    tid = str(track_id or "").strip()
    if not tid.isdigit():
        return None
    try:
        resp = _deezer_http.get(
            f"https://api.deezer.com/track/{tid}",
            timeout=6,
        )
        if resp.status_code != 200:
            return None
        item = resp.json()
        if not isinstance(item, dict) or item.get("error"):
            return None
        formatted = _format_deezer_track(item)
        if not formatted:
            return None
        return {
            "type": "track",
            "title": formatted["title"],
            "performer": formatted["performer"],
            "url": formatted["url"],
            "duration_sec": formatted["duration_sec"],
            "cover_url": formatted["cover_url"],
            "thumb_url": formatted["thumb_url"],
            "isrc": formatted.get("isrc"),
            "album": formatted.get("album"),
            "total_tracks": 1,
        }
    except Exception as e:
        logger.warning("Deezer track inspect error (%s): %s", tid, e)
        return None


def _inspect_spotify_embed_track_sync(track_id: str) -> Optional[dict]:
    """
    Резервное получение метаданных одиночного трека Spotify без API-ключей:
    1) Публичный виджет open.spotify.com/embed/track/<id> (__NEXT_DATA__)
    2) Публичный open.spotify.com/oembed (если embed не вернул структуру)
    """
    track_url = f"https://open.spotify.com/track/{track_id}"
    embed_url = f"https://open.spotify.com/embed/track/{track_id}"
    headers = {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
    }

    try:
        resp = requests.get(embed_url, timeout=12, headers=headers)
        if resp.status_code == 200:
            match = re.search(
                r'<script[^>]+id="__NEXT_DATA__"[^>]*>(.*?)</script>',
                resp.text,
                flags=re.S,
            )
            if match:
                data = json.loads(match.group(1))
                entity = (
                    data.get("props", {})
                    .get("pageProps", {})
                    .get("state", {})
                    .get("data", {})
                    .get("entity", {})
                )
                if isinstance(entity, dict) and (entity.get("name") or entity.get("title")):
                    title = (entity.get("name") or entity.get("title") or "Без названия").strip()
                    artists_list = entity.get("artists") or []
                    artists = ", ".join(
                        (a.get("name") or "").strip()
                        for a in artists_list
                        if isinstance(a, dict) and a.get("name")
                    )
                    if not artists:
                        artists = (entity.get("subtitle") or "").replace("\u00a0", " ").strip()
                    dur_ms = int(entity.get("duration") or 0)
                    sources = (entity.get("visualIdentity") or {}).get("image") or []
                    if not sources:
                        sources = (entity.get("coverArt") or {}).get("sources") or []
                    cover_url = sources[0].get("url") if sources and isinstance(sources[0], dict) else None
                    thumb_url = (
                        sources[1].get("url")
                        if len(sources) > 1 and isinstance(sources[1], dict)
                        else cover_url
                    )
                    return {
                        "type": "track",
                        "title": title,
                        "performer": artists or "Spotify",
                        "url": track_url,
                        "duration_sec": dur_ms // 1000,
                        "cover_url": cover_url,
                        "thumb_url": thumb_url,
                        "isrc": None,
                        "album": None,
                        "total_tracks": 1,
                    }
    except Exception as e:
        logger.warning("Spotify embed track fallback failed (%s): %s", track_id, e)

    try:
        r = requests.get(
            "https://open.spotify.com/oembed",
            params={"url": track_url},
            timeout=8,
            headers=headers,
        )
        if r.status_code == 200:
            payload = r.json()
            raw_title = (payload.get("title") or "").strip()
            thumb = payload.get("thumbnail_url")
            if raw_title:
                return {
                    "type": "track",
                    "title": raw_title,
                    "performer": "Spotify",
                    "url": track_url,
                    "duration_sec": 0,
                    "cover_url": thumb,
                    "thumb_url": thumb,
                    "isrc": None,
                    "album": None,
                    "total_tracks": 1,
                }
    except Exception as e:
        logger.warning("Spotify oEmbed track fallback failed (%s): %s", track_id, e)

    return None


def inspect_spotify_metadata_sync(query: str) -> Optional[dict]:
    """
    Быстрая разведка метаданных трека/альбома/плейлиста в Spotify ДО запуска скачивания.
    Возвращает чистые поля performer, title, url, duration_sec, cover_url, isrc, album и total_tracks.
    При недоступности Spotify API автоматически переключается на публичный Embed/oEmbed fallback.
    """
    parsed = parse_spotify_url(query)
    if parsed:
        kind, item_id = parsed
        if is_spotify_api_available():
            try:
                sp = get_spotify_client()
                if kind == "track":
                    item = sp.track(item_id)
                    artists = ", ".join(a.get("name", "") for a in item.get("artists", []) if a.get("name"))
                    cover_url, thumb_url = extract_spotify_covers(item)
                    return {
                        "type": "track",
                        "title": item.get("name", "Без названия"),
                        "performer": artists or "Spotify",
                        "url": f"https://open.spotify.com/track/{item_id}",
                        "duration_sec": int(item.get("duration_ms", 0) // 1000),
                        "cover_url": cover_url,
                        "thumb_url": thumb_url,
                        "isrc": (item.get("external_ids") or {}).get("isrc"),
                        "album": (item.get("album") or {}).get("name"),
                        "total_tracks": 1,
                    }
                elif kind == "album":
                    album = sp.album(item_id)
                    artists_set = set()
                    for a in album.get("artists", []):
                        if a.get("name"):
                            artists_set.add(a["name"])
                    for t in album.get("tracks", {}).get("items", []):
                        for a in t.get("artists", []):
                            if a.get("name"):
                                artists_set.add(a["name"])
                    total_tracks = album.get("total_tracks") or len(album.get("tracks", {}).get("items", []))
                    return {
                        "type": "album",
                        "title": album.get("name", "Альбом"),
                        "performer": ", ".join(artists_set),
                        "url": f"https://open.spotify.com/album/{item_id}",
                        "total_tracks": total_tracks,
                    }
                elif kind == "playlist":
                    playlist = sp.playlist(
                        item_id,
                        fields="name,tracks(total,items(track(artists(name))))",
                    )
                    tracks_data = playlist.get("tracks") or {}
                    artists_set = set()
                    for entry in tracks_data.get("items", []):
                        track_obj = (entry or {}).get("track") or {}
                        for a in track_obj.get("artists", []):
                            if a.get("name"):
                                artists_set.add(a["name"])
                    return {
                        "type": "playlist",
                        "title": playlist.get("name", "Плейлист"),
                        "performer": ", ".join(artists_set),
                        "url": f"https://open.spotify.com/playlist/{item_id}",
                        "total_tracks": tracks_data.get("total", 0),
                    }
            except Exception as e:
                _handle_spotify_api_error(e)
                logger.warning("Spotify API metadata inspect error (%s/%s): %s — trying embed fallback", kind, item_id, e)

        if kind == "track":
            return _inspect_spotify_embed_track_sync(item_id)

        embed_col = _inspect_spotify_embed_collection_sync(kind, item_id, max_tracks=100)
        if embed_col and not embed_col.get("error"):
            artists_set = {
                t.get("performer", "").strip()
                for t in embed_col.get("tracks") or []
                if t.get("performer")
            }
            return {
                "type": kind,
                "title": embed_col.get("title") or ("Альбом" if kind == "album" else "Плейлист"),
                "performer": ", ".join(sorted(artists_set)),
                "url": f"https://open.spotify.com/{kind}/{item_id}",
                "total_tracks": embed_col.get("total_tracks", len(embed_col.get("tracks") or [])),
            }
        return None

    deezer_id = parse_deezer_track_url(query)
    if deezer_id:
        return inspect_deezer_track_sync(deezer_id)

    if "spotify.com" not in query.lower():
        if is_spotify_api_available():
            try:
                res = search_spotify_sync(query, limit=1)
                if res:
                    first = res[0]
                    return {
                        "type": "track",
                        "title": first["title"],
                        "performer": first["performer"],
                        "url": first["url"],
                        "duration_sec": first.get("duration_sec", 0),
                        "cover_url": first.get("cover_url"),
                        "thumb_url": first.get("thumb_url"),
                        "isrc": first.get("isrc"),
                        "album": first.get("album"),
                        "total_tracks": 1,
                    }
            except Exception as e:
                _handle_spotify_api_error(e)
                logger.warning("Metadata inspect search error: %s", e)

        # Прослойка чистых метаданных через Deezer Public API перед YTMusic
        dz_res = search_deezer_sync(query, limit=1)
        if dz_res:
            first = dz_res[0]
            detailed = inspect_deezer_track_sync(first["id"])
            if detailed:
                return detailed
            return {
                "type": "track",
                "title": first["title"],
                "performer": first["performer"],
                "url": first["url"],
                "duration_sec": first.get("duration_sec", 0),
                "cover_url": first.get("cover_url"),
                "thumb_url": first.get("thumb_url"),
                "isrc": first.get("isrc"),
                "album": first.get("album"),
                "total_tracks": 1,
            }
    return None


def inspect_spotify_collection_tracks_sync(
    kind: str,
    item_id: str,
    max_tracks: int = 200,
) -> dict:
    """
    Возвращает метаданные и список треков плейлиста или альбома Spotify (до max_tracks).
    При 403/404 от Spotify Dev Mode или недействительных ключах автоматически падает в Embed fallback.
    """
    if not is_spotify_api_available():
        embed_res = _inspect_spotify_embed_collection_sync(kind, item_id, max_tracks)
        if embed_res and not embed_res.get("error"):
            return embed_res
        return {"error": "Не удалось загрузить плейлист или альбом Spotify (проверь, что он публичный)."}

    sp = get_spotify_client()
    tracks: list[dict] = []
    seen_ids: set[str] = set()

    try:
        if kind == "playlist":
            meta = sp.playlist(item_id, fields="name,images,tracks(total)")
            title = (meta.get("name") or "Плейлист Spotify").strip()
            images = meta.get("images") or []
            cover_url = images[0].get("url", "") if images else ""
            total_tracks = int((meta.get("tracks") or {}).get("total") or 0)

            offset = 0
            while len(tracks) < max_tracks:
                page = sp.playlist_items(
                    item_id,
                    limit=min(50, max_tracks - len(tracks)),
                    offset=offset,
                    fields="items(track(id,name,duration_ms,external_ids,album(name,images),artists(name))),next",
                )
                items = page.get("items") or []
                if not items:
                    break
                for entry in items:
                    item = (entry or {}).get("track") or (entry or {}).get("item") or {}
                    tid = item.get("id")
                    if not tid or tid in seen_ids:
                        continue
                    seen_ids.add(tid)
                    artists = ", ".join(a.get("name", "") for a in (item.get("artists") or []) if a.get("name"))
                    if artists and find_blacklisted_artist(artists):
                        continue
                    dur_sec = int((item.get("duration_ms") or 0) // 1000)
                    c_url, t_url = extract_spotify_covers(item)
                    tracks.append({
                        "id": tid,
                        "url": f"https://open.spotify.com/track/{tid}",
                        "source": "spotify",
                        "title": (item.get("name") or "Без названия").strip(),
                        "performer": artists or "Spotify",
                        "duration_sec": dur_sec,
                        "duration": f"{dur_sec // 60}:{dur_sec % 60:02d}",
                        "cover_url": c_url or cover_url,
                        "thumb_url": t_url or c_url or cover_url,
                        "isrc": (item.get("external_ids") or {}).get("isrc"),
                        "album": (item.get("album") or {}).get("name"),
                    })
                    if len(tracks) >= max_tracks:
                        break
                if not page.get("next"):
                    break
                offset += len(items)

            if not tracks:
                logger.warning("Spotify API returned 0 tracks for playlist/%s — trying embed fallback", item_id)
                embed_res = _inspect_spotify_embed_collection_sync(kind, item_id, max_tracks)
                if embed_res and embed_res.get("tracks"):
                    return embed_res
                return {
                    "error": "В этом плейлисте нет доступных треков (возможно, он приватный или пустой)."
                }

            return {
                "type": "playlist",
                "title": title,
                "cover_url": cover_url,
                "total_tracks": total_tracks or len(tracks),
                "tracks": tracks,
                "source": "api",
            }

        if kind == "album":
            album = sp.album(item_id)
            title = (album.get("name") or "Альбом Spotify").strip()
            images = album.get("images") or []
            cover_url = images[0].get("url", "") if images else ""
            thumb_url = images[1].get("url", cover_url) if len(images) > 1 else cover_url
            total_tracks = int(album.get("total_tracks") or 0)

            album_tracks_obj = album.get("tracks") or {}
            page_items = album_tracks_obj.get("items") or []
            next_page = album_tracks_obj.get("next")
            offset = 0

            while page_items and len(tracks) < max_tracks:
                for item in page_items:
                    tid = item.get("id")
                    if not tid or tid in seen_ids:
                        continue
                    seen_ids.add(tid)
                    artists = ", ".join(a.get("name", "") for a in (item.get("artists") or []) if a.get("name"))
                    if artists and find_blacklisted_artist(artists):
                        continue
                    dur_sec = int((item.get("duration_ms") or 0) // 1000)
                    tracks.append({
                        "id": tid,
                        "url": f"https://open.spotify.com/track/{tid}",
                        "source": "spotify",
                        "title": (item.get("name") or "Без названия").strip(),
                        "performer": artists or "Spotify",
                        "duration_sec": dur_sec,
                        "duration": f"{dur_sec // 60}:{dur_sec % 60:02d}",
                        "cover_url": cover_url,
                        "thumb_url": thumb_url,
                        "isrc": None,
                        "album": title,
                    })
                    if len(tracks) >= max_tracks:
                        break
                if not next_page or len(tracks) >= max_tracks:
                    break
                offset += len(page_items)
                page = sp.album_tracks(item_id, limit=min(50, max_tracks - len(tracks)), offset=offset) or {}
                page_items = page.get("items") or []
                next_page = page.get("next")

            if not tracks:
                logger.warning("Spotify API returned 0 tracks for album/%s — trying embed fallback", item_id)
                embed_res = _inspect_spotify_embed_collection_sync(kind, item_id, max_tracks)
                if embed_res and embed_res.get("tracks"):
                    return embed_res
                return {
                    "error": "В этом альбоме нет доступных треков."
                }

            return {
                "type": "album",
                "title": title,
                "cover_url": cover_url,
                "total_tracks": total_tracks or len(tracks),
                "tracks": tracks,
                "source": "api",
            }
    except Exception as e:
        _handle_spotify_api_error(e)
        err_str = str(e)
        logger.warning("Spotify API collection inspect failed (%s/%s): %s — trying embed fallback", kind, item_id, err_str)
        embed_res = _inspect_spotify_embed_collection_sync(kind, item_id, max_tracks)
        if embed_res and not embed_res.get("error"):
            return embed_res
        if "404" in err_str or "403" in err_str:
            return {
                "error": "Плейлист приватный или недоступен. Сделай его публичным в Spotify и попробуй снова."
            }
        return {"error": "Не удалось загрузить список треков из Spotify."}

    return {"error": "Неподдерживаемый тип ссылки Spotify."}


def _inspect_spotify_embed_collection_sync(
    kind: str,
    item_id: str,
    max_tracks: int = 200,
) -> Optional[dict]:
    """
    Резервный парсер публичных плейлистов и альбомов через Spotify Embed (__NEXT_DATA__).
    Работает даже для редакционных плейлистов Spotify и при ограничениях Dev Mode API.
    """
    embed_url = f"https://open.spotify.com/embed/{kind}/{item_id}"
    try:
        resp = requests.get(
            embed_url,
            timeout=12,
            headers={
                "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
                "Accept-Language": "en-US,en;q=0.9",
            },
        )
        if resp.status_code != 200:
            logger.warning("Spotify embed returned HTTP %s for %s/%s", resp.status_code, kind, item_id)
            return None

        match = re.search(
            r'<script[^>]+id="__NEXT_DATA__"[^>]*>(.*?)</script>',
            resp.text,
            flags=re.S,
        )
        if not match:
            return None

        data = json.loads(match.group(1))
        entity = (
            data.get("props", {})
            .get("pageProps", {})
            .get("state", {})
            .get("data", {})
            .get("entity", {})
        )
        if not isinstance(entity, dict):
            return None

        title = (entity.get("name") or entity.get("title") or "Плейлист Spotify").strip()
        cover_url = ""
        sources = (entity.get("coverArt") or {}).get("sources") or []
        if not sources:
            sources = (entity.get("visualIdentity") or {}).get("image") or []
        if sources and isinstance(sources[0], dict):
            cover_url = sources[0].get("url") or ""

        raw_list = entity.get("trackList") or []
        tracks: list[dict] = []
        seen_ids: set[str] = set()
        for item in raw_list:
            if not isinstance(item, dict):
                continue
            uri = str(item.get("uri") or "")
            tid = uri.split(":")[-1] if ":" in uri else str(item.get("uid") or "").strip()
            if not tid or tid in seen_ids:
                continue
            seen_ids.add(tid)
            t_title = (item.get("title") or "Без названия").strip()
            performer = (item.get("subtitle") or "Spotify").strip()
            performer = performer.replace("\u00a0", " ")
            if find_blacklisted_artist(performer):
                continue
            dur_ms = int(item.get("duration") or 0)
            dur_sec = dur_ms // 1000
            tracks.append({
                "id": tid,
                "url": f"https://open.spotify.com/track/{tid}",
                "source": "spotify",
                "title": t_title,
                "performer": performer or "Spotify",
                "duration_sec": dur_sec,
                "duration": f"{dur_sec // 60}:{dur_sec % 60:02d}" if dur_sec else "",
                "cover_url": cover_url if kind == "album" else "",
                "thumb_url": cover_url if kind == "album" else "",
                "isrc": None,
                "album": title if kind == "album" else None,
            })
            if len(tracks) >= max_tracks:
                break

        if not tracks:
            return None

        if kind == "playlist":
            _enrich_embed_playlist_tracks_sync(tracks)

        return {
            "type": kind,
            "title": title,
            "cover_url": cover_url,
            "total_tracks": len(raw_list),
            "tracks": tracks,
            "source": "embed",
        }
    except Exception as e:
        logger.warning("Spotify embed fallback failed (%s/%s): %s", kind, item_id, e)
        return None


def _enrich_embed_playlist_tracks_sync(tracks: list[dict]) -> None:
    """
    Догружает индивидуальные обложки (и ISRC/альбом, если доступен API) для треков плейлиста,
    полученных через Spotify Embed (где у элементов trackList нет собственных обложек).
    """
    if not tracks:
        return

    by_id = {t["id"]: t for t in tracks if t.get("id")}
    tids = list(by_id.keys())

    # 1. Пробуем быстрый батч через Spotipy (1 запрос до 50 треков), если API доступен
    if is_spotify_api_available():
        try:
            sp = get_spotify_client()
            for start in range(0, len(tids), 50):
                batch_ids = tids[start : start + 50]
                resp = sp.tracks(batch_ids) or {}
                for item in resp.get("tracks") or []:
                    if not isinstance(item, dict):
                        continue
                    tid = item.get("id")
                    target = by_id.get(tid)
                    if not target:
                        continue
                    c_url, t_url = extract_spotify_covers(item)
                    if c_url:
                        target["cover_url"] = c_url
                        target["thumb_url"] = t_url or c_url
                    isrc = (item.get("external_ids") or {}).get("isrc")
                    if isrc:
                        target["isrc"] = isrc
                    album_name = (item.get("album") or {}).get("name")
                    if album_name:
                        target["album"] = album_name
        except Exception as e:
            _handle_spotify_api_error(e)
            logger.info("Spotify batch tracks enrich skipped (%s) — using oEmbed covers", e)

    # 2. Для оставшихся без обложки — параллельный публичный Spotify oEmbed (без ограничений Dev Mode)
    missing = [t for t in tracks if not t.get("cover_url") and t.get("id")]
    if not missing:
        return

    session = requests.Session()
    session.headers.update({
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    })

    def _fetch_oembed_cover(track: dict) -> None:
        tid = track["id"]
        try:
            r = session.get(
                "https://open.spotify.com/oembed",
                params={"url": f"https://open.spotify.com/track/{tid}"},
                timeout=4,
            )
            if r.status_code == 200:
                thumb = (r.json() or {}).get("thumbnail_url") or ""
                if thumb:
                    track["cover_url"] = thumb
                    track["thumb_url"] = thumb
        except Exception:
            pass

    try:
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(_fetch_oembed_cover, missing))
    finally:
        session.close()


def discover_spotify_tracks_sync(
    target_count: int,
    source: Optional[str],
    existing_urls: set[str],
) -> list[dict]:
    """
    Собирает до target_count новых треков из Spotify API (которых ещё нет в БД и нет в блэклисте).
    Поддерживает ссылку на playlist/album, произвольный запрос/жанр или автоматический подбор.
    """
    sp = get_spotify_client()
    candidates: list[dict] = []
    seen_urls: set[str] = set(existing_urls)

    def _try_add_track(item: Optional[dict]) -> bool:
        if not item:
            return False
        track_id = item.get("id")
        if not track_id:
            return False
        url = f"https://open.spotify.com/track/{track_id}"
        if url in seen_urls:
            return False
        artists = ", ".join(a.get("name", "") for a in item.get("artists", []) if a.get("name"))
        if artists and find_blacklisted_artist(artists):
            return False
        seen_urls.add(url)
        cover_url, thumb_url = extract_spotify_covers(item)
        candidates.append({
            "id": track_id,
            "url": url,
            "title": item.get("name", "Без названия"),
            "performer": artists or "Spotify",
            "duration_sec": int(item.get("duration_ms", 0) // 1000),
            "cover_url": cover_url,
            "thumb_url": thumb_url,
            "isrc": (item.get("external_ids") or {}).get("isrc"),
            "album": (item.get("album") or {}).get("name"),
        })
        return True

    parsed = parse_spotify_url(source) if source else None

    if parsed and parsed[0] == "playlist":
        offset = 0
        while len(candidates) < target_count:
            page = sp.playlist_items(
                parsed[1],
                limit=100,
                offset=offset,
                fields="items(track(id,name,duration_ms,external_ids,album(name,images),artists(name))),next",
            )
            items = page.get("items", [])
            if not items:
                break
            for entry in items:
                _try_add_track((entry or {}).get("track"))
                if len(candidates) >= target_count:
                    break
            if not page.get("next"):
                break
            offset += len(items)
        return candidates

    if parsed and parsed[0] == "album":
        offset = 0
        while len(candidates) < target_count:
            page = sp.album_tracks(parsed[1], limit=50, offset=offset)
            items = page.get("items", [])
            if not items:
                break
            for item in items:
                _try_add_track(item)
                if len(candidates) >= target_count:
                    break
            if not page.get("next"):
                break
            offset += len(items)
        return candidates

    if source:
        offset = 0
        while len(candidates) < target_count and offset < 500:
            res = sp.search(q=source, type="track", limit=10, offset=offset)
            items = res.get("tracks", {}).get("items", [])
            if not items:
                break
            for item in items:
                _try_add_track(item)
                if len(candidates) >= target_count:
                    break
            offset += len(items)
        return candidates

    queries = SEED_DISCOVERY_QUERIES.copy()
    random.shuffle(queries)
    offsets = [0, 10, 20, 30, 40, 50, 70, 100]
    last_error: Optional[Exception] = None

    for q in queries:
        if len(candidates) >= target_count:
            break
        q_offsets = offsets.copy()
        random.shuffle(q_offsets)
        for off in q_offsets[:3]:
            if len(candidates) >= target_count:
                break
            try:
                res = sp.search(q=q, type="track", limit=10, offset=off)
                items = res.get("tracks", {}).get("items", [])
                random.shuffle(items)
                for item in items:
                    _try_add_track(item)
                    if len(candidates) >= target_count:
                        break
            except Exception as e:
                last_error = e
                logger.warning("Seed discovery search error for %r: %s", q, e)
                break

    if not candidates and last_error is not None:
        raise last_error

    return candidates
