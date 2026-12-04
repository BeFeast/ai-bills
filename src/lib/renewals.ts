import { effectiveRecords, type FinancialRecord } from './accounting';

/**
 * Renewal facts derived from charges (spec: Zecori Renewals, PR 1). A recorded `renews_at` in the past is not
 * proof of a renewal: only a charge for the same subscription within ±CHARGE_MATCH_DAYS days confirms it, and
 * only a confirmed renewal moves the date forward by one billing period. Reset windows are never renewals.
 */
export const CHARGE_MATCH_DAYS = 3;
/** A charge that differs from the recorded price by more than this share (same currency) raises a condition. */
export const PRICE_CHANGE_THRESHOLD = 0.02;
/** Rolling forward stops after this many periods; a decade of monthly charges is far beyond any real gap. */
const MAX_PERIODS = 120;

export type SubscriptionCategory = 'ai' | 'infrastructure';
/** `payg` and `prepaid` rows have no fixed price: they never enter the fixed monthly total. */
export type SubscriptionKind = 'subscription' | 'payg' | 'prepaid';
export const SUBSCRIPTION_CATEGORIES: readonly SubscriptionCategory[] = ['ai', 'infrastructure'];
export const SUBSCRIPTION_KINDS: readonly SubscriptionKind[] = ['subscription', 'payg', 'prepaid'];
/** Billing facts an operator can edit; never applied to a row whose id is position-derived. */
export const SUBSCRIPTION_BILLING_FIELDS = ['category', 'kind', 'paymentMethod', 'billingAccount', 'lastChargeAt', 'lastChargeAmount', 'lastChargeCurrency', 'cancelUrl'] as const;
export const SUBSCRIPTION_STATUSES = ['active', 'past_due', 'cancelled', 'expired', 'unknown'] as const;
/** Statuses that still charge: a `past_due` plan is owed and will be retried until it is cancelled. */
export const BILLABLE_STATUSES = new Set(['active', 'past_due']);

/**
 * - `none`: nothing to derive (no date, not a fixed-price plan, or not billable).
 * - `scheduled`: the next date is today or later; `derived` when charges moved it forward from the recorded date.
 * - `not_confirmed`: a renewal date passed with no matching charge; `unconfirmedSince` names that date.
 * - `period_unknown`: the date passed, but without a billing period no next date can be derived.
 */
export type Renewal = { state: 'none' | 'scheduled' | 'not_confirmed' | 'period_unknown'; nextRenewsAt: string | null; derived: boolean; unconfirmedSince: string | null; confirmedBy: string[] };
export type SubscriptionCondition =
  | { kind: 'price_change'; chargeId: string; chargeDate: string; chargeAmount: number; expectedAmount: number; currency: string; changePercent: number }
  /** A payment failed (dunning email) and no successful charge followed it. */
  | { kind: 'payment_failed'; since: string; lastFailureAt: string }
  /** A cancelled or expired plan was charged after it ended. */
  | { kind: 'charged_while_cancelled'; chargeId: string; chargeDate: string; chargeAmount: number; currency: string };
/** Collector billing evidence (snapshot `billing_evidence`): paid rows become charges, failed rows are dunning events. */
export type BillingEvidence = { id: string; subscriptionId: string; status: 'paid' | 'failed'; date: string; at: string | null; paidThrough: string | null; amount: number | null; currency: string | null; evidence: 'receipt' | 'statement'; paymentMethod: string | null; merchant: string };
/** A paid row from a receipt or statement that matches no merchant rule: shown to the operator, never counted. */
export type UnknownCharge = { date: string; amount: number; currency: string; merchant: string; evidence: 'receipt' | 'statement' };
/** Within this many days, a charge from another source with the same amount (±0.5%) and currency is the same payment. */
const SAME_PAYMENT_DAYS = 3;
/** The same payment seen twice has the same amount; 0.5% only absorbs rounding. A different amount is a different payment. */
const SAME_PAYMENT_GAP = 0.005;
/** A cancelled plan charged within this many days without a recorded end date still raises the condition. */
const CANCELLED_LOOKBACK_DAYS = 45;
export type LastCharge = { at: string; amount: number | null; currency: string | null; source: 'declared' | 'journal' | 'receipt' | 'statement'; paymentMethod: string | null };

type Plan = { id: string; kind: SubscriptionKind; status: string; amount: number | null; currency: string; period: 'month' | 'year' | 'unknown'; renewsAt: string | null };

