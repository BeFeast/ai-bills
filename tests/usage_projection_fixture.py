"""Emit typed backfill payloads and the legacy rollup over the same synthetic history."""
from contextlib import ExitStack
import json
from pathlib import Path
import runpy
from shutil import copyfile
import sys
import tempfile
from unittest.mock import patch

from test_rollup_memory import FIXTURE, MODELS, NOW, PROJECTS, ROOT, report_module


def backfill_batches(backfill, stack, db_path, paths, *, expected_rejections=()):
    ingest = backfill["INGEST"]
    db = stack.enter_context(ingest["open_outbox"](db_path, "https://example.test/usage", "fixture-tenant"))
    sources = {
        ingest["partition_id"]("fixture", path.name): stack.enter_context(path.open("rb"))
        for path in paths
    }
    batches = []
    assert backfill["run"](db, sources, lambda payload: batches.append(json.loads(payload))).done
    rejections = tuple(item["reason"] for item in backfill["report"](db) if item["type"] == "rejected_row")
    assert rejections == expected_rejections, rejections
    return batches


def anomalous_replay(backfill, stack, state):
    # Expected Stage 2 wire values, independently of the current observation converter.
    source = state / "anomalies.jsonl"
    ingest = backfill["INGEST"]
    digest = ingest["digest"]
    cases = [
        ({"out_total": -2}, {"model": "priced"}),
        ({"out_total": 12.0}, {"model": "priced"}),
        ({"out_total": 9223372036854775808}, {
            "model": "priced",
            # The Stage 2 fingerprint includes nonnegative integers even when the typed counter is absent.
            "fingerprintHash": digest(b'["priced",null,null,null,9223372036854775808]'),
        }),
        ({"out_total": float("nan")}, {"model": "priced"}),
        ({"ts": 42}, {"model": "priced", "observedAt": None}),
        ({"account": 17}, {"model": "priced"}),
        ({"model": 42, "out_total": 4}, {"outputTotal": "4"}),
    ]
    partition = ingest["partition_id"]("fixture", source.name)
    initial = []
    with source.open("wb") as stream:
        for index, (raw, typed) in enumerate(cases):
            offset = stream.tell()
            ts = f"2026-11-01T09:00:0{index}.123456Z"
            stream.write(json.dumps({"via": "proxy", "model": "priced", "ts": ts, **raw}).encode() + b"\n")
            event = {"sourceId": "proxy", "sourceEventId": digest(f"{partition}:{offset}".encode()),
                     "partitionId": partition, "sourceOffset": str(offset), "tokenUsageKnown": True,
                     "isTerminal": False, "observedAt": ts, **typed}
            initial.append({key: value for key, value in event.items() if value is not None})
    return {"stage2": {"observations": initial},
            "replay": backfill_batches(backfill, stack, state / "anomalies.sqlite", [source])}


def main():
    backfill = runpy.run_path(str(ROOT / "collector/ai-usage-backfill"))
    report = report_module()
    original = report.local_day
    with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
        state = Path(directory)
        report.LEDGER_DIR = directory
        for path in FIXTURE.glob("ledger-*.jsonl"):
            copyfile(path, state / path.name)
        (state / "ledger-2026-11-01.jsonl").write_text(
            json.dumps({"via": "proxy", "model": "priced", "client": "untimed", "out_total": 9}) + "\n"
        )
        sends = backfill_batches(backfill, stack, state / "backfill.sqlite", sorted(state.glob("ledger-*.jsonl")),
                                 expected_rejections=("invalid_json",))
        with patch.object(report, "local_day", side_effect=lambda ts=None: original(ts or NOW.isoformat())), \
                patch.object(report, "utc_now", return_value=NOW):
            full = report.rollup({}, MODELS, projects=PROJECTS)
            sqlite = report.incremental_rollup(state / "aggregate.sqlite", {}, MODELS, projects=PROJECTS)
        assert full == sqlite
        fixture = {"pricing": {"models": MODELS}, "batches": sends, "report": full,
                   "anomalies": anomalous_replay(backfill, stack, state)}
        if "--shadow" in sys.argv[1:]:
            shadow = report.rollup({}, MODELS, projects=PROJECTS, end=NOW, shadow=True)
            assert shadow == report.incremental_rollup(state / "shadow.sqlite", {}, MODELS, projects=PROJECTS,
                                                       end=NOW, shadow=True)
            fixture["shadow"] = shadow
        print(json.dumps(fixture))


if __name__ == "__main__":
    main()
