import random
import unittest
from unittest.mock import patch

import services.recommender as rec


class RecommenderEngineTests(unittest.TestCase):
    def test_extract_primary_artist_and_normalize(self):
        self.assertEqual(rec.extract_primary_artist("Daft Punk, Pharrell Williams"), "Daft Punk")
        self.assertEqual(rec.extract_primary_artist("The Weeknd feat. Gesaffelstein"), "The Weeknd")
        self.assertEqual(rec.extract_primary_artist("M83 & Kavinsky"), "M83")
        self.assertEqual(rec.normalize_key("  Midnight City! (2011) "), "midnight city 2011")

    def test_rank_filters_owned_blacklist_and_enforces_diversity(self):
        candidates = [
            # Уже в библиотеке пользователя -> должен отфильтроваться
            {
                "id": "1",
                "title": "Midnight City",
                "performer": "M83",
                "graph_score": 10.0,
                "rank": 900000,
                "seed_sources": ["Kavinsky"],
            },
            # В чёрном списке -> должен отфильтроваться
            {
                "id": "2",
                "title": "Blocked Track",
                "performer": "BadArtist",
                "graph_score": 9.5,
                "rank": 800000,
                "seed_sources": ["M83"],
            },
            # 3 трека одного артиста -> должно остаться максимум 2
            {
                "id": "3",
                "title": "Track A",
                "performer": "Gesaffelstein",
                "graph_score": 6.0,
                "rank": 700000,
                "seed_sources": ["M83", "Kavinsky"],
            },
            {
                "id": "4",
                "title": "Track B",
                "performer": "Gesaffelstein",
                "graph_score": 5.5,
                "rank": 650000,
                "seed_sources": ["M83"],
            },
            {
                "id": "5",
                "title": "Track C",
                "performer": "Gesaffelstein",
                "graph_score": 5.0,
                "rank": 600000,
                "seed_sources": ["M83"],
            },
            {
                "id": "6",
                "title": "Sunset",
                "performer": "The Midnight",
                "graph_score": 4.8,
                "rank": 500000,
                "seed_sources": ["Kavinsky"],
            },
        ]
        owned = {"m83|midnight city"}

        with patch.object(
            rec,
            "find_blacklisted_artist",
            side_effect=lambda name: "BadArtist" if "BadArtist" in name else None,
        ):
            res = rec.rank_and_select_candidates(
                candidates,
                owned_keys=owned,
                vibe="for_you",
                limit=10,
                max_per_artist=2,
                rng=random.Random(42),
            )

        ids = [x["id"] for x in res]
        self.assertNotIn("1", ids)
        self.assertNotIn("2", ids)
        self.assertNotIn("5", ids)  # 3-й трек Gesaffelstein отсечён по diversity
        self.assertEqual(ids, ["3", "4", "6"])
        self.assertIn("Matches M83 & Kavinsky", res[0]["reason"])

    def test_vibe_scoring_prefers_matching_bpm(self):
        slow = {
            "id": "10",
            "title": "Slow Dream",
            "performer": "Artist Slow",
            "graph_score": 4.0,
            "bpm": 86.0,
            "rank": 500000,
            "seed_sources": ["HOME"],
        }
        fast = {
            "id": "11",
            "title": "Turbo Drive",
            "performer": "Artist Fast",
            "graph_score": 4.0,
            "bpm": 132.0,
            "rank": 500000,
            "seed_sources": ["Kavinsky"],
        }

        with patch.object(rec, "find_blacklisted_artist", return_value=None):
            chill = rec.rank_and_select_candidates([slow, fast], set(), vibe="chill", rng=random.Random(1))
            energy = rec.rank_and_select_candidates([slow, fast], set(), vibe="energy", rng=random.Random(1))

        self.assertEqual(chill[0]["id"], "10")
        self.assertEqual(energy[0]["id"], "11")
        self.assertIn("86 BPM", chill[0]["reason"])
        self.assertIn("132 BPM", energy[0]["reason"])

    def test_exclude_ids_and_weighted_seed_sampling(self):
        candidates = [
            {"id": "100", "title": "Seen Track", "performer": "Artist A", "graph_score": 9.0, "rank": 500000},
            {"id": "101", "title": "Fresh Track", "performer": "Artist B", "graph_score": 4.0, "rank": 500000},
        ]
        with patch.object(rec, "find_blacklisted_artist", return_value=None):
            res = rec.rank_and_select_candidates(
                candidates,
                owned_keys=set(),
                exclude_ids={"100"},
                rng=random.Random(7),
            )
        self.assertEqual([x["id"] for x in res], ["101"])

        pool = [(f"Artist {i}", float(20 - i)) for i in range(15)]
        picked_default = rec.sample_seed_artists(pool, k=6, diversify=False, rng=random.Random(1))
        picked_refresh = rec.sample_seed_artists(pool, k=6, diversify=True, rng=random.Random(99))
        self.assertEqual(len(picked_default), 6)
        self.assertEqual(len(picked_refresh), 6)
        # Без diversify топ-3 всегда закреплены
        self.assertEqual([n for n, _ in picked_default[:3]], ["Artist 0", "Artist 1", "Artist 2"])
        # Все выбранные сиды уникальны
        self.assertEqual(len({n for n, _ in picked_refresh}), 6)


if __name__ == "__main__":
    unittest.main()