const day = (value: string) => Date.UTC(Number(value.slice(0, 4)), Number(value.slice(5, 7)) - 1, Number(value.slice(8, 10)));
const daysBetween = (a: string, b: string) => Math.round((day(b) - day(a)) / 86_400_000);
/** `anchor` plus `steps` periods, keeping the anchor's day of month and clamping to the month's last day (31 Jan → 28 Feb → 31 Mar). */
export function addPeriods(anchor: string, period: 'month' | 'year', steps: number): string {
  const year = Number(anchor.slice(0, 4)); const month = Number(anchor.slice(5, 7)) - 1; const dayOfMonth = Number(anchor.slice(8, 10));
  const target = period === 'year' ? new Date(Date.UTC(year + steps, month, 1)) : new Date(Date.UTC(year, month + steps, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(dayOfMonth, last))).toISOString().slice(0, 10);
}
/** Calendar date in `timezone`, as YYYY-MM-DD. */
export function localDate(timezone = 'Asia/Jerusalem', now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Charges in force (corrections applied) grouped by subscription id, oldest first. Only positive amounts can confirm a renewal. */
/**
 * `today` hides records dated later before corrections resolve: a correction dated tomorrow neither counts yet nor
 * displaces the charge it corrects, so a confirmed renewal stays confirmed until the correction's date arrives.
 */
export function chargesBySubscription(records: FinancialRecord[], today?: string): Map<string, FinancialRecord[]> {
  const result = new Map<string, FinancialRecord[]>();
  for (const record of effectiveRecords(today ? records.filter(row => row.kind !== 'charge' || row.date <= today) : records)) {
    if (record.kind !== 'charge' || !record.subscriptionId) continue;
    const list = result.get(record.subscriptionId) ?? []; list.push(record); result.set(record.subscriptionId, list);
  }
  for (const list of result.values()) list.sort((a, b) => a.date.localeCompare(b.date) || a.observedAt.localeCompare(b.observedAt));
  return result;
}

export function deriveRenewal(plan: Plan, charges: FinancialRecord[], today: string): Renewal {
  const none: Renewal = { state: 'none', nextRenewsAt: null, derived: false, unconfirmedSince: null, confirmedBy: [] };
  if (plan.kind !== 'subscription' || !BILLABLE_STATUSES.has(plan.status) || !plan.renewsAt) return none;
  const recorded = plan.renewsAt.slice(0, 10);
  if (recorded >= today) return { ...none, state: 'scheduled', nextRenewsAt: recorded };
  // A charge dated after today is not evidence yet (a typo or a pending posting).
  const unused = charges.filter(charge => charge.amount > 0 && charge.date <= today);
  const near = (due: string) => unused.map((charge, index) => ({ index, gap: Math.abs(daysBetween(due, charge.date)) })).filter(entry => entry.gap <= CHARGE_MATCH_DAYS).sort((a, b) => a.gap - b.gap)[0];
  if (plan.period === 'unknown') {
    // Without a period no next date exists; without a charge the passed date is still unconfirmed.
    const match = near(recorded);
    return match ? { ...none, state: 'period_unknown', nextRenewsAt: recorded, confirmedBy: [unused[match.index].id] } : { ...none, state: 'not_confirmed', nextRenewsAt: recorded, unconfirmedSince: recorded };
  }
  const confirmedBy: string[] = [];
  for (let step = 0; step < MAX_PERIODS; step++) {
    const due = addPeriods(recorded, plan.period, step);
    if (due >= today) return { state: 'scheduled', nextRenewsAt: due, derived: step > 0, unconfirmedSince: null, confirmedBy };
    // The closest unused charge confirms this date; each charge confirms one renewal at most.
    const match = near(due);
    if (!match) return { state: 'not_confirmed', nextRenewsAt: due, derived: step > 0, unconfirmedSince: due, confirmedBy };
    confirmedBy.push(unused[match.index].id); unused.splice(match.index, 1);
  }
  return { state: 'not_confirmed', nextRenewsAt: null, derived: true, unconfirmedSince: null, confirmedBy };
}

const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T12:00:00Z`));
/** Snapshot evidence as typed rows; anything malformed is dropped. Payment methods pass the same last-four guard as everywhere else. */
/** Merchant labels as the collector scrubs them, checked again here: no address, no long number, 40 characters. */
const label = (value: unknown): string => {
  if (typeof value !== 'string') return 'unknown';
  const unaddressed = value.replace(/\S+@\S+/g, '');
  // More than four digits anywhere could be a card or account number in any layout: then every word holding a digit goes.
  const clean = ((unaddressed.match(/\p{Nd}/gu) ?? []).length > 4 ? unaddressed.replace(/\S*\p{Nd}\S*/gu, '') : unaddressed).replace(/\s+/g, ' ').trim().slice(0, 40);
  return clean || 'unknown';
};
export function parseEvidence(input: unknown, safeMethod: (value: unknown) => string | null): { evidence: BillingEvidence[]; unknown: UnknownCharge[] } {
  const root = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const list = (value: unknown) => Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object') : [];
  const money = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1e7 ? value : null;
  const code = (value: unknown) => typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : null;
  const source = (value: unknown) => value === 'statement' ? 'statement' as const : 'receipt' as const;
  const evidence = list(root.evidence).flatMap((row): BillingEvidence[] => {
    if (typeof row.id !== 'string' || !/^[\w-]{1,64}$/.test(row.id) || typeof row.subscription_id !== 'string' || !row.subscription_id || row.subscription_id.length > 200 || !isDay(row.date)) return [];
    const status = row.status === 'failed' ? 'failed' : row.status === 'paid' ? 'paid' : null;
    if (!status || (status === 'paid' && (money(row.amount) === null || code(row.currency) === null))) return [];
    const paidThrough = isDay(row.paid_through) && row.paid_through >= row.date ? row.paid_through : null;
    // The time of the last part: on a day between the first part and the last one.
    const at = typeof row.at === 'string' && row.at.slice(0, 10) >= row.date && row.at.slice(0, 10) <= (paidThrough ?? row.date) && Number.isFinite(Date.parse(row.at)) ? new Date(row.at).toISOString() : null;
    return [{ id: row.id, subscriptionId: row.subscription_id, status, date: row.date, at, paidThrough, amount: money(row.amount), currency: code(row.currency), evidence: source(row.evidence),
      paymentMethod: safeMethod(row.payment_method), merchant: label(row.merchant) }];
  });
  const unknown = list(root.unknown).flatMap((row): UnknownCharge[] => isDay(row.date) && money(row.amount) !== null && code(row.currency) && label(row.merchant) !== 'unknown'
    ? [{ date: row.date, amount: money(row.amount)!, currency: code(row.currency)!, merchant: label(row.merchant), evidence: source(row.evidence) }] : []);
  return { evidence, unknown };
}
/** Paid evidence as charge records (never stored; derived on read from the latest snapshot). */
export function evidenceCharges(evidence: BillingEvidence[], today: string): FinancialRecord[] {
  return evidence.filter(row => row.status === 'paid' && row.date <= today).map(row => ({
    id: `evidence-${row.id}`, sourceId: `collector-${row.evidence}`, sourceRecordId: row.id, accountId: 'collector', provider: 'collector', kind: 'charge',
    // `observedAt` orders a payment against a failure: its time when known, else the end of its last part's day.
    amount: row.amount!, currency: row.currency!, date: row.date, observedAt: row.at && row.at.slice(0, 10) === (row.paidThrough ?? row.date) ? row.at : `${row.paidThrough ?? row.date}T23:59:59.999Z`, subscriptionId: row.subscriptionId, evidence: row.evidence,
    ...(row.paymentMethod ? { paymentMethod: row.paymentMethod } : {}),
  }));
}
/** One payment seen in several places (journal, receipt, statement) counts once; the journal wins, then the receipt. */
export function dedupeCharges(charges: FinancialRecord[]): FinancialRecord[] {
  // Rank by where the row came from: only charges derived from the snapshot evidence carry the `evidence-` id prefix
  // (journal ids are hashes), so a journal record that merely names a collector source id still ranks as journal.
  const rank = (row: FinancialRecord) => !row.id.startsWith('evidence-') ? 0 : row.sourceId === 'collector-statement' ? 2 : 1;
  // Source by source (receipts, then statements) against what is kept: pairs form a maximum one-to-one matching of
  // least total difference (closest amounts, then closest dates). Rows are sorted by date and id first, so the result
  // does not depend on row order. The collector's alerts use the same rule (ai-bills-alerts `dedupe_paid`).
  const order = (a: FinancialRecord, b: FinancialRecord) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id) || a.amount - b.amount;
  const kept: { row: FinancialRecord; absorbed: Set<number> }[] = charges.filter(row => rank(row) === 0).sort(order).map(row => ({ row, absorbed: new Set<number>() }));
  const gapOf = (a: FinancialRecord, b: FinancialRecord) => Math.abs(a.amount - b.amount) / Math.max(Math.abs(a.amount), Math.abs(b.amount));
  for (const level of [1, 2]) {
    const rows = charges.filter(row => rank(row) === level).sort(order);
    const edges = new Map<string, number>();
    rows.forEach((row, i) => kept.forEach((other, j) => {
      const days = Math.abs(daysBetween(other.row.date, row.date)); const gap = gapOf(other.row, row);
      if (other.row.currency === row.currency && days <= SAME_PAYMENT_DAYS && gap <= SAME_PAYMENT_GAP + 1e-9) edges.set(`${i},${j}`, gap * 1e6 + days);
    }));
    const pairs = minCostMatching(rows.length, kept.length, edges);
    const matched = new Set(pairs.map(([i]) => i));
    for (const [, j] of pairs) kept[j].absorbed.add(level);
    kept.push(...rows.filter((_, index) => !matched.has(index)).map(row => ({ row, absorbed: new Set<number>() })));
  }
  return kept.map(entry => entry.row).sort((a, b) => a.date.localeCompare(b.date) || a.observedAt.localeCompare(b.observedAt));
}
/** When an event happened, for ordering a payment against a failure: its time when known, else the end of its day for a
 * payment and the start of the day for a failure (on a day with an unknown order the payment counts as later). */
const moment = (date: string, at: string | null | undefined, paid: boolean) => at && at.slice(0, 10) >= date ? at : `${date}T${paid ? '23:59:59.999' : '00:00:00.000'}Z`;
/**
 * Maximum-cardinality matching of minimum total cost between `n` left and `m` right nodes; `edges` maps "i,j" to a
 * cost. Successive shortest augmenting paths (Bellman-Ford over the residual graph); a handful of payments per
 * subscription. Mirrors ai-bills-alerts `min_cost_matching`.
 */
export function minCostMatching(n: number, m: number, edges: Map<string, number>): [number, number][] {
  const matchLeft = Array<number>(n).fill(-1); const matchRight = Array<number>(m).fill(-1);
  const adjacency = Array.from({ length: n }, (_, i) => Array.from({ length: m }, (_, j) => j).filter(j => edges.has(`${i},${j}`)));
  const cost = (i: number, j: number) => edges.get(`${i},${j}`)!;
  for (;;) {
    const best = matchLeft.map(value => value === -1 ? 0 : Infinity);
    const via: ([number, number] | null)[] = Array(n).fill(null);
    for (let round = 0; round <= n; round++) {
      let changed = false;
      for (let i = 0; i < n; i++) {
        if (best[i] === Infinity) continue;
        for (const j of adjacency[i]) {
          const k = matchRight[j];
          if (matchLeft[i] === j || k === -1) continue;
          const next = best[i] + cost(i, j) - cost(k, j);
          if (next < best[k] - 1e-9) { best[k] = next; via[k] = [i, j]; changed = true; }
        }
      }
      if (!changed) break;
    }
    let end: [number, number] | null = null; let endCost = Infinity;
    for (let i = 0; i < n; i++) {
      if (best[i] === Infinity) continue;
      for (const j of adjacency[i]) if (matchRight[j] === -1 && matchLeft[i] !== j && best[i] + cost(i, j) < endCost - 1e-9) { end = [i, j]; endCost = best[i] + cost(i, j); }
    }
    if (!end) return matchLeft.flatMap((j, i) => j === -1 ? [] : [[i, j] as [number, number]]);
    let [i, j] = end;
    for (;;) {
      const previous = matchLeft[i];
      matchLeft[i] = j; matchRight[j] = i;
      if (!via[i] || previous === -1) break;
      [i, j] = via[i]!;
    }
  }
}
/** Dunning: the latest failure has no successful charge on or after it. `since` is the first failure of that run. */
export function paymentFailure(failures: BillingEvidence[], charges: FinancialRecord[], today: string): SubscriptionCondition | null {
  // Collector charges carry their time in `observedAt`; a journal charge's `observedAt` is when it was recorded, not paid.
  const lastPaid = charges.filter(row => row.amount > 0 && row.date <= today).map(row => moment(row.date, row.sourceId.startsWith('collector-') ? row.observedAt : null, true)).sort().at(-1) ?? '';
  const open = failures.filter(row => row.status === 'failed' && row.date <= today && moment(row.date, row.at, false) > lastPaid).map(row => row.date).sort();
  return open.length ? { kind: 'payment_failed', since: open[0], lastFailureAt: open.at(-1)! } : null;
}
/** A cancelled or expired plan charged after its end date (or, without one, within the last 45 days). */
export function chargedWhileCancelled(plan: { status: string; endsAt: string | null }, charges: FinancialRecord[], today: string): SubscriptionCondition | null {
  if (plan.status !== 'cancelled' && plan.status !== 'expired') return null;
  const after = plan.endsAt ? plan.endsAt.slice(0, 10) : addDays(today, -CANCELLED_LOOKBACK_DAYS);
  const charge = charges.filter(row => row.amount > 0 && row.date > after && row.date <= today).at(-1);
  return charge ? { kind: 'charged_while_cancelled', chargeId: charge.id, chargeDate: charge.date, chargeAmount: charge.amount, currency: charge.currency } : null;
}
const addDays = (value: string, days: number) => new Date(day(value) + days * 86_400_000).toISOString().slice(0, 10);

/** The latest charge decides: once the recorded price is updated, an older differing charge no longer raises anything. */
export function priceConditions(plan: Plan, charges: FinancialRecord[]): SubscriptionCondition[] {
  if (plan.kind !== 'subscription' || plan.amount === null || plan.amount <= 0) return [];
  const paid = charges.filter(charge => charge.amount > 0);
  const latest = paid.at(-1);
  if (!latest || latest.currency !== plan.currency) return [];
  // A charge split into parts (a card statement shows each part) is compared as a whole: the latest charge plus the
  // charges from the same source in the same currency within the days before it.
  const parts = paid.filter(charge => charge.sourceId === latest.sourceId && charge.currency === latest.currency && charge.date <= latest.date && daysBetween(charge.date, latest.date) <= SAME_PAYMENT_DAYS);
  const total = Math.round(parts.reduce((sum, charge) => sum + charge.amount, 0) * 1e6) / 1e6;
  const amount = Math.abs(total - plan.amount) < Math.abs(latest.amount - plan.amount) ? total : latest.amount;
  const change = (amount - plan.amount) / plan.amount;
  // A small tolerance keeps exactly 2% (1.02 against 1.00, float 0.0200000001) from being flagged, at any currency precision.
  if (Math.abs(change) <= PRICE_CHANGE_THRESHOLD + 1e-9) return [];
  return [{ kind: 'price_change', chargeId: latest.id, chargeDate: latest.date, chargeAmount: amount, expectedAmount: plan.amount, currency: plan.currency, changePercent: Math.round(change * 1000) / 10 }];
}

/** The newer of the declared last charge and the latest journal charge. */
export function lastCharge(declared: { at: string | null; amount: number | null; currency: string | null }, charges: FinancialRecord[]): LastCharge | null {
  const journal = charges.at(-1);
  const origin: LastCharge['source'] = !journal?.id.startsWith('evidence-') ? 'journal' : journal.sourceId === 'collector-statement' ? 'statement' : 'receipt';
  const fromJournal: LastCharge | null = journal ? { at: journal.date, amount: journal.amount, currency: journal.currency, source: origin, paymentMethod: journal.paymentMethod ?? null } : null;
  const fromDeclared: LastCharge | null = declared.at ? { at: declared.at.slice(0, 10), amount: declared.amount, currency: declared.currency, source: 'declared', paymentMethod: null } : null;
  if (!fromJournal) return fromDeclared;
  if (!fromDeclared) return fromJournal;
  return fromJournal.at >= fromDeclared.at ? fromJournal : fromDeclared;
}

/** Month-to-date charges per currency for metered and prepaid rows; currencies are never added together. */
export function monthToDate(charges: FinancialRecord[], month: string): { currency: string; amount: number }[] {
  const totals = new Map<string, number>();
  for (const charge of charges) if (charge.date.startsWith(`${month}-`)) totals.set(charge.currency, (totals.get(charge.currency) ?? 0) + charge.amount);
  // Rounded only to drop float noise; three-decimal currencies keep their precision.
  return [...totals].map(([currency, amount]) => ({ currency, amount: Math.round(amount * 1e6) / 1e6 }));
}
