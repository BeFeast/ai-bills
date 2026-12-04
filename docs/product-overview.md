# Product overview

`GET /api/overview` provides subscription plans, recurring cost by currency,
current-month API-equivalent and the largest consumers/models. It reads the same
snapshot as billing and never enumerates credentials as subscriptions. Provider
aggregate rows are replaced by explicit individual plans for that provider.

Configure `[[subscriptions]]` with `id`, `provider`, `label`, `plan`, `status`,
`amount`, `currency`, `period` (`month` or `year`), `quantity`, `account_keys`,
`renews_at`, `ends_at`, `manage_url`, `login_url`, `source_note`, `observed_at`, and
`cost_evidence` (`verified`, `declared`, `estimated`, or `unknown`). `amount` is the
whole row's recurring charge per period, not the price per account. Annual totals
are divided by twelve for the monthly projection without currency conversion.
Never put credentials into subscription records or login URLs.

Grouped inventory with unknown quantity is excluded from the known subscription
count and sets `subscriptionCountComplete=false`. Missing inventory is not a
confirmed zero. Undated subscriptions remain visible with links to their billing
settings. Observed plan entitlement can support subscription count; it does not
prove the invoice amount or next renewal date.

Monthly usage requires the collector's actual `usage_ledger.month` projection
matching the current local month. Today's totals and a short trend cannot stand
in for month rankings. `usage.last24h` is present only when the collector ships
a `usage_ledger.last_24h` projection labelled `rolling_24h`; it lists proxy
upstreams (provider plus account) with requests, failures, HTTP 429 counts and
the last request time, and it is the only recency evidence the overview uses.
Raw API keys appearing as account names are masked to a fingerprint. When some models lack prices, `apiEquivalentUsd` is null
and `pricedApiEquivalentUsd` preserves the priced subtotal; token rankings still
cover all captured usage. These are estimates of API list-price equivalent, not
payments or proof of complete provider history.

## Projects and CSV export — 2026-09-19

`usage.byProject` on `/api/overview` is the ledger's `by_project` grouping: operator rules on the
collector host (`projects.json`) attribute each observation to a project; unmatched usage shows as
`unassigned`. It is ranked beside client, model and account under "Who uses the most?".

`GET /api/usage/export?period=today|month|last_24h&by=project|client|model|account|upstream`
returns the rollup as CSV, one row per group with requests, failures, rate limits, tokens,
API-equivalent (empty when any model in the group is unpriced; `priced_api_equivalent_usd`
keeps the priced part), a `pricing` state, the period bounds and the period's reconciliation
state. Two columns follow: `estimated_api_equivalent_usd` (cost of models priced only through
an earlier version of their family) and `estimated_from` (`model from source`); a group with
estimates reads `includes estimates`, or `partial (includes estimates; unpriced models excluded)`
when some requests have no price at all. Estimates are never added to the verified columns. When the period holds unreconciled native observations they are appended as one
explicitly labelled row that may overlap with the rows above. Nothing is recomputed on export.

## Renewals: billing fields, kinds and charges — 2026-12-02

Subscription rows (the inventory file, vault provider notes and UI edits) also carry `category`
(`ai` or `infrastructure`; default `ai`), `kind` (`subscription`, `payg` or `prepaid`; default
`subscription`), `payment_method` (a label with the last four card digits at most, e.g.
`Visa 1234`; a value with more than four digits anywhere is dropped), `billing_account`,
`last_charge_at`, `last_charge_amount`, `last_charge_currency` and `cancel_url` (https only; hidden
from viewers, since a cancel page can be a signed provider link).
`status` adds `past_due`: the payment failed and the provider is retrying, so the plan still counts
in the fixed monthly cost.

`payg` and `prepaid` rows have no fixed price. They are excluded from `knownMonthlyCosts`,
`unknownPriceCount` and `activeSubscriptionCount`, counted in `summary.meteredCount`, and shown in a
separate "Pay-as-you-go and prepaid" section with month-to-date charges per currency.
Declare a metered account as an explicit subscription row with an `id` (`kind: payg`); a legacy
provider note with `billing: payg` is not turned into a row. Legacy note rows keep their existing
position-derived ids (`provider-N`), which shift whenever a note enters or leaves that list, for
example when any note is marked `cancelled`; this predates Renewals. Rows that need stable edits,
charges or billing details should carry an explicit `id`.
Billing's `monthlyFixedUsd` also skips provider rows declared `kind: payg|prepaid`.

