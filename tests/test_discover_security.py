import asyncio
import os
import tempfile
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import aiosqlite

import bot.database as db_mod
import services.downloader as dl_mod
import web.discover as discover_mod


class _FakeStreamContent:
    def __init__(self, chunks: list[bytes]):
        self._chunks = chunks

    async def iter_chunked(self, _size: int):
        for chunk in self._chunks:
            yield chunk


class _FakeResponse:
    def __init__(self, status: int = 200, headers: dict | None = None, chunks: list[bytes] | None = None):
        self.status = status
        self.headers = headers or {}
        self.content = _FakeStreamContent(chunks or [])

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False


class _FakeSession:
    def __init__(self, responses: list[_FakeResponse]):
        self._responses = list(responses)
        self.requested_urls: list[str] = []

    def get(self, url: str, allow_redirects: bool = False):
        self.requested_urls.append(url)
        return self._responses.pop(0)

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False


class DiscoverSecurityTests(unittest.IsolatedAsyncioTestCase):
    def test_is_allowed_cover_url(self):
        allowed = [
            "https://i.scdn.co/image/ab67616d0000b2731234",
            "https://image-cdn-ak.spotifycdn.com/image/abc",
            "https://e-cdns-images.dzcdn.net/images/cover/xyz/500x500.jpg",
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            "https://lh3.googleusercontent.com/abc=w544-h544",
            "https://i1.sndcdn.com/artworks-0001-t500x500.jpg",
        ]
        for url in allowed:
            self.assertTrue(dl_mod.is_allowed_cover_url(url), f"Should allow {url}")

        blocked = [
            "",
            None,
            "http://i.scdn.co/image/abc",
            "http://127.0.0.1:4000/internal/notify",
            "https://127.0.0.1/secret",
            "http://169.254.169.254/latest/meta-data/",
            "https://localhost/admin",
            "https://evil-scdn.co/image/abc",
            "https://user:pass@i.scdn.co/image/abc",
            "https://i.scdn.co:8443/image/abc",
            "file:///etc/passwd",
        ]
        for url in blocked:
            self.assertFalse(dl_mod.is_allowed_cover_url(url), f"Should block {url!r}")

    async def test_download_cover_bytes_blocks_ssrf_and_oversized_stream(self):
        # 1. Disallowed URL never opens an HTTP session
        with patch.object(dl_mod.aiohttp, "ClientSession") as session_cls:
            res = await dl_mod.download_cover_bytes("http://169.254.169.254/latest/meta-data/")
            self.assertIsNone(res)
            session_cls.assert_not_called()

        # 2. Redirect to internal IP is blocked
        fake_session = _FakeSession([
            _FakeResponse(status=302, headers={"Location": "http://127.0.0.1:4000/internal/notify"})
        ])
        with patch.object(dl_mod.aiohttp, "ClientSession", return_value=fake_session):
            res = await dl_mod.download_cover_bytes("https://i.scdn.co/image/test")
            self.assertIsNone(res)
            self.assertEqual(len(fake_session.requested_urls), 1)

        # 3. Oversized Content-Length is rejected immediately
        fake_session = _FakeSession([
            _FakeResponse(status=200, headers={"Content-Length": str(dl_mod.MAX_COVER_BYTES + 1)})
        ])
        with patch.object(dl_mod.aiohttp, "ClientSession", return_value=fake_session):
            res = await dl_mod.download_cover_bytes("https://i.scdn.co/image/big")
            self.assertIsNone(res)

        # 4. Oversized chunked stream (no Content-Length) is aborted early
        big_chunks = [b"x" * (1024 * 1024), b"y" * (1024 * 1024), b"z"]
        fake_session = _FakeSession([_FakeResponse(status=200, chunks=big_chunks)])
        with patch.object(dl_mod.aiohttp, "ClientSession", return_value=fake_session):
            res = await dl_mod.download_cover_bytes("https://i.scdn.co/image/chunked")
            self.assertIsNone(res)

        # 5. Valid small cover succeeds
        fake_session = _FakeSession([_FakeResponse(status=200, chunks=[b"\xff\xd8\xff", b"jpegdata"])])
        with patch.object(dl_mod.aiohttp, "ClientSession", return_value=fake_session):
            res = await dl_mod.download_cover_bytes("https://i.scdn.co/image/ok")
            self.assertEqual(res, b"\xff\xd8\xffjpegdata")

    def test_validate_and_normalize_track_url(self):
        self.assertEqual(
            discover_mod._validate_and_normalize_track_url(
                "https://open.spotify.com/intl-ru/track/4cOdK2wGLETKBW3PvgPWqT?si=abc"
            ),
            ("spotify", "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"),
        )
        self.assertEqual(
            discover_mod._validate_and_normalize_track_url("https://www.deezer.com/track/3135556"),
            ("deezer", "https://www.deezer.com/track/3135556"),
        )
        self.assertEqual(
            discover_mod._validate_and_normalize_track_url("https://youtu.be/dQw4w9WgXcQ"),
            ("youtube", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
        )
        self.assertEqual(
            discover_mod._validate_and_normalize_track_url("https://soundcloud.com/artist/track-name"),
            ("soundcloud", "https://soundcloud.com/artist/track-name"),
        )

        # Non-track URLs & internal URLs must be rejected
        for bad in (
            "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
            "http://127.0.0.1:4000/internal/notify",
            "file:///etc/passwd",
            "https://evil.example/track.mp3",
            "",
        ):
            self.assertIsNone(discover_mod._validate_and_normalize_track_url(bad), f"Should reject {bad!r}")

    def test_safe_parsers_and_verified_track_cache(self):
        self.assertIsNone(discover_mod._safe_playlist_id(True))
        self.assertIsNone(discover_mod._safe_playlist_id(False))
        self.assertIsNone(discover_mod._safe_playlist_id("abc"))
        self.assertEqual(discover_mod._safe_playlist_id("42"), 42)
        self.assertEqual(discover_mod._safe_playlist_id(7), 7)

        self.assertEqual(discover_mod._safe_int("not-a-number", 0), 0)
        self.assertEqual(discover_mod._safe_int(True, 0), 0)
        self.assertEqual(discover_mod._safe_int(180, 0), 180)

        discover_mod._VERIFIED_TRACK_META.clear()
        discover_mod._remember_verified_tracks([
            {
                "url": "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=123",
                "title": "Real Title",
                "performer": "Real Artist",
                "duration_sec": 213,
                "cover_url": "https://i.scdn.co/image/real",
                "thumb_url": "http://127.0.0.1/bad",
            }
        ])
        meta = discover_mod._get_verified_track_meta("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT")
        self.assertIsNotNone(meta)
        self.assertEqual(meta["title"], "Real Title")
        self.assertEqual(meta["performer"], "Real Artist")
        self.assertEqual(meta["cover_url"], "https://i.scdn.co/image/real")
        self.assertIsNone(meta["thumb_url"])

    async def test_unverified_metadata_does_not_poison_shared_tracks_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "test.db")
            old_db_db = db_mod.DB_PATH
            old_disc_db = discover_mod.DB_PATH
            db_mod.DB_PATH = db_path
            discover_mod.DB_PATH = db_path
            try:
                await db_mod.init_db()

                fake_audio_file = os.path.join(tmp, "dummy.mp3")
                with open(fake_audio_file, "wb") as f:
                    f.write(b"ID3dummy")

                fake_sent = MagicMock()
                fake_sent.message_id = 99
                fake_sent.audio.file_id = "fid_untrusted_1"
                fake_sent.audio.title = "Spoofed Song"
                fake_sent.audio.performer = "Spoofed Artist"

                fake_bot = MagicMock()
                fake_bot.send_audio = AsyncMock(return_value=fake_sent)
                fake_bot.delete_message = AsyncMock()

                def _fake_download(*args, **kwargs):
                    return fake_audio_file

                with (
                    patch.object(discover_mod, "inspect_spotify_metadata_sync", return_value=None),
                    patch.object(discover_mod, "download_track_fast_sync", side_effect=_fake_download),
                    patch.object(discover_mod, "download_cover_bytes", new=AsyncMock(return_value=None)),
                    patch.object(discover_mod, "measure_loudness_lufs_sync", return_value=-14.0),
                    patch("web.server.bot_instance", fake_bot),
                    patch("web.server.notify_user_event"),
                    patch("web.server.notify_user_playlist_updated"),
                ):
                    await discover_mod._run_discover_download_job(
                        job_id="job1",
                        user_id=12345,
                        url="https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
                        title="Spoofed Song",
                        performer="Spoofed Artist",
                        source="spotify",
                        duration_sec=120,
                        cover_url=None,
                        thumb_url=None,
                        isrc=None,
                        album=None,
                        playlist_id=None,
                        trusted_for_cache=False,
                    )

                async with aiosqlite.connect(db_path) as conn:
                    async with conn.execute("SELECT COUNT(*) FROM tracks") as cur:
                        tracks_count = (await cur.fetchone())[0]
                    async with conn.execute("SELECT COUNT(*) FROM playlist WHERE user_id = 12345") as cur:
                        pl_count = (await cur.fetchone())[0]

                # Must NOT poison shared tracks table, but user still gets their track
                self.assertEqual(tracks_count, 0)
                self.assertEqual(pl_count, 1)
            finally:
                db_mod.DB_PATH = old_db_db
                discover_mod.DB_PATH = old_disc_db


if __name__ == "__main__":
    unittest.main()
