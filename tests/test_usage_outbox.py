import io
import json
import multiprocessing
import os
from contextlib import closing
from http.client import RemoteDisconnected
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

INGEST = runpy.run_path(str(Path(__file__).resolve().parents[1] / "collector" / "ai-usage-ingest"))
capture, drain, deliver, open_outbox, digest = (INGEST[name] for name in (
    "capture", "drain", "deliver", "open_outbox", "digest",
))
ENDPOINT = "https://example.test/api/usage/ingest"
TENANT = "11111111-1111-4111-8111-111111111111"
PARTITION = "a" * 64


def crash_after_response(outbox, commits):
    with closing(open_outbox(outbox, ENDPOINT, TENANT)) as db:
        def send(payload):
            with commits.open("wb") as output:
                output.write(payload)
                output.flush()
                os.fsync(output.fileno())

        # Terminate after the send returns, before the DELETE can execute.
        db.set_trace_callback(lambda sql: os._exit(42) if sql.startswith("DELETE FROM outbox") else None)
        drain(db, send)


class Response(io.BytesIO):
    status = 200


class OutboxTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.outbox = self.root / "outbox.sqlite"
        self.source = self.root / "ledger.jsonl"
        self.row = {
            "via": "proxy", "ts": "2026-01-01T00:00:00.123456789Z",
            "model": "model-a", "ledger_schema_version": 2,
            "cache_read": 0, "upstream_request_id": "example-request",
            "api_key": "sk-fixture-key", "account": "sk-fixture-account",
        }

    def connect(self):
        return closing(open_outbox(self.outbox, ENDPOINT, TENANT))

    def pending(self, db):
        return db.execute("SELECT payload, failures, retry_at FROM outbox ORDER BY id").fetchall()

    def offset(self, db):
        return db.execute("SELECT byte_offset FROM checkpoints").fetchone()

    def write(self, count=1):
        self.source.write_text((json.dumps(self.row) + "\n") * count)

    def test_checkpoint_is_atomic_and_partial_line_replays(self):
        self.write()
        with closing(self.source.open("ab")) as source:
            source.write(json.dumps(self.row).encode())
        with self.connect() as db:
            db.execute("""
                CREATE TRIGGER segment_failure BEFORE INSERT ON checkpoints
                BEGIN SELECT raise(ABORT, 'fixture disk error'); END
            """)
            with self.assertRaises(sqlite3.IntegrityError):
                capture(db, self.source, PARTITION)
            self.assertEqual(self.pending(db), [])
            self.assertIsNone(self.offset(db))
            db.execute("DROP TRIGGER segment_failure")
            self.assertEqual(capture(db, self.source, PARTITION), 1)
        with self.connect() as db:
            self.assertEqual(capture(db, self.source, PARTITION), 0)
            with self.source.open("ab") as source:
                source.write(b"\n")
            self.assertEqual(capture(db, self.source, PARTITION), 1)
            self.assertEqual(self.offset(db), (self.source.stat().st_size,))
            first, second = [json.loads(payload)["observations"][0] for payload, *_ in self.pending(db)]
            self.assertNotEqual(first["sourceEventId"], second["sourceEventId"])
            self.assertEqual(first["upstreamIdentityHash"], second["upstreamIdentityHash"])
            self.assertEqual(first["observedAt"], "2026-01-01T00:00:00.123456Z")
            self.assertEqual(first["cacheRead"], "0")
            self.assertNotIn("inputUncached", first)
            self.assertFalse(first["tokenUsageKnown"])
            self.assertNotIn(b"sk-fixture", self.outbox.read_bytes())

    def test_restart_during_drain_replays_first_batch_then_sends_remaining_batch(self):
        self.write(251)
        with self.connect() as db:
            self.assertEqual(capture(db, self.source, PARTITION), 251)
            first, second = [record[0] for record in self.pending(db)]
        commits = self.root / "commit-receipt"
        process = multiprocessing.get_context("fork").Process(target=crash_after_response, args=(self.outbox, commits))
        process.start()
        process.join(10)
        if process.is_alive():
            process.kill()
            process.join()
        self.assertEqual(process.exitcode, 42)
        self.assertEqual(commits.read_bytes(), first)
        with self.connect() as db:
            self.assertEqual(capture(db, self.source, PARTITION), 0)
            replay = []
            self.assertEqual(drain(db, replay.append), (2, 0))
            self.assertEqual(replay, [first, second])
            self.assertEqual(self.pending(db), [])

    def test_http_outage_lost_response_and_wrong_receipt_are_retried(self):
        self.write()
        requests = []
        committed = set()

        def send(payload):
            deliver(ENDPOINT, TENANT, "fixture-bearer", payload)

        def open_request(request, *, timeout):
            requests.append(request.data)
            self.assertEqual(request.get_header("X-zecori-tenant"), TENANT)
            if len(requests) == 1:
                raise HTTPError(request.full_url, 503, "fixture database unavailable", {}, None)
            committed.update(row["sourceEventId"] for row in json.loads(request.data)["observations"])
            if len(requests) == 2:
                raise RemoteDisconnected()
            checksum = "wrong" if len(requests) == 3 else INGEST["digest"](request.data)
            return Response(json.dumps({"committed": True, "batchSha256": checksum}).encode())

        with patch("urllib.request.OpenerDirector.open", side_effect=open_request):
            with self.connect() as db:
                capture(db, self.source, PARTITION)
                self.assertEqual(drain(db, send, now=lambda: 10), (0, 0))
                self.assertEqual(self.pending(db)[0][1:], (1, 11.0))
            with self.connect() as db:
                self.assertEqual(drain(db, send, now=lambda: 10.5), (0, 0))
                self.assertEqual(len(requests), 1)
                self.assertEqual(drain(db, send, now=lambda: 11), (0, 0))
                self.assertEqual(self.pending(db)[0][1:], (2, 13.0))
                self.assertEqual(drain(db, send, now=lambda: 13), (0, 0))
                self.assertEqual(self.pending(db)[0][1:], (3, 17.0))
                self.assertEqual(drain(db, send, now=lambda: 17), (1, 0))
                self.assertEqual(self.pending(db), [])
        self.assertEqual(len(set(requests)), 1)
        self.assertEqual(len(committed), 1)

    def test_permanent_http_errors_dead_letter_without_blocking_the_queue(self):
        self.write(251)
        with self.connect() as db:
            self.assertEqual(capture(db, self.source, PARTITION), 251)
            first, second = [record[0] for record in self.pending(db)]

        def send(payload):
            raise HTTPError("https://example.test/api/usage/ingest", 409, "conflict", {}, None)

        with self.connect() as db:
            self.assertEqual(drain(db, send, max_batches=1), (0, 1))
            dead = db.execute("SELECT payload_sha256, observation_count, http_status FROM dead_letter").fetchone()
            self.assertEqual(dead, (digest(first), 250, 409))
            self.assertEqual(self.pending(db)[0][0], second)

    def test_outbox_rejects_another_destination_and_replaced_source(self):
        self.write()
        with self.connect() as db:
            capture(db, self.source, PARTITION)
            self.source.rename(self.root / "saved.jsonl")
            self.write()
            with self.assertRaisesRegex(ValueError, "replaced"):
                capture(db, self.source, PARTITION)
        with self.assertRaisesRegex(ValueError, "tenant changed"):
            open_outbox(self.outbox, ENDPOINT, "22222222-2222-4222-8222-222222222222")

    def test_permanent_error_keeps_unparseable_payload_and_does_not_stop_drain(self):
        malformed = [b'{"wrong_field":[]}', b'{"observations":5}', b'not JSON', b'\xff']
        with self.connect() as db:
            with db:
                db.executemany("INSERT INTO outbox(payload) VALUES (?)", ((value,) for value in malformed))
                db.execute("INSERT INTO outbox(payload) VALUES (?)", (b'{"observations":[]}',))

            def send(payload):
                if payload in malformed:
                    raise HTTPError(ENDPOINT, 400, "invalid batch", {}, None)

            self.assertEqual(drain(db, send), (1, len(malformed)))
            self.assertEqual(self.pending(db), [])
            self.assertEqual(db.execute("SELECT observation_count, payload FROM dead_letter ORDER BY id").fetchall(),
                             [(0, value) for value in malformed])


if __name__ == "__main__":
    unittest.main()
