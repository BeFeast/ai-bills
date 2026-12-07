# Fixed subscription allocation

Use the canonical attempt projection for both multiplexed WebSocket requests and duplicate native/proxy observations. For an exact native/proxy pair whose native row wins, the allocation projection retains the observed ingress client and upstream account. The default dashboard projection has no new output fields.

The read-only runner uses the same ledger and list-price configuration as `ai-usage-report`:

```sh
python3 collector/ai-usage-allocation --policy /path/to/private-policy.json --month 2026-06 --day 2026-06-15 --format html
```

A private policy contains separate subscriptions and explicit client classifications. Keep real account aliases, fees, client identities and publishing credentials outside the repository.

```json
{
  "pools": [
    {
      "id": "example-seat",
      "label": "Example subscription",
      "provider": "openai",
      "accounts": ["account@example.invalid"],
      "currency": "USD",
      "fee_minor": 20000,
      "effective_month": "2026-06"
    }
  ],
  "consumers": {
    "example-client": {"name": "Example external consumer", "group": "external"},
    "local-client": {"name": "Local CLI", "group": "own"}
  }
}
```

The monthly denominator includes priced usage on the same OAuth account or usage with explicit included evidence. Own, clientless and unattributed usage is not charged to an external client. Explicit overage and API key usage stay outside the fixed fee formula. Unknown funding stays visible. It prevents payable amounts alongside incomplete pricing, unresolved account evidence, an unbound fee, or an open month. Only exact and verified alias list prices with complete token buckets feed the denominator.

Attempt reconciliation reads whole selected ledger partitions before filtering usage by month, so an adjacent partition can supply the winning observation. Daily output describes the requested calendar date in the report timezone. The monthly result includes only ledger observations available at generation time. A scheduler can publish private snapshots from the same command. Each open month is recalculated from ledger. Rounding uses minor units in each subscription's native currency. The tool does not create invoices, transfer funds or modify the ledger.
