"""Recovery tests for the JSONL history importer using synthetic ledgers and deliveries."""
from contextlib import closing, redirect_stdout, redirect_stderr
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

BACKFILL = runpy.run_path(str(Path(__file__).resolve().parents[1] / "collector" / "ai-usage-backfill"))
INGEST = BACKFILL["INGEST"]
ENDPOINT = "https://example.test/api/usage/ingest"
TENANT = "11111111-1111-4111-8111-111111111111"


class Interrupted(BaseException):
    pass


class BackfillTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.outbox = self.root / "history.sqlite"
        self.source = self.root / "ledger-2026-12.jsonl"
        self.partition = INGEST["partition_id"]("fixture", self.source.name)
        self.valid = b'{"via":"proxy","model":"priced","account":"sk-fixture-value","out_total":12}\n'

    def connect(self):
        return closing(INGEST["open_outbox"](self.outbox, ENDPOINT, TENANT))

    def run_history(self, send, max_batches=20, *, extend=False):
        with self.connect() as db, self.source.open("rb") as source:
            return BACKFILL["run"](db, {self.partition: source}, send, max_batches=max_batches, extend=extend)

    def test_lost_acknowledgment_resumes_frozen_history_while_live_catches_up(self):
        malformed = b'broken sk-fixture-row\n'
        frozen = self.valid * 250 + malformed + self.valid
        self.source.write_bytes(frozen + self.valid[:-1])
        delivered, sent = set(), []

        def commit(payload):
            sent.append(payload)
            delivered.update((row["sourceId"], row["sourceEventId"]) for row in json.loads(payload)["observations"])

        def lose_acknowledgment(payload):
            commit(payload)
            raise Interrupted()

        with self.assertRaises(Interrupted):
            self.run_history(lose_acknowledgment, max_batches=1)
        self.assertEqual(len(delivered), 250)
        self.assertNotIn(b"sk-fixture", self.outbox.read_bytes())
        with self.source.open("ab") as source:
            source.write(b"\n" + self.valid)

        result = self.run_history(commit, max_batches=1)
        self.assertFalse(result.done)
        self.assertEqual((result.delivered, result.dead_lettered), (1, 0))
        self.assertEqual(sent[0], sent[1])
        self.assertEqual(len(delivered), 250)
        self.assertTrue(self.run_history(commit, max_batches=1).done)
        self.assertEqual(len(delivered), 251)
        self.assertTrue(self.run_history(commit).done)
        self.assertEqual(len(sent), 3)
        with self.connect() as db:
            self.assertEqual(list(BACKFILL["report"](db)), [
                {"type": "delivery", "pending_batches": 0, "dead_letter_batches": 0},
                {"type": "partition", "partition_id": self.partition, "watermark": len(frozen),
                 "sha256": sha256(frozen).hexdigest(), "captured_offset": len(frozen)},
                {"type": "rejected_row", "partition_id": self.partition, "byte_offset": 250 * len(self.valid),
                 "byte_length": len(malformed), "reason": "invalid_json"},
            ])

        # A concurrent/restarted Stage 2 writer can replay the same offsets using the same namespace.
        with closing(INGEST["open_outbox"](self.root / "live.sqlite", ENDPOINT, TENANT)) as live:
            other = self.root / "live-ledger"
            # In the live format malformed rows stop capture. Test live overlap on a complete,
            # valid snapshot through the first 250 historic observations.
            other.write_bytes(self.valid * 250)
            self.assertEqual(INGEST["capture"](live, other, self.partition), 250)
            INGEST["drain"](live, commit)
        self.assertEqual(len(delivered), 251)
        self.assertTrue(self.run_history(commit, extend=True).done)
        self.assertEqual(len(delivered), 253)
        with self.connect() as db:
            self.assertIn({
                "type": "previous_watermark", "partition_id": self.partition,
                "watermark": len(frozen), "sha256": sha256(frozen).hexdigest(),
            }, list(BACKFILL["report"](db)))

    def test_capture_rolls_back_rejection_payload_and_cursor_together(self):
        self.source.write_bytes(b'bad\n' + self.valid)
        with self.connect() as db, self.source.open("rb") as source:
            BACKFILL["initialize"](db)
            BACKFILL["freeze"](db, {self.partition: source})
            db.execute("""
                CREATE TRIGGER fail BEFORE UPDATE ON backfill_partitions
                BEGIN SELECT raise(ABORT, 'test interruption'); END
            """)
            with self.assertRaises(INGEST["sqlite3"].IntegrityError):
                BACKFILL["capture_batch"](db, source, self.partition, self.source.stat().st_size, 0)
            self.assertEqual(db.execute("SELECT cursor FROM backfill_partitions").fetchone(), (0,))
            self.assertEqual(db.execute("SELECT count(*) FROM outbox").fetchone(), (0,))
            self.assertEqual(db.execute("SELECT count(*) FROM backfill_rejections").fetchone(), (0,))
            db.execute("DROP TRIGGER fail")
        sends = []
        self.assertTrue(self.run_history(sends.append).done)
        self.assertEqual(len(sends), 1)

    def test_resume_refuses_a_mutated_prefix_before_resending(self):
        self.source.write_bytes(self.valid * 251)
        with self.assertRaises(Interrupted):
            self.run_history(lambda _: (_ for _ in ()).throw(Interrupted()), max_batches=1)
        with self.source.open("r+b") as source:
            source.seek(3)
            source.write(b"x")
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            self.run_history(lambda _: self.fail("sent from an invalidated snapshot"), max_batches=1)
        with self.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM outbox").fetchone(), (1,))

    def test_malformed_and_oversized_rows_are_reported_and_later_rows_continue(self):
        invalid = [
            b'[]\n', b'{"via":"unknown"}\n',
            b'x' * (INGEST["MAX_LINE_BYTES"] + 1) + b'\n',
        ]
        self.source.write_bytes(b"".join(invalid) + self.valid)
        sends = []
        self.assertTrue(self.run_history(sends.append).done)
        self.assertEqual(len(json.loads(sends[0])["observations"]), 1)
        with self.connect() as db:
            issues = list(BACKFILL["report"](db))[2:]
            self.assertEqual([row["reason"] for row in issues], [
                "invalid_source", "invalid_source", "line_too_large",
            ])
            self.assertEqual([row["byte_length"] for row in issues], list(map(len, invalid)))

    def test_anomalous_rows_use_live_acceptance_and_report_warnings(self):
        rows = [
            b'{"via":"proxy","out_total":-2}\n',
            b'{"via":"proxy","out_total":12.0}\n',
            b'{"via":"proxy","out_total":9223372036854775808}\n',
            b'{"via":"proxy","out_total":NaN,"status":Infinity,"extra":"\\ud800"}\n',
            b'{"via":"proxy","ts":42,"account":17}\n',
            b'{"via":"proxy","terminal":"malformed"}\n',
        ]
        self.source.write_bytes(b"".join(rows))
        history, live = [], []
        self.assertTrue(self.run_history(history.append).done)
        with closing(INGEST["open_outbox"](self.root / "live.sqlite", ENDPOINT, TENANT)) as db:
            self.assertEqual(INGEST["capture"](db, self.source, self.partition), len(rows))
            INGEST["drain"](db, live.append)
        self.assertEqual(history, live)
        self.assertEqual(len(json.loads(history[0])["observations"]), len(rows))
        with self.connect() as db:
            warnings = list(BACKFILL["report"](db))[2:]
        self.assertTrue(all(row["type"] == "row_warning" for row in warnings))
        self.assertEqual([row["reason"] for row in warnings], [
            "omitted_token_count", "omitted_token_count", "omitted_token_count", "omitted_token_count",
            "invalid_observation_field", "unusable_timestamp", "invalid_terminal_marker",
        ])

    def cli(self, *args):
        with patch.object(sys, "argv", ["ai-usage-backfill", "--state", str(self.outbox), *args]), \
                redirect_stdout(io.StringIO()) as stdout:
            return BACKFILL["main"](), stdout.getvalue()

    def test_cli_reports_new_dead_letters_and_then_recovers(self):
        self.source.write_bytes(self.valid * 251)
        args = ("--endpoint", ENDPOINT, "--tenant", TENANT, "--partition", "fixture", str(self.source),
                "--max-batches", "1")
        conflict = HTTPError(ENDPOINT, 409, "test conflict", {}, None)
        with patch.dict(os.environ, {"ZECORI_INGEST_TOKEN": "fixture-token"}), \
                patch.dict(INGEST, {"deliver": lambda *args: None}):
            with patch.dict(INGEST, {"deliver": lambda *args: (_ for _ in ()).throw(conflict)}):
                code, output = self.cli(*args)
                self.assertEqual(code, 2)
                self.assertIn("pending", output)
            self.assertEqual(self.cli(*args)[0], 0)
            self.assertEqual(self.cli(*args)[0], 0)
        code, output = self.cli("--report")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output.splitlines()[0])["dead_letter_batches"], 1)

    def test_report_reads_legacy_state_without_migrating_it(self):
        with self.connect() as db:
            BACKFILL["initialize"](db)
            db.execute("DROP TABLE dead_letter")
        code, output = self.cli("--report")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output)["dead_letter_batches"], 0)
        with closing(INGEST["sqlite3"].connect(self.outbox)) as db:
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name = 'dead_letter'").fetchone())

    def test_cli_rejects_nonpositive_or_noninteger_batch_limits(self):
        for limit in ("0", "-2", "1.5"):
            with self.subTest(limit=limit), redirect_stderr(io.StringIO()) as error, self.assertRaises(SystemExit) as exit:
                self.cli("--max-batches", limit)
            self.assertEqual(exit.exception.code, 2)
            self.assertIn("--max-batches", error.getvalue())


if __name__ == "__main__":
    unittest.main()
