import importlib.machinery
import importlib.util
import io
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

loader = importlib.machinery.SourceFileLoader("vast_collector", str(Path(__file__).parents[1] / "collector" / "ai-vast-balance"))
spec = importlib.util.spec_from_loader(loader.name, loader)
vast = importlib.util.module_from_spec(spec)
loader.exec_module(vast)

NOW = datetime(2026, 11, 24, 8, tzinfo=timezone.utc)
KEY = "test-only-vast-value"
USER = {"credit": 3.5, "balance": 0, "api_key": KEY, "email": "ignored@example.invalid"}
RUNNING = {"id": 321, "actual_status": "running", "label": "test job",
           "gpu_name": "RTX 4090", "num_gpus": 2, "dph_total": 1.5, "uptime_mins": 240,
           "start_date": NOW.timestamp() - 86400, "extra_env": {"secret": "omitted"}}
STOPPED = {"id": 322, "actual_status": "exited", "label": "stopped job"}


def page(instances, cursor=None):
    return {"success": True, "instances": instances, "next_token": cursor}


def reply(data):
    return io.BytesIO(json.dumps(data).encode())


class VastCollectorTests(unittest.TestCase):
    def test_credit_and_paginated_instance_fields(self):
        calls = []

        def request(req, timeout):
            self.assertEqual(req.get_method(), "GET")
            self.assertEqual(req.get_header("Authorization"), f"Bearer {KEY}")
            url = urlsplit(req.full_url)
            self.assertEqual(url.netloc, "console.vast.ai")
            self.assertNotIn(KEY, req.full_url)
            calls.append(url.path)
            if url.path.endswith("/users/current/"):
                return reply(USER)
            args = parse_qs(url.query)
            if "after_token" not in args:
                return reply(page([RUNNING, STOPPED], "page two&opaque"))
            self.assertEqual(args["after_token"], ["page two&opaque"])
            return reply(page([{**RUNNING, "id": 323, "label": KEY, "uptime_mins": None,
                                "start_date": NOW.timestamp() - 1800}]))

        data = vast.collect(KEY, None, request, NOW)
        self.assertEqual(calls, ["/api/v0/users/current/", "/api/v1/instances/", "/api/v1/instances/"])
        self.assertEqual(data["credit"], 3.5)
        self.assertEqual(data["credits"]["balanceUsd"], 3.5)
        self.assertEqual(data["instances"]["running"], [
            {"id": 321, "label": "test job", "gpu": "RTX 4090", "gpuCount": 2, "rateUsdPerHour": 1.5,
             "uptimeSeconds": 14400, "estimatedCostUsd": 6},
            {"id": 323, "label": "[redacted]", "gpu": "RTX 4090", "gpuCount": 2, "rateUsdPerHour": 1.5,
             "uptimeSeconds": 1800, "estimatedCostUsd": 0.75},
        ])
        self.assertNotIn(KEY, json.dumps(data))
        self.assertNotIn("omitted", json.dumps(data))

    def test_independent_failures_and_unknown_fields(self):
        def request(req, timeout):
            if req.full_url.endswith("/users/current/"):
                raise HTTPError(req.full_url, 403, KEY, {}, io.BytesIO(KEY.encode()))
            return reply(page([{**RUNNING, "dph_total": True, "uptime_mins": None, "start_date": None}]))

        result = vast.collect(KEY, None, request, NOW)
        self.assertEqual(result["credits"]["status"], 403)
        self.assertIsNone(result["credit"])
        self.assertTrue(result["instances"]["ok"])
        instance = result["instances"]["running"][0]
        for field in ("rateUsdPerHour", "uptimeSeconds", "estimatedCostUsd"):
            self.assertIsNone(instance[field])
        self.assertNotIn(KEY, json.dumps(result))

        def bad_list(req, timeout):
            return reply({"credit": -1.5} if req.full_url.endswith("/users/current/") else page([], "repeated"))

        result = vast.collect(KEY, None, bad_list, NOW)
        self.assertEqual(result["credit"], -1.5)
        self.assertFalse(result["instances"]["ok"])
        self.assertNotIn("running", result["instances"])
        result = vast.collect("", None, lambda *a: self.fail("Missing key must not fetch"), NOW)
        self.assertFalse(result["credits"]["ok"])
        self.assertFalse(result["instances"]["ok"])

    def test_projection_persists_across_runs_and_excludes_top_up_interval(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "vast.json"

            def collect(hours, credit):
                def request(req, timeout):
                    return reply({"credit": credit} if req.full_url.endswith("/users/current/") else page([]))
                return vast.collect(KEY, state, request, NOW + timedelta(hours=hours))["credits"]

            self.assertIsNone(collect(0, 10)["burnUsdPerDay"])
            self.assertEqual(collect(0.5, 9)["daysLeft"], None)
            first = collect(1, 8)
            self.assertEqual(first["burnUsdPerDay"], 48)
            self.assertAlmostEqual(first["daysLeft"], 8 / 48)
            self.assertEqual(collect(2, 20)["burnUsdPerDay"], 48)
            later = collect(3, 20)
            self.assertEqual(later["burnUsdPerDay"], 24)
            self.assertAlmostEqual(later["daysLeft"], 20 / 24)
            # Expired observations cannot carry an old burn rate into a new window.
            self.assertIsNone(collect(28, 20)["daysLeft"])
            self.assertEqual(collect(29, 20)["burnUsdPerDay"], 0)
            self.assertIsNone(collect(30, 20)["daysLeft"])


if __name__ == "__main__":
    unittest.main()
