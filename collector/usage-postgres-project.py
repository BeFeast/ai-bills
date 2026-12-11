"""Resolve a typed observation snapshot with the existing accounting engine."""
import json
from pathlib import Path
import runpy
import sys
import tempfile

REPORT = runpy.run_path(str(Path(__file__).with_name("ai-usage-report")))
TOKENS = ("input_uncached", "cache_read", "cache_write", "output_total")


def indexed_observation(seq, row):
    instant = REPORT["parse_ts"](row["observed_at"])
    counts = [int(row[key]) if row[key] is not None else None for key in TOKENS]
    known = row["token_usage_known"]
    completeness = 0 if not known else 1 if None in counts else 2
    # The rank's sum can be larger than SQLite's signed int64.
    total = sum(count or 0 for count in counts) if row["token_subtotal_known"] else 0
    return (
        seq, row["source_id"], row["correlation_identity_hash"], row["attempt_identity_hash"],
        row["upstream_identity_hash"], row["request_identity_hash"], row["native_identity_hash"],
        completeness, int(row["ledger_schema_version"] == 2), f"n{total:020d}", row["content_hash"],
        row["projection_fingerprint"], instant.timestamp() if instant else None, row["observed_at"],
        int(row["native_kind"] == "codex"), row["account_id"], row["provider"], row["client_key_id"],
        row["auth_type"], row["billing_mode"],
    )


def attempt_rows(source, index, prices):
    kept = index.kept(include_proxy_attribution=True)
    identities = index.db.execute("""
        SELECT coalesce(proxy.via, winner.via), coalesce(proxy.canon, winner.canon)
        FROM obs AS winner
        LEFT JOIN pairs ON pairs.native = winner.seq AND pairs.native_wins
        LEFT JOIN obs AS proxy ON proxy.seq = pairs.proxy
        WHERE winner.keep = 1 ORDER BY winner.seq
    """)
    wanted = next(kept, None)
    resolved_prices = {}
    for seq, line in enumerate(source):
        if wanted is None:
            break
        if seq != wanted[0]:
            continue
        row = json.loads(line)
        _, status, account, provider, observed_at, ingress_seq, client, proxy_provider, proxy_account, auth, billing = wanted
        wanted = next(kept, None)
        identity = next(identities)
        counts = {key: row[key] if row["token_subtotal_known"] else None for key in TOKENS}
        legacy_names = dict(zip(REPORT["TOKEN_FIELDS"], (
            int(count) if count is not None else None for count in counts.values()
        )))
        stats = {"api_unknown": 1, "est_requests": 0}
        if row["token_usage_known"]:
            pricing_row = dict(legacy_names, model=row["model"])
            stats, *_ = REPORT["rollup_contribution"](pricing_row, *prices, resolved_prices, [])
        source_id = row["source_id"]
        if source_id == "direct" and row["native_kind"] != "codex" and not (row["account_present"] or account):
            status = REPORT["UNRECONCILED_NATIVE"]
        # Preserve proxy ingress independently when a native row supplies the tokens.
        proxy = None if ingress_seq is None else {
            "clientKeyId": client, "provider": proxy_provider, "accountId": proxy_account,
            "authType": auth, "billingMode": billing,
        }
        yield {
            "attempt_id": REPORT["row_digest"](identity),
            "source_id": source_id, "observed_at": observed_at or row["observed_at"],
            "client_key_id": row["client_key_id"], "account_id": row["account_id"] or account,
            "provider": row["provider"] or provider, "model": row["model"], "transport": row["transport"],
            "token_usage_known": row["token_usage_known"], "failed": row["failed"],
            "rate_limited": row["rate_limited"], "reconciliation_status": status,
            "api_equivalent_micros": None if stats["api_unknown"] else str(stats["api_micro"]),
            "estimated_api_micros": str(stats["est_micro"]) if stats["est_requests"] else None,
            "proxy_attribution": proxy, **counts,
        }


def project(source):
    doc = json.loads(source.readline())
    prices = (doc.get("defaults", {}), doc.get("models", {}))
    with tempfile.TemporaryDirectory(prefix="usage-postgres-identity-") as directory:
        index = REPORT["AttemptIndex"](directory)
        try:
            checkpoint = source.tell()
            batch = []
            for seq, line in enumerate(iter(source.readline, "")):
                batch.append(indexed_observation(seq, json.loads(line)))
                if len(batch) >= REPORT["IDENTITY_BATCH"]:
                    index._insert(batch)
                    batch.clear()
            index._insert(batch)
            index.resolve()
            source.seek(checkpoint)
            for row in attempt_rows(source, index, prices):
                print(json.dumps(row, separators=(",", ":")))
        finally:
            index.close()


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8") as snapshot:
        project(snapshot)
