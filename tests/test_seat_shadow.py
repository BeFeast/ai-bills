"""Synthetic behavioral tests; no operational exports or account identities."""

from datetime import datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("seat_shadow", Path(__file__).parents[1] / "ops" / "seat_shadow.py")
shadow = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = shadow
SPEC.loader.exec_module(shadow)
UTC = timezone.utc
START = datetime(2030, 1, 1, tzinfo=UTC)


def observation(account, minutes, used, reset_days=7, **kwargs):
    return shadow.Observation(account, START + timedelta(minutes=minutes), used,
                              START + timedelta(days=reset_days), **kwargs)


class SeatShadowTests(unittest.TestCase):
    def test_source_precedence_and_duplicate_bucket(self):
        rows = [observation("seat-a", 1, 80, source="proxy_headers"),
                observation("seat-a", 2, 20, source="direct"),
                observation("seat-a", 3, 90, source="retained"),
                observation("seat-a", 4, 25, source="direct")]
        self.assertEqual(shadow.merged(rows)["seat-a"][0].used, 20)

    def test_decreases_do_not_manufacture_demand_and_initial_usage_is_fixed(self):
        rows = [observation("seat-a", t, value) for t, value in [(0, 50), (5, 40), (10, 60), (20, 70)]]
        demand = shadow.demand_series(shadow.merged(rows))
        self.assertAlmostEqual(sum(sum(value.values()) for value in demand.values()), 20)
        self.assertEqual(demand[START + timedelta(minutes=15)]["seat-a"], 5)
        simulation = shadow.replay(shadow.merged(rows), "edf_bound")
        self.assertEqual(simulation["end_used_pp"]["seat-a"], 70)

    def test_edf_spends_earlier_expiring_capacity_and_does_not_invent_work(self):
        day = 1440
        rows = [observation("seat-a", 3 * day, 0), observation("seat-b", 3 * day, 0, 10),
                observation("seat-a", 6 * day, 10), observation("seat-b", 6 * day, 50, 10),
                observation("seat-a", 7 * day - 5, 10), observation("seat-b", 7 * day - 5, 50, 10),
                observation("seat-a", 7 * day, 0, 14),
                observation("seat-a", 9 * day, 40, 14), observation("seat-b", 9 * day, 60, 10),
                observation("seat-b", 10 * day - 5, 60, 10),
                observation("seat-a", 10 * day, 40, 14), observation("seat-b", 10 * day, 0, 17)]
        report = shadow.evaluate(rows)
        summary = report["summary"]["all_closed"]
        self.assertEqual(summary["observed_unused_pp"], 130)
        self.assertAlmostEqual(summary["policies"]["edf_bound"]["unused_pp"], 90)
        simulation = report["replays"]["edf_bound"]
        self.assertAlmostEqual(simulation["served_pp"], 110)
        self.assertAlmostEqual(simulation["unserved_pp"], 0)
        self.assertEqual(len(report["windows"]), 4)

    def test_threshold_is_soft_and_overflow_remains_in_same_pool(self):
        rows = [observation("seat-a", 0, 96), observation("seat-b", 0, 95),
                observation("seat-a", 5, 100), observation("seat-b", 5, 100)]
        simulation = shadow.replay(shadow.merged(rows), "edf")
        self.assertEqual(simulation["end_used_pp"], {"seat-a": 100, "seat-b": 100})
        self.assertEqual(simulation["unserved_pp"], 0)

    def test_pacing_weights_remaining_quota_over_time(self):
        rows = [observation("seat-a", 0, 0), observation("seat-b", 0, 0, 14),
                observation("seat-a", 5, 30), observation("seat-b", 5, 0, 14)]
        simulation = shadow.replay(shadow.merged(rows), "pacing")
        self.assertAlmostEqual(simulation["end_used_pp"]["seat-a"], 20, delta=0.01)
        self.assertAlmostEqual(sum(simulation["end_used_pp"].values()), 30)

    def test_affinity_zero_preserves_observed_distribution(self):
        rows = [observation("seat-a", 0, 0), observation("seat-b", 0, 0),
                observation("seat-a", 5, 10), observation("seat-b", 5, 50)]
        simulation = shadow.replay(shadow.merged(rows), "edf", steerable_fraction=0)
        self.assertEqual(simulation["end_used_pp"], {"seat-a": 10, "seat-b": 50})
        self.assertEqual(simulation["served_pp"], 60)

    def test_later_account_is_not_available_before_first_sample(self):
        rows = [observation("seat-a", 0, 0, 14), observation("seat-a", 5, 50, 14),
                observation("seat-b", 10, 0), observation("seat-a", 10, 50, 14)]
        simulation = shadow.replay(shadow.merged(rows), "edf_bound")
        self.assertEqual(simulation["end_used_pp"], {"seat-a": 50, "seat-b": 0})

    def test_censoring_and_open_windows_do_not_become_closed_waste(self):
        rows = [observation("seat-a", 60, 0), observation("seat-a", 7 * 1440 - 5, 40),
                observation("seat-a", 7 * 1440, 0, 14), observation("seat-a", 7 * 1440 + 5, 20, 14)]
        report = shadow.evaluate(rows)
        self.assertEqual(report["summary"]["all_closed"]["observed_unused_pp"], 60)
        self.assertEqual(report["summary"]["complete_boundaries"]["windows"], 0)
        self.assertTrue(report["windows"][0]["left_censored"])
        self.assertIsNone(report["windows"][1]["observed_unused_pp"])
        self.assertFalse(report["fork_trigger"]["model_trigger_met"])

    def test_unstable_reset_schedule_is_rejected(self):
        rows = [observation("seat-a", 0, 0), observation("seat-a", 5, 20, 6),
                observation("seat-b", 8 * 1440, 0, 14)]
        with self.assertRaisesRegex(ValueError, "schedule"):
            shadow.evaluate(rows)

    def test_two_window_trigger_uses_net_delta_and_excludes_censoring(self):
        def window(delta, censored=False):
            return {"account": "seat-a", "reset_at": "synthetic", "included": True,
                    "left_censored": censored, "right_censored": False,
                    "policies": {"edf": {"delta_unused_pp": delta}}}
        self.assertTrue(shadow.two_window_signal([window(15), window(-5)], "edf"))
        self.assertFalse(shadow.two_window_signal([window(15), window(-6)], "edf"))
        self.assertFalse(shadow.two_window_signal([window(15, True), window(5)], "edf"))
        self.assertFalse(shadow.two_window_signal([window(20)], "edf"))

    def test_reset_after_last_grid_tick_is_still_closed_at_horizon(self):
        reset = START + timedelta(days=7, minutes=2)
        rows = [shadow.Observation("seat-a", START + timedelta(minutes=2), 10, reset),
                shadow.Observation("seat-a", reset - timedelta(minutes=3), 60, reset),
                shadow.Observation("seat-b", reset + timedelta(minutes=1), 0, reset + shadow.WEEK)]
        report = shadow.evaluate(rows)
        self.assertEqual(report["summary"]["all_closed"]["windows"], 1)
        self.assertAlmostEqual(report["summary"]["all_closed"]["policies"]["edf"]["unused_pp"], 40)

    def rejection_rows(self, duration=60, gap=5, explicit=True, peer_used=80):
        rows = [observation("seat-a", minute, 100, weekly_rejected=explicit)
                for minute in range(0, duration + 1, gap)]
        rows += [observation("seat-b", 0, 0), observation("seat-b", 7 * 1440 - 5, peer_used),
                 observation("seat-b", 7 * 1440, 0, 14)]
        return rows

    def test_rejection_trigger_needs_an_hour_and_twenty_pp_unused(self):
        report = shadow.evaluate(self.rejection_rows())
        self.assertTrue(report["fork_trigger"]["observed_rejection_trigger_met"])
        self.assertEqual(report["fork_trigger"]["rejection_evidence"][0]["hours"], 1)
        self.assertFalse(shadow.evaluate(self.rejection_rows(duration=55))["fork_trigger"]["observed_rejection_trigger_met"])
        self.assertFalse(shadow.evaluate(self.rejection_rows(peer_used=81))["fork_trigger"]["observed_rejection_trigger_met"])

    def test_missing_rejection_data_and_gaps_do_not_prove_rejection(self):
        for rows in (self.rejection_rows(explicit=None), self.rejection_rows(gap=30)):
            self.assertFalse(shadow.evaluate(rows)["fork_trigger"]["observed_rejection_trigger_met"])

    def test_two_short_rejection_runs_do_not_add_up_to_continuous_hour(self):
        rows = self.rejection_rows(duration=90)
        rows = [row for row in rows if not (row.account == "seat-a" and
                25 < (row.at - START).total_seconds() / 60 < 65)]
        self.assertFalse(shadow.evaluate(rows)["fork_trigger"]["observed_rejection_trigger_met"])

    def test_cold_picks_use_only_fresh_past_samples_and_preserve_warm_bindings(self):
        rows = [observation("seat-a", 0, 10), observation("seat-b", 0, 10, 14),
                observation("seat-a", 10, 100)]
        log = ("[2030-01-01 00:05:00] [id] session-affinity: cache miss, new binding | session=x auth=auth-b model=model-test\n"
               "[2030-01-01 00:06:00] [id] session-affinity: cache hit | session=x auth=auth-b model=model-test\n"
               "[2030-01-01 00:07:00] [id] session-affinity: subagent inherit | session=y auth=auth-b model=model-test\n"
               "[2030-01-01 00:11:00] [id] session-affinity: LCP cache miss, new binding | session=z auth=auth-a model=model-test\n"
               "[2030-01-01 00:30:00] [id] session-affinity: cache miss, new binding | session=w auth=auth-b model=model-test\n"
               "[2030-01-01 00:31:00] [id] session-affinity: cache miss, new binding | session=w auth=unmapped model=unrelated\n")
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "main.log"
            path.write_text(log)
            report = shadow.cold_picks(path, {"auth-a": "seat-a", "auth-b": "seat-b"}, UTC,
                                       rows, timedelta(minutes=15))
        self.assertEqual(len(report["decisions"]), 3)
        self.assertEqual(report["unmapped_lines"], 1)
        self.assertEqual(report["decisions"][0]["policies"]["edf"]["would_have_narrowed_to"], ["seat-a"])
        self.assertEqual(report["decisions"][1]["policies"]["edf"]["would_have_narrowed_to"], ["seat-b"])
        self.assertEqual(report["decisions"][2]["status"], "insufficient_fresh_data")
        self.assertIsNone(report["quota_delta_pp"])

    def test_csv_projection_rounding_and_timezone(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "quota.csv"
            path.write_text("account_key,source,observed_at,ok,wa,wa_reset,sd,sd_reset\n"
                            "seat-a,direct,2030-01-01T03:00:00+03:00,t,20,2030-01-08T00:00:00.2Z,,\n"
                            "seat-a,proxy_headers,2030-01-01T00:05:00Z,t,,,21,2030-01-08T00:01:00Z\n"
                            "seat-a,direct,2030-01-01T00:10:00Z,f,22,2030-01-08T00:00:00Z,,\n")
            rows = shadow.load_observations(path, 60)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0].at, START)
        self.assertEqual(rows[0].reset, rows[1].reset)
        self.assertEqual(rows[1].used, 21)

    def test_cold_pick_source_precedence_never_looks_ahead(self):
        rows = [observation("seat-a", 1, 20, source="proxy_headers"),
                observation("seat-a", 2, 100, source="direct"),
                observation("seat-a", 3, 20, source="proxy_headers"),
                observation("seat-b", 0, 10, 14)]
        log = "\n".join(f"[2030-01-01 00:0{minute}:30] session-affinity: cache miss, new binding | auth=auth-b model=test"
                          for minute in (1, 3))
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "main.log"
            path.write_text(log)
            report = shadow.cold_picks(path, {"auth-b": "seat-b"}, UTC, rows, timedelta(minutes=15))
        self.assertEqual(report["decisions"][0]["policies"]["edf"]["would_have_narrowed_to"], ["seat-a"])
        self.assertEqual(report["decisions"][1]["policies"]["edf"]["would_have_narrowed_to"], ["seat-b"])

    def test_nonfinite_out_of_range_and_naive_quota_inputs_fail(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "quota.csv"
            for pp, at in (("nan", "2030-01-01T00:00:00Z"), ("101", "2030-01-01T00:00:00Z"),
                           ("-1", "2030-01-01T00:00:00Z"), ("10", "2030-01-01T00:00:00")):
                path.write_text(f"account_key,observed_at,used_pp,reset_at\nseat-a,{at},{pp},2030-01-08T00:00:00Z\n")
                with self.assertRaises(ValueError):
                    shadow.load_observations(path)

    def test_cli_is_read_only_and_emits_json(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "quota.csv"
            content = ("account_key,observed_at,used_pp,reset_at\n"
                       "seat-a,2030-01-01T00:00:00Z,0,2030-01-08T00:00:00Z\n"
                       "seat-a,2030-01-01T00:05:00Z,10,2030-01-08T00:00:00Z\n")
            path.write_text(content)
            run = subprocess.run([sys.executable, str(SPEC.origin), "--quota-csv", str(path)],
                                 check=True, text=True, capture_output=True)
            report = json.loads(run.stdout)
            self.assertEqual(report["cold_picks"]["status"], "not_supplied")
            self.assertEqual(report["summary"]["all_closed"]["windows"], 0)
            self.assertEqual(path.read_text(), content)
            self.assertEqual(list(Path(temporary).iterdir()), [path])


if __name__ == "__main__":
    unittest.main()
