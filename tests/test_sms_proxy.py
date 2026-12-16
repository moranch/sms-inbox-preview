import hashlib
import io
import json
import socket
import unittest
from email.message import Message
from unittest.mock import Mock, patch
from urllib.error import HTTPError
import sms_proxy as sms


class Response:
    def __init__(self, data): self.data = data
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def read(self, length): return json.dumps(self.data).encode()[:length]


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.key = patch.object(sms, "api_key", return_value="private-test-key")
        self.key.start()
        self.addCleanup(self.key.stop)
        self.network = patch.object(sms, "build_opener")
        self.opener = self.network.start().return_value
        self.addCleanup(self.network.stop)
        sms._config, sms._config_until = None, 0
        sms._card_locks.clear()

    def reply(self, value): self.opener.open.return_value = Response(value)

    def test_start_then_status_keep_session_and_code(self):
        session = "session_" + "x" * 28
        self.reply({"session": session, "attempt": 1, "phoneNumber": "12025550148",
                    "status": "active", "consumed": False, "unused_secret": "not-for-client"})
        status, value, retry = sms.call("store/start", {"card": "TEST_CARD", "channel": "channel1"})
        self.assertEqual((status, retry), (200, 0))
        self.assertEqual(value["session"], session)
        self.assertNotIn("unused_secret", value)
        outgoing = self.opener.open.call_args.args[0]
        self.assertEqual(outgoing.get_header("Authorization"), "Bearer private-test-key")
        self.assertEqual(json.loads(outgoing.data)["card"], "TEST_CARD")
        self.reply({"status": "ok", "code": "654321", "phone": "12025550148", "consumed": True})
        status, value, _ = sms.call("store/status", {"card": "TEST_CARD", "session": session})
        self.assertEqual(status, 200)
        self.assertEqual(value["code"], "654321")
        self.assertTrue(value["consumed"])

    def test_rotate_requires_latest_attempt(self):
        code, _, _ = sms.call("store/rotate", {"card": "TEST_CARD"})
        self.assertEqual(code, 422)
        self.opener.open.assert_not_called()
        self.reply({"attempt": 2, "waitingCancellation": True, "switchInSeconds": 12})
        code, value, _ = sms.call("store/rotate", {"card": "TEST_CARD", "expectedAttempt": 1, "channel": "channel2"})
        self.assertEqual(code, 200)
        self.assertTrue(value["waitingCancellation"])
        self.assertEqual(value["switchInSeconds"], 12)

    def test_rebind_start_and_terminal_state(self):
        self.reply({"session": "s"*32, "status": "wait", "phone": "12025550148",
                    "pollAfter": 3, "terminal": False, "consumed": False, "canCancel": False})
        code, value, _ = sms.call("rebind/start", {"card": "NEW_CARD", "phone": "+12025550148"})
        self.assertEqual(code, 200)
        self.assertFalse(value["terminal"])
        self.reply({"status": "ok", "code": "908172", "terminal": True, "consumed": True})
        code, value, _ = sms.call("rebind/status", {"card": "NEW_CARD", "session": "s"*32})
        self.assertEqual(code, 200)
        self.assertTrue(value["terminal"])

    def test_config_keeps_maintenance_and_channel_availability(self):
        self.reply({"poll_seconds": 5, "rotate_seconds": 2, "max_attempts": 0, "maintenance": True,
                    "channels": [{"id": "channel1", "enabled": True}, {"id": "channel2", "enabled": False}]})
        first = sms.call("store/config")
        second = sms.call("store/config")
        self.assertEqual(first, second)
        self.opener.open.assert_called_once()
        self.assertTrue(first[1]["maintenance"])
        self.assertFalse(first[1]["channels"][1]["enabled"])
        self.assertEqual(first[1]["max_attempts"], 0)
        self.assertNotIn("private-test-key", json.dumps(first))

    def test_lookup_preserves_unknown_expiry(self):
        self.reply({"phones": [{"phone": "12025550148", "expires_at": None, "expiry_known": False, "usable": False,
                                "secret": "not-for-client"}], "secondary_sms_supported": True})
        code, value, _ = sms.call("rebind/lookup", {"card": "TEST_CARD"})
        self.assertEqual(code, 200)
        self.assertIsNone(value["phones"][0]["expires_at"])
        self.assertNotIn("secret", value["phones"][0])

    def test_country_options_and_selected_country(self):
        self.reply({"poll_seconds": 5, "channels": [{"id": "channel2", "enabled": True,
                    "default_country": 16, "countries": [{"id": 187, "name": "美国"}, {"id": 16, "name": "英国"}, {"id": 999}]}]})
        config = sms.call("store/config")[1]
        self.assertEqual([country["id"] for country in config["channels"][0]["countries"]], [187, 16])
        self.assertEqual(config["channels"][0]["default_country"], 16)
        self.reply({"status": "active", "phone": "447700900123", "country": 16})
        code, result, _ = sms.call("store/start", {"card": "TEST_CARD", "channel": "channel2", "country": 16})
        self.assertEqual(code, 200)
        self.assertEqual(result["country"], 16)
        self.assertEqual(json.loads(self.opener.open.call_args.args[0].data)["country"], 16)
        for country in (True, "16", 999):
            self.assertEqual(sms.call("store/start", {"card": "TEST_CARD", "country": country})[0], 422)

    def test_bad_input_and_unknown_routes_never_reach_network(self):
        for route, data in [
            ("store/start", {"card": "has space"}),
            ("store/start", {"card": "TEST_CARD", "channel": "http://evil"}),
            ("store/start", {"card": "TEST_CARD", "api_key": "wrong"}),
            ("store/rotate", {"card": "TEST_CARD", "expectedAttempt": True}),
            ("rebind/start", {"card": "TEST_CARD", "phone": "invalid"}),
        ]:
            self.assertEqual(sms.call(route, data)[0], 422)
        self.assertEqual(sms.call("../../secret", {})[0], 404)
        self.opener.open.assert_not_called()

    def test_timeout_does_not_repeat_mutating_request(self):
        self.opener.open.side_effect = socket.timeout("private-test-key TEST_CARD")
        code, value, _ = sms.call("store/start", {"card": "TEST_CARD"})
        self.assertEqual(code, 504)
        self.assertTrue(value["uncertain"])
        self.opener.open.assert_called_once()
        self.assertNotIn("TEST_CARD", json.dumps(value))
        self.assertNotIn("private-test-key", json.dumps(value))

    def test_rate_limit_and_secret_redaction(self):
        headers = Message()
        headers["Retry-After"] = "17"
        self.opener.open.side_effect = HTTPError("fixed", 429, "limited", headers,
            io.BytesIO(b'{"detail":"private-test-key TEST_CARD sk_live_hidden"}'))
        code, value, retry = sms.call("store/start", {"card": "TEST_CARD"})
        self.assertEqual((code, retry), (429, 17))
        self.assertFalse(value["uncertain"])
        for secret in ("private-test-key", "TEST_CARD", "sk_live_hidden"):
            self.assertNotIn(secret, json.dumps(value))

    def test_concurrent_card_request_is_rejected(self):
        lock = sms.Lock()
        lock.acquire()
        sms._card_locks[hashlib.sha256(b"TEST_CARD").hexdigest()] = lock
        self.assertEqual(sms.call("store/start", {"card": "TEST_CARD"})[0], 409)
        self.opener.open.assert_not_called()
        lock.release()

    def test_missing_key_is_explicit(self):
        with patch.object(sms, "api_key", return_value=""):
            self.assertEqual(sms.call("store/config")[0], 503)
        self.opener.open.assert_not_called()

    def test_invalid_success_response_is_not_accepted_as_a_number(self):
        self.reply({"status_code": 200})
        code, value, _ = sms.call("store/start", {"card": "TEST_CARD"})
        self.assertEqual(code, 504)
        self.assertTrue(value["uncertain"])


if __name__ == "__main__":
    unittest.main()
