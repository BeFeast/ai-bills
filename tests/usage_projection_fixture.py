"""Emit typed backfill payloads and the legacy rollup over the same synthetic history."""
from contextlib import ExitStack
import json
from pathlib import Path
import runpy
import tempfile
from unittest.mock import patch

from test_rollup_memory import FIXTURE, MODELS, NOW, PROJECTS, ROOT, report_module


def main():
    backfill = runpy.run_path(str(ROOT / "collector/ai-usage-backfill"))
    ingest = backfill["INGEST"]
    report = report_module()
    report.LEDGER_DIR = str(FIXTURE)
    original = report.local_day
    with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
        state = Path(directory)
        sends = []
        db = stack.enter_context(ingest["open_outbox"](
            state / "backfill.sqlite", "https://example.test/usage", "fixture-tenant",
        ))
        sources = {
            ingest["partition_id"]("fixture", path.name): stack.enter_context(path.open("rb"))
            for path in sorted(FIXTURE.glob("ledger-*.jsonl"))
        }
        assert backfill["run"](db, sources, lambda payload: sends.append(json.loads(payload)))
        with patch.object(report, "local_day", side_effect=lambda ts=None: original(ts or NOW.isoformat())), \
                patch.object(report, "utc_now", return_value=NOW):
            full = report.rollup({}, MODELS, projects=PROJECTS)
            sqlite = report.incremental_rollup(state / "aggregate.sqlite", {}, MODELS, projects=PROJECTS)
        assert full == sqlite
        print(json.dumps({"pricing": {"models": MODELS}, "batches": sends, "report": full}))


if __name__ == "__main__":
    main()
