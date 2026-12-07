import json
import os
from datetime import datetime, timezone
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
MODULE = runpy.run_path(str(ROOT / "collector" / "ai-usage-allocation"))
REPORT = MODULE["REPORT"]
JUN = datetime(2026, 7, 1, 12, tzinfo=timezone.utc)
TEST_POOLS = {
    "seat-a": {"id": "seat-a", "label": "Seat A", "provider": "openai", "fee_minor": 20_000,
               "currency": "USD", "effective_month": "2026-06"},
    "seat-b": {"id": "seat-b", "label": "Seat B", "provider": "openai", "fee_minor": 70_000,
               "currency": "ILS", "effective_month": "2026-06"},
}
ALIASES = {("openai", "a@example.invalid"): "seat-a", ("openai", "b@example.invalid"): "seat-b"}
CONSUMERS = {"external": {"name": "External", "group": "external"}, "local": {"name": "Local", "group": "own"}}
PRICES = {"fixture-model": {"in": 1, "out": 1}}


def attempt(client="external", account="a@example.invalid", tokens=1500, ts="2026-06-15T12:00:00Z", **changes):
    return {"model": "fixture-model", "via": "proxy", "provider": "codex", "account": account,
            "auth_type": "oauth", "client": client, "billing_mode": "included", "ts": ts,
            "in_uncached": tokens, "cache_read": 0, "cache_write": 0, "out_total": 0,
            "failed": False, **changes}


def allocate(rows, when=JUN):
    return MODULE["aggregate"](rows, (TEST_POOLS, ALIASES, CONSUMERS), "2026-06", "2026-06-15", when, {}, PRICES)


