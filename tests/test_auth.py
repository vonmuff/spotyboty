import time
import unittest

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


if __name__ == "__main__":
    unittest.main()
