import json
import os
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import aiosqlite

import bot.database as db_mod
import web.server as server_mod
from web.server import (
    sign_media_token,
    sign_pwa_token,
    verify_media_token,
    verify_pwa_token,
)


class AuthAndTokenTests(unittest.TestCase):
    def test_pwa_token_roundtrip_and_purpose(self):
        token = sign_pwa_token(user_id=123456, ttl_sec=600, purpose="session")
        self.assertEqual(verify_pwa_token(token, purpose="session"), 123456)
        self.assertIsNone(verify_pwa_token(token, purpose="login"))
        ws_token = sign_pwa_token(user_id=123456, ttl_sec=600, purpose="ws")
        self.assertEqual(verify_pwa_token(ws_token, purpose="ws"), 123456)
        self.assertIsNone(verify_pwa_token(ws_token, purpose="session"))

    def test_pwa_token_rejects_expired_and_tampered(self):
        expired = sign_pwa_token(user_id=123456, ttl_sec=-10, purpose="session")
        self.assertIsNone(verify_pwa_token(expired, purpose="session"))

        valid = sign_pwa_token(user_id=123456, ttl_sec=600, purpose="session")
        uid, exp, sig = valid.split(".")
        self.assertIsNone(verify_pwa_token(f"999999.{exp}.{sig}", purpose="session"))
        self.assertIsNone(verify_pwa_token(f"{uid}.{exp}.{'0' * len(sig)}", purpose="session"))
        self.assertIsNone(verify_pwa_token("not-a-valid-token", purpose="session"))
        self.assertIsNone(verify_pwa_token("", purpose="session"))

    def test_media_token_roundtrip_and_tamper(self):
        exp, sig = sign_media_token("42")
        self.assertTrue(verify_media_token("42", str(exp), sig))
        self.assertFalse(verify_media_token("43", str(exp), sig))
        self.assertFalse(verify_media_token("42", str(exp), "deadbeef"))
        self.assertFalse(verify_media_token("42", str(int(time.time()) - 5), sig))
        self.assertFalse(verify_media_token("", str(exp), sig))
        self.assertFalse(verify_media_token("42", "not-an-int", sig))


class StreamErrorSecurityTests(unittest.IsolatedAsyncioTestCase):
    async def test_stream_audio_does_not_leak_bot_token(self):
        fake_bot = MagicMock()
        fake_bot.token = "123456:SECRET_TEST_TOKEN"

        class _FailingSession:
            def get(self, url, headers=None):
                raise RuntimeError(f"Connection failed for {url}")

        fake_req = MagicMock()
        fake_req.headers = {}

        with (
            patch.object(server_mod, "bot_instance", fake_bot),
            patch.object(server_mod, "_resolve_file_id_from_request", new=AsyncMock(return_value="fid_1")),
            patch.object(server_mod, "get_cached_file_path", new=AsyncMock(return_value="music/a.mp3")),
            patch.object(server_mod, "_get_http_session", return_value=_FailingSession()),
            self.assertLogs(server_mod.logger, level="WARNING") as logs,
        ):
            resp = await server_mod.stream_audio(fake_req)

        self.assertEqual(resp.status, 500)
        self.assertEqual(resp.text, "Stream error")
        self.assertNotIn("SECRET_TEST_TOKEN", resp.text)
        joined_logs = "\n".join(logs.output)
        self.assertNotIn("SECRET_TEST_TOKEN", joined_logs)
        self.assertIn("<REDACTED>", joined_logs)

    async def test_get_playlist_deduplicates_multiple_track_urls(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "test.db")
            old_db_db = db_mod.DB_PATH
            old_srv_db = server_mod.DB_PATH
            db_mod.DB_PATH = db_path
            server_mod.DB_PATH = db_path
            try:
                await db_mod.init_db()
                async with aiosqlite.connect(db_path) as conn:
                    await conn.execute(
                        "INSERT INTO tracks (url, file_id, title, performer) VALUES (?, ?, ?, ?)",
                        ("https://open.spotify.com/track/abc", "fid_dup", "Song A", "Artist A"),
                    )
                    await conn.execute(
                        "INSERT INTO tracks (url, file_id, title, performer) VALUES (?, ?, ?, ?)",
                        ("artist a - song a", "fid_dup", "Song A", "Artist A"),
                    )
                    await conn.execute(
                        "INSERT INTO playlist (user_id, file_id, title, performer, in_all) VALUES (?, ?, ?, ?, 1)",
                        (777, "fid_dup", "Song A", "Artist A"),
                    )
                    await conn.commit()

                fake_req = MagicMock()
                with (
                    patch.object(server_mod, "_get_authenticated_user", return_value=(777, "u", "User")),
                    patch("services.alerts.notify_user_activity"),
                ):
                    resp = await server_mod.get_playlist(fake_req)

                self.assertEqual(resp.status, 200)
                payload = json.loads(resp.text)
                self.assertEqual(len(payload["tracks"]), 1)
                self.assertEqual(payload["tracks"][0]["file_id"], "fid_dup")
            finally:
                db_mod.DB_PATH = old_db_db
                server_mod.DB_PATH = old_srv_db


if __name__ == "__main__":
    unittest.main()