class AllocationTests(unittest.TestCase):
    def test_fee_is_per_account_and_unknown_is_in_denominator(self):
        result = allocate([attempt(), attempt("local", tokens=10000), attempt("unrecognized", tokens=3500),
                           attempt(account="b@example.invalid", tokens=800)])
        first, second = result["pools"]
        external = next(r for r in first["lines"] if r["client"] == "external")
        self.assertEqual(external["share"], "0.1")
        self.assertEqual(external["modeled_minor"], 2000)
        self.assertEqual(external["due_minor"], 2000)
        self.assertEqual(second["lines"][0]["due_minor"], 70000)
        self.assertEqual(first["counts"]["requests"], 3)
        self.assertNotIn("unrecognized", str(result))

    def test_unobserved_funding_or_price_does_not_become_payable(self):
        rows = [attempt(billing_mode=None),
                attempt("local", out_total=None),
                {**attempt("local"), "model": "unknown-model"}]
        result = allocate(rows)
        first = result["pools"][0]
        self.assertEqual(first["counts"]["funding_unknown"], 1)
        self.assertEqual(first["counts"]["price_unknown"], 2)
        self.assertTrue(all(r["due_minor"] is None for r in first["lines"]))
        self.assertEqual(first["lines"][0]["modeled_minor"], 20000)
        self.assertTrue(all(r["due_minor"] is None for r in allocate([attempt()], datetime(2026, 6, 16, tzinfo=timezone.utc))["pools"][0]["lines"]))

    def test_failed_attempt_with_incomplete_usage_blocks_payable_amount(self):
        incomplete = {**attempt("local", ledger_schema_version=2, schema=2, quality="partial"), "failed": True}
        pool = allocate([attempt(), incomplete])["pools"][0]
        self.assertEqual(pool["counts"]["price_unknown"], 1)
        self.assertEqual(pool["lines"][0]["modeled_minor"], 20000)
        self.assertIsNone(pool["lines"][0]["due_minor"])

    def test_metered_and_unknown_auth_are_not_allocated(self):
        rows = [attempt(), attempt(billing_mode="metered"), attempt(auth_type="api_key"),
                attempt(auth_type=None, billing_mode=None), attempt(account="no-alias@example.invalid")]
        result = allocate(rows)
        first = result["pools"][0]
        self.assertEqual(first["counts"]["requests"], 1)
        self.assertEqual(result["unresolved"]["openai"]["explicit_metered_or_api_key"], 2)
        self.assertEqual(result["unresolved"]["openai"]["unlinked_requests"], 2)
        self.assertIsNone(first["lines"][0]["due_minor"])

    def test_join_keeps_proxy_key_and_websocket_turns_are_distinct(self):
        first = attempt(request_id="websocket-connection", correlation_id="turn-one", attempt_number=1,
                        upstream_request_id="upstream-one", in_uncached=None)
        next_turn = attempt(request_id="websocket-connection", correlation_id="turn-two", attempt_number=1,
                            ts="2026-06-15T12:00:01Z")
        native = {"ts": "2026-06-15T12:00:00Z", "via": "direct", "native_kind": "codex",
                  "native_message_id": "native-one", "upstream_request_id": "upstream-one",
                  "model": "fixture-model", "in_uncached": 1500, "cache_read": 0, "cache_write": 0,
                  "out_total": 0, "failed": False}
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "ledger-2026-06.jsonl"
            source.write_text("".join(json.dumps(row) + "\n" for row in [first, next_turn, native, next_turn]))
            rows_for = REPORT["rows_for"]
            previous = rows_for.__globals__["LEDGER_DIR"]
            try:
                rows_for.__globals__["LEDGER_DIR"] = directory
                rows = list(rows_for(None, keymap={}, include_proxy_attribution=True))
                plain = list(rows_for(None, keymap={}))
            finally:
                rows_for.__globals__["LEDGER_DIR"] = previous
        self.assertEqual(len(rows), 2)
        self.assertNotIn("proxy_attribution", next(r for r in plain if r["via"] == "direct"))
        self.assertEqual(next(r for r in rows if r["via"] == "direct")["proxy_attribution"]["client"], "external")
        result = allocate(rows)
        self.assertEqual(result["pools"][0]["lines"][0]["client"], "external")
        self.assertEqual(result["pools"][0]["counts"]["requests"], 2)
        self.assertEqual(result["pools"][0]["counts"]["api_micro"], 3000)

    def test_cli_reconciles_adjacent_month_before_allocating_fees(self):
        winner = attempt(ts="2025-08-20T12:00:00Z", upstream_request_id="same-call",
                         ledger_schema_version=2, schema=2, quality="complete")
        copy = attempt(tokens=4000, ts="2025-09-05T12:00:00Z", upstream_request_id="same-call")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "ledger-2025-08.jsonl").write_text(json.dumps(winner) + "\n")
            (root / "ledger-2025-09.jsonl").write_text(json.dumps(copy) + "\n")
            (root / "pricing.yml").write_text(json.dumps({"models": PRICES}))
            (root / "policy.json").write_text(json.dumps({
                "pools": [{**TEST_POOLS["seat-a"], "effective_month": "2025-08",
                           "accounts": ["a@example.invalid"]}],
                "consumers": CONSUMERS,
            }))
            env = {
                **os.environ, "AI_USAGE_LEDGER_DIR": directory, "AI_USAGE_TIMEZONE": "UTC",
                "AI_USAGE_PRICING": str(root / "pricing.yml"), "AI_USAGE_KEYMAP": str(root / "no-keymap"),
                "AI_USAGE_ROUTING_DB": "",
            }

            def pool_for(day):
                output = subprocess.check_output([
                    sys.executable, str(ROOT / "collector" / "ai-usage-allocation"),
                    "--policy", str(root / "policy.json"), "--day", day,
                ], env=env, text=True)
                return json.loads(output)["pools"][0]

            august = pool_for("2025-08-20")
            self.assertEqual(august["counts"]["requests"], 1)
            self.assertEqual(august["lines"][0]["due_minor"], 20000)
            september = pool_for("2025-09-05")
            self.assertEqual(september["counts"].get("requests", 0), 0)
            self.assertEqual(september["lines"], [])

    def test_verified_openai_standard_rates_and_unknown_cache_write(self):
        import yaml
        pricing = yaml.safe_load((ROOT / "collector" / "pricing.default.yml").read_text())
        price = pricing["models"]["gpt-6.2-sol"]
        self.assertAlmostEqual(REPORT["list_cost"](price, {
            "in_uncached": 100_000, "cache_read": 100_000, "cache_write": 0, "out_total": 10_000,
        }, pricing["defaults"]), 0.31)
        self.assertAlmostEqual(REPORT["list_cost"](price, {
            "in_uncached": 200_000, "cache_read": 100_000, "cache_write": 0, "out_total": 10_000,
        }, pricing["defaults"]), 0.97)
        self.assertIsNone(REPORT["list_cost"](price, {
            "in_uncached": 100_000, "cache_read": 100_000, "cache_write": 10, "out_total": 10_000,
        }, pricing["defaults"]))

    def test_rounding_preserves_subscription_fee(self):
        result = MODULE["split_minor"](100, {"c": 1, "a": 1, "b": 1})
        self.assertEqual(result, {"a": 34, "b": 33, "c": 33})

    def test_saved_report_renders_with_partial_unlinked_counters(self):
        result = allocate([attempt(auth_type=None, billing_mode=None)])
        rendered = MODULE["report_html"](json.loads(json.dumps(result)))
        self.assertIn("Аккаунт не установлен", rendered)

    def test_html_does_not_include_untrusted_raw_fields(self):
        result = allocate([attempt(client="<script>unknown</script>", model="sk-unrecognized-example"),
                           attempt(model="fixture-model:sk-untrusted-suffix")])
        html = MODULE["report_html"](result)
        self.assertNotIn("sk-unrecognized-example", html)
        self.assertNotIn("sk-untrusted-suffix", json.dumps(result))
        self.assertIn("fixture-model", html)
        self.assertNotIn("<script>", html)
        self.assertIn("Без привязки", html)


if __name__ == "__main__":
    unittest.main()
