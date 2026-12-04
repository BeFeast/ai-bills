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

## Renewals: reconciliation from receipts and statements — 2026-12-04

`snapshot.billing_evidence` (collector `ai-billing-evidence`) carries `evidence` rows (`subscription_id`,
`status` `paid|failed`, `date`, `amount`, `currency`, `evidence` `receipt|statement`, `payment_method`) and
`unknown` rows (paid, matched to no subscription). The overview derives on read, nothing is written to the journal:

- paid rows become charges for renewal roll-forward, last charge and price change. Each merchant rule reads one
  source (receipts by `from`/`subject`, or a card statement by `descriptor`), so a subscription's evidence comes from
  one place; when both kinds of rule name a subscription, its receipts count and its statement lines are dropped.
  A subscription's charges come from one place: its collector evidence when it has any, otherwise the journal; the
  two are never mixed (journal charges still count in the accounting totals). When the rules for a subscription change
  source, kept rows of the old source stop counting;
- a failed payment with no successful charge on or after it sets `payment_failed` and turns an `active` plan
  into `past_due` (`statusDerived: true`);
- a charge after `ends_at` of a cancelled or expired plan (without `ends_at`: within 45 days) sets
  `charged_while_cancelled`;
- `unknownCharges` lists unmatched recurring charges for the operator; they are never counted.

Collector charges are kept out of the accounting totals (`paymentsUsd`, `chargesUsd`), which stay journal-only.
Evidence attaches only to rows with an explicit `id`; paid evidence for an id that matches no such row is listed in
`unknownCharges` instead of being dropped. Viewers do not get `unknownCharges`.

Classification needs an explicit success phrase for a payment (an invoice that is only due is not one); failure
wording is read per sentence and ignores conditional sentences. A payment and a failure on the same day are ordered by
time when the receipt carries one, otherwise the payment counts as later. Receipts of one subscription within 3 days
merge into one charge (a plan change bills in parts); statement lines never merge, and the price check compares the
latest statement line together with the same statement's lines of the 3 days before it (journal entries and receipts
are compared one by one). A receipt yields a charge only when its 'paid' lines state one positive amount in a known
currency and nothing is still due; anything ambiguous yields no charge (never the invoice total), since a missed payment
is the safe direction. Two receipts of the same amount within a day are one payment unless they name different invoice
numbers; a charge billed in parts keeps the dated parts, so month-to-date spend counts each in its month. A stored charge or saved edit whose payment method (or cancel page) an earlier version accepted is
read without that field. The ntfy `dunning:<id>` alert uses
collector evidence only (it does not read the journal), so a payment recorded only by hand clears the dashboard state
but not the alert until a receipt or statement shows it.