A charge is a `charge` record in the accounting journal (`POST /api/accounts/accounting`) with
`subscriptionId`, `date`, `amount`, `currency`, optional `paymentMethod` and `evidence`
(`receipt`, `statement` or `billing_page`); a charge cannot be dated in the future, and charges have
their own id space (a charge from the same source row as a payment is a separate record). The journal is
append-only: a correction is a new charge whose `supersedes` names the charge of the same subscription
that is in force (the latest correction); the replaced record stays stored and drops out of totals.
A charge can be corrected once (database index `journal_records_supersedes_idx`, migration 0007), so a
chain A ← B ← C leaves only C. Corrections are resolved in journal order; one that names anything else
(a replaced or unknown record, another subscription, a cycle) is not counted and is reported in the
accounting diagnostics. Charges are their own figure, `chargesUsd`, apart from `paymentsUsd`: the same
money may also arrive as an imported payment, and the two are never added together or compared with
API-equivalent figures. Charges and billing edits attach only to rows with an explicit `id`: a
position-derived id would move to another row when the inventory changes (`stableId: false`); the
same holds for a saved `past_due` status. A charge dated after today is ignored until that date, so a
correction dated tomorrow does not yet displace the charge it corrects.

Each subscription gets derived fields that are never written back:

- `renewal.state`: `scheduled` (next date today or later; `derived: true` when charges moved it
  from the recorded `renews_at`), `not_confirmed` (a renewal date passed and no charge for this
  subscription falls within ±3 days of it; `unconfirmedSince` names the date; charges dated after
  today do not count), `period_unknown` (a charge matched but no period is recorded) or `none` (no date, a metered row, or not billable). Each confirmed date moves forward by one
  `period` and each charge confirms one date at most.
- `lastCharge`: the newer of the declared last charge and the latest journal charge.
- `conditions`: `price_change` when the latest charge differs from `amount` by more than 2% in the
  same currency (exactly 2% is no change).

## Renewals: reconciliation from card statements and payment-failure emails — 2026-12-04

`snapshot.billing_evidence` (collector `ai-billing-evidence`) carries `evidence` rows and `unknown` rows. Payments and
their amounts come only from card statements (structured CSV): `{status: paid, date, amount, currency, evidence:
statement, source, payment_method}`. Emails are read only for payment failures: `{status: failed, date, at, evidence:
receipt}`; free text gives no reliable amount, and a payment wrongly read from an email could close a real failure.
`unknown` lists recurring statement lines that match no rule. A statement must name its currency (a column or the
config); its decimal mark may be configured (`decimal`), otherwise ambiguous values such as `1.234` are refused, and
credits (minus, parentheses, `CR`) are never charges; a currency symbol or code in the cell must agree with the
statement's currency. Statements that mark refunds only in a type column configure `type_column` and `charge_types`.
A line with more or fewer fields than the header is skipped as malformed. With a `reference_column`, a reference is
the transaction itself: its last line (in a later statement month) is in force, so a VOID
replaces the earlier line. Every statement file is one statement month, named in its file name (`card-a-2026-11.csv`);
of several files for the same card and month only the last by name is read (`card-a-2026-11 (1).csv` replaces
`card-a-2026-11.csv` whole), so a corrected, moved, voided or dropped line never stays counted; a file without a month
in its name is not read. Statement lines are read fresh every run, in strict CSV mode; only payment failures are kept
between runs. A card with any file that cannot be read whole (no month in its name, a quoting error, a quote inside a
value, a line with the wrong number of fields, a header with a repeated or missing configured column, bad encoding) gives no payments at all, since that file could void another month's line: its
failures stay open, the file is counted in `unreadable_statements`, and other cards are unaffected. The overview derives on read, nothing is written to the
journal:

- a subscription's charges come from one place: the statement when a statement rule covers it (`statement_subscriptions`,
  even with no line at the moment), otherwise the journal (journal
  charges still count in the accounting totals); paid rows that do not come from a statement are ignored;
- charges drive renewal roll-forward, last charge and price change; the price check compares the latest statement line
  together with the same statement's lines of the 3 days before it as a whole (a split charge, or a double charge worth
  a warning);
- a failed payment with no successful charge after it sets `payment_failed` and turns an `active` plan into `past_due`
  (`statusDerived: true`). A statement line has no time: on the day of a failure the failure counts as the later event,
  so dunning stays open until a payment on a later day (or one with a later time; a tie keeps it open);
- a charge after `ends_at` of a cancelled or expired plan (without `ends_at`: within 45 days) sets
  `charged_while_cancelled`;
- `unknownCharges` lists unmatched recurring charges for the operator (never counted, not shown to viewers).

Evidence attaches only to rows with an explicit `id`; paid evidence for an id that matches no such row is listed in
`unknownCharges`. Stored records and saved edits are read with today's rules: a payment method (or cancel page) an
earlier version accepted is dropped from them instead of failing the read. The ntfy `dunning:<id>` alert uses collector
evidence only (it does not read the journal).
