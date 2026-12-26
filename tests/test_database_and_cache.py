import os
import tempfile
import unittest
from unittest.mock import patch

import aiosqlite

import bot.database as db_mod
import services.cache as cache_mod


class DatabaseAndCacheTests(unittest.IsolatedAsyncioTestCase):
    async def test_init_db_schema_and_log_request(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "test.db")
            log_path = os.path.join(tmp, "missing.jsonl")
            with patch.object(db_mod, "DB_PATH", db_path), patch.object(db_mod, "LOG_FILE", log_path):
                await db_mod.init_db()
                # Повторный вызов должен быть идемпотентным
                await db_mod.init_db()

                await db_mod.log_request(
                    user_id=777,
                    request="daft punk",
                    action="allowed",
                    cache_key="daft punk",
                    username="tester",
                )

            async with aiosqlite.connect(db_path) as conn:
                async with conn.execute("SELECT name FROM sqlite_master WHERE type='table'") as cur:
                    tables = {row[0] for row in await cur.fetchall()}

                expected_tables = {
                    "tracks",
                    "playlist",
                    "user_playlists",
                    "playlist_items",
                    "request_logs",
                    "play_history",
                    "track_audio_meta",
                }
                self.assertTrue(expected_tables.issubset(tables))

                # Проверяем дефолт playlist.in_all = 1
                await conn.execute(
                    "INSERT INTO playlist (user_id, file_id, title, performer) VALUES (?, ?, ?, ?)",
                    (777, "fid_1", "Song", "Artist"),
                )
                await conn.commit()
                async with conn.execute("SELECT in_all FROM playlist WHERE file_id = 'fid_1'") as cur:
                    self.assertEqual((await cur.fetchone())[0], 1)

                async with conn.execute("SELECT user_id, action FROM request_logs") as cur:
                    row = await cur.fetchone()
                    self.assertEqual(row, (777, "allowed"))

    def test_parse_filename_meta(self):
        self.assertEqual(
            cache_mod.parse_filename_meta("/tmp/The Weeknd - Blinding Lights.m4a"),
            ("Blinding Lights", "The Weeknd"),
        )
        self.assertEqual(
            cache_mod.parse_filename_meta("/tmp/UnknownTrack.mp3"),
            ("UnknownTrack", "Spotify"),
        )

    def test_blacklist_matching(self):
        with tempfile.TemporaryDirectory() as tmp:
            bl_path = os.path.join(tmp, "blacklist.txt")
            with open(bl_path, "w", encoding="utf-8") as f:
                f.write("# comment\nBad Artist\nАлла Пугачёва\n=st\n=rich\n=face\nøneheart\n")

            cache_mod._blacklist_cache = (None, None)
            with patch.object(cache_mod, "BLACKLIST_FILE", bl_path):
                # Обычные совпадения
                self.assertIsNotNone(cache_mod.find_blacklisted_artist("feat. Bad Artist"))
                self.assertIsNone(cache_mod.find_blacklisted_artist("Daft Punk"))
                # Нормализация ё -> е и диакритика
                self.assertIsNotNone(cache_mod.find_blacklisted_artist("Алла Пугачева"))
                self.assertIsNotNone(cache_mod.find_blacklisted_artist("Oneheart"))
                # Комментарий не должен матчиться
                self.assertIsNone(cache_mod.find_blacklisted_artist("# comment"))
                # Exact-токены ловят артиста (включая фиты и титры), но не дают false positive
                self.assertEqual(cache_mod.find_blacklisted_artist("ST"), "st")
                self.assertEqual(cache_mod.find_blacklisted_artist("ST, Баста"), "st")
                self.assertEqual(cache_mod.find_blacklisted_artist("Track (feat. ST)"), "st")
                self.assertEqual(cache_mod.find_blacklisted_artist("FACE - ЮМОРИСТ"), "face")
                self.assertIsNone(cache_mod.find_blacklisted_artist("St. Vincent"))
                self.assertIsNone(cache_mod.find_blacklisted_artist("Rich Brian"))
                self.assertIsNone(cache_mod.find_blacklisted_artist("Face to Face"))
            cache_mod._blacklist_cache = (None, None)

    def test_real_blacklist_no_false_positives(self):
        cache_mod._blacklist_cache = (None, None)
        # Украинские и западные артисты не должны блокироваться
        allowed_artists = [
            "Океан Ельзи",
            "Бумбокс",
            "Верка Сердючка",
            "Время и Стекло",
            "Нервы",
            "Пошлая Молли",
            "St. Vincent",
            "Rich Brian",
            "Escape the Fate",
            "Face to Face",
            "Busta Rhymes",
            "Kordhell",
            "Hensonn",
            "Ramirez",
            "Daft Punk",
            "Linkin Park",
        ]
        for artist in allowed_artists:
            self.assertIsNone(
                cache_mod.find_blacklisted_artist(artist),
                f"False positive on allowed artist: {artist}",
            )

        # Российские артисты (в т.ч. через е/ё, латиницу, фиты и exact-токены) должны блокироваться
        blocked_artists = [
            "Алла Пугачева",
            "Тёмный принц",
            "Темный принц",
            "Кишлак",
            "Kishlak",
            "Ay Yola",
            "Татьяна Куртукова",
            "SHAMAN",
            "ST, Ленинград",
            "FACE",
            "Instasamka",
            "Macan",
            "Friendly Thug 52 NGG",
            "Король и Шут",
            "Электрофорез",
        ]
        for artist in blocked_artists:
            self.assertIsNotNone(
                cache_mod.find_blacklisted_artist(artist),
                f"Missed blocked artist: {artist}",
            )
        cache_mod._blacklist_cache = (None, None)

    def test_build_zip_parts_stored_dedup_and_split(self):
        import zipfile
        from bot.handlers.downloads import _build_zip_parts_sync

        with tempfile.TemporaryDirectory() as tmp:
            d1 = os.path.join(tmp, "t_0")
            d2 = os.path.join(tmp, "t_1")
            d3 = os.path.join(tmp, "t_2")
            for d in (d1, d2, d3):
                os.makedirs(d)

            f1 = os.path.join(d1, "Track.m4a")
            f2 = os.path.join(d2, "Track.m4a")
            f3 = os.path.join(d3, "Other.m4a")
            with open(f1, "wb") as fh:
                fh.write(b"a" * 600)
            with open(f2, "wb") as fh:
                fh.write(b"b" * 600)
            with open(f3, "wb") as fh:
                fh.write(b"c" * 700)

            # Part 1 fits f1 + f2 (1200 <= 1500) with deduplicated arcnames; f3 rolls into Part 2
            parts = _build_zip_parts_sync([f1, f2, f3], tmp, max_zip_size=1500)
            self.assertEqual(len(parts), 2)

            with zipfile.ZipFile(parts[0], "r") as z1:
                infos = z1.infolist()
                self.assertEqual([i.filename for i in infos], ["Track.m4a", "Track (2).m4a"])
                self.assertTrue(all(i.compress_type == zipfile.ZIP_STORED for i in infos))

            with zipfile.ZipFile(parts[1], "r") as z2:
                infos = z2.infolist()
                self.assertEqual([i.filename for i in infos], ["Other.m4a"])
                self.assertEqual(infos[0].compress_type, zipfile.ZIP_STORED)


if __name__ == "__main__":
    unittest.main()
