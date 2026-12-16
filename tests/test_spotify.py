import json
import unittest
from unittest.mock import MagicMock, patch

import services.spotify as sp_mod


class SpotifyParsingAndFallbackTests(unittest.TestCase):
    def setUp(self):
        sp_mod._spotify_api_cooldown_until = 0.0

    def tearDown(self):
        sp_mod._spotify_api_cooldown_until = 0.0

    def test_parse_spotify_url_variants(self):
        self.assertEqual(
            sp_mod.parse_spotify_url("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=123"),
            ("track", "4cOdK2wGLETKBW3PvgPWqT"),
        )
        self.assertEqual(
            sp_mod.parse_spotify_url("https://open.spotify.com/intl-ru/playlist/37i9dQZF1DXcBWIGoYBM5M"),
            ("playlist", "37i9dQZF1DXcBWIGoYBM5M"),
        )
        self.assertEqual(
            sp_mod.parse_spotify_url("https://open.spotify.com/album/1ATL5GLyefJaxhQzSPVrLX"),
            ("album", "1ATL5GLyefJaxhQzSPVrLX"),
        )
        self.assertIsNone(sp_mod.parse_spotify_url("just a song name"))

    def test_parse_external_media_url(self):
        self.assertEqual(
            sp_mod.parse_external_media_url("https://youtu.be/dQw4w9WgXcQ?t=42"),
            ("youtube", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
        )
        self.assertEqual(
            sp_mod.parse_external_media_url("https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=abc"),
            ("youtube", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
        )
        self.assertEqual(
            sp_mod.parse_external_media_url("https://soundcloud.com/artist-name/track-name?utm=1"),
            ("soundcloud", "https://soundcloud.com/artist-name/track-name"),
        )
        self.assertIsNone(sp_mod.parse_external_media_url("https://example.com/music"))

    def test_spotify_api_cooldown_on_auth_error(self):
        with patch.object(sp_mod, "SPOTIPY_CLIENT_ID", "id"), patch.object(
            sp_mod, "SPOTIPY_CLIENT_SECRET", "secret"
        ), patch.object(sp_mod, "notify_spotify_keys_failed") as mock_notify:
            self.assertTrue(sp_mod.is_spotify_api_available())

            # Обычная 404 не должна выключать API
            self.assertFalse(sp_mod._handle_spotify_api_error(Exception("HTTP 404 Not Found")))
            self.assertTrue(sp_mod.is_spotify_api_available())
            mock_notify.assert_not_called()

            # Ошибка авторизации включает cooldown и шлёт алерт
            self.assertTrue(sp_mod._handle_spotify_api_error(Exception("invalid_client: Invalid client")))
            self.assertFalse(sp_mod.is_spotify_api_available())
            mock_notify.assert_called_once()
            self.assertEqual(sp_mod.search_spotify_sync("daft punk"), [])

    def test_embed_track_fallback_parses_next_data(self):
        next_data = {
            "props": {
                "pageProps": {
                    "state": {
                        "data": {
                            "entity": {
                                "name": "Blinding Lights",
                                "artists": [{"name": "The Weeknd"}],
                                "duration": 200040,
                                "visualIdentity": {
                                    "image": [
                                        {"url": "https://cdn.example/640.jpg"},
                                        {"url": "https://cdn.example/300.jpg"},
                                    ]
                                },
                            }
                        }
                    }
                }
            }
        }
        fake_html = f'<html><script id="__NEXT_DATA__">{json.dumps(next_data)}</script></html>'
        mock_resp = MagicMock(status_code=200, text=fake_html)

        with patch.object(sp_mod.requests, "get", return_value=mock_resp):
            meta = sp_mod._inspect_spotify_embed_track_sync("0VjIjW4GlUZAMYd2vXMi3b")

        self.assertIsNotNone(meta)
        self.assertEqual(meta["type"], "track")
        self.assertEqual(meta["title"], "Blinding Lights")
        self.assertEqual(meta["performer"], "The Weeknd")
        self.assertEqual(meta["duration_sec"], 200)
        self.assertEqual(meta["cover_url"], "https://cdn.example/640.jpg")
        self.assertEqual(meta["thumb_url"], "https://cdn.example/300.jpg")

    def test_embed_track_fallback_uses_oembed_when_embed_fails(self):
        embed_resp = MagicMock(status_code=500, text="")
        oembed_resp = MagicMock(status_code=200)
        oembed_resp.json.return_value = {
            "title": "Instant Crush",
            "thumbnail_url": "https://cdn.example/thumb.jpg",
        }

        with patch.object(sp_mod.requests, "get", side_effect=[embed_resp, oembed_resp]):
            meta = sp_mod._inspect_spotify_embed_track_sync("2cGxRwrMyEDy8dE8R5syCM")

        self.assertIsNotNone(meta)
        self.assertEqual(meta["title"], "Instant Crush")
        self.assertEqual(meta["cover_url"], "https://cdn.example/thumb.jpg")

    def test_embed_collection_fallback_parses_tracks(self):
        next_data = {
            "props": {
                "pageProps": {
                    "state": {
                        "data": {
                            "entity": {
                                "name": "Night Drive",
                                "coverArt": {"sources": [{"url": "https://cdn.example/pl.jpg"}]},
                                "trackList": [
                                    {
                                        "uri": "spotify:track:abc123",
                                        "title": "Midnight City",
                                        "subtitle": "M83",
                                        "duration": 243000,
                                    },
                                    {
                                        "uri": "spotify:track:def456",
                                        "title": "Nightcall",
                                        "subtitle": "Kavinsky",
                                        "duration": 258000,
                                    },
                                ],
                            }
                        }
                    }
                }
            }
        }
        fake_html = f'<html><script id="__NEXT_DATA__">{json.dumps(next_data)}</script></html>'
        mock_resp = MagicMock(status_code=200, text=fake_html)

        with patch.object(sp_mod.requests, "get", return_value=mock_resp), patch.object(
            sp_mod, "_enrich_embed_playlist_tracks_sync"
        ), patch.object(sp_mod, "find_blacklisted_artist", return_value=None):
            res = sp_mod._inspect_spotify_embed_collection_sync("playlist", "pl123", max_tracks=10)

        self.assertIsNotNone(res)
        self.assertEqual(res["title"], "Night Drive")
        self.assertEqual(res["total_tracks"], 2)
        self.assertEqual(len(res["tracks"]), 2)
        self.assertEqual(res["tracks"][0]["title"], "Midnight City")
        self.assertEqual(res["tracks"][1]["performer"], "Kavinsky")

    def test_deezer_search_and_inspect_fallback(self):
        fake_search = {
            "data": [
                {
                    "id": 3135556,
                    "title": "Harder, Better, Faster, Stronger",
                    "duration": 224,
                    "artist": {"name": "Daft Punk"},
                    "album": {
                        "title": "Discovery",
                        "cover_xl": "https://cdn.deezer.com/xl.jpg",
                        "cover_medium": "https://cdn.deezer.com/med.jpg",
                    },
                }
            ]
        }
        mock_search_resp = MagicMock(status_code=200)
        mock_search_resp.json.return_value = fake_search

        with patch.object(sp_mod._deezer_http, "get", return_value=mock_search_resp):
            results = sp_mod.search_deezer_sync("Daft Punk Harder", limit=5, offset=0)

        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["source"], "deezer")
        self.assertEqual(results[0]["url"], "https://www.deezer.com/track/3135556")
        self.assertEqual(results[0]["performer"], "Daft Punk")
        self.assertEqual(results[0]["album"], "Discovery")
        self.assertEqual(results[0]["duration"], "3:44")
        self.assertEqual(results[0]["cover_url"], "https://cdn.deezer.com/xl.jpg")

        fake_track = {
            "id": 3135556,
            "title": "Harder, Better, Faster, Stronger",
            "duration": 224,
            "isrc": "GBDUW0000059",
            "contributors": [{"name": "Daft Punk"}],
            "album": {
                "title": "Discovery",
                "cover_xl": "https://cdn.deezer.com/xl.jpg",
                "cover_medium": "https://cdn.deezer.com/med.jpg",
            },
        }
        mock_track_resp = MagicMock(status_code=200)
        mock_track_resp.json.return_value = fake_track

        with patch.object(sp_mod._deezer_http, "get", return_value=mock_track_resp):
            meta = sp_mod.inspect_spotify_metadata_sync("https://www.deezer.com/track/3135556")

        self.assertIsNotNone(meta)
        self.assertEqual(meta["type"], "track")
        self.assertEqual(meta["isrc"], "GBDUW0000059")
        self.assertEqual(meta["album"], "Discovery")
        self.assertEqual(meta["duration_sec"], 224)


if __name__ == "__main__":
    unittest.main()
