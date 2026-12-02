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
export type SubscriptionCondition = { kind: 'price_change'; chargeId: string; chargeDate: string; chargeAmount: number; expectedAmount: number; currency: string; changePercent: number };
export type LastCharge = { at: string; amount: number | null; currency: string | null; source: 'declared' | 'journal'; paymentMethod: string | null };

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

/** The latest charge decides: once the recorded price is updated, an older differing charge no longer raises anything. */
export function priceConditions(plan: Plan, charges: FinancialRecord[]): SubscriptionCondition[] {
  if (plan.kind !== 'subscription' || plan.amount === null || plan.amount <= 0) return [];
  const latest = charges.filter(charge => charge.amount > 0).at(-1);
  if (!latest || latest.currency !== plan.currency) return [];
  const change = (latest.amount - plan.amount) / plan.amount;
  // A small tolerance keeps exactly 2% (1.02 against 1.00, float 0.0200000001) from being flagged, at any currency precision.
  if (Math.abs(change) <= PRICE_CHANGE_THRESHOLD + 1e-9) return [];
  return [{ kind: 'price_change', chargeId: latest.id, chargeDate: latest.date, chargeAmount: latest.amount, expectedAmount: plan.amount, currency: plan.currency, changePercent: Math.round(change * 1000) / 10 }];
}

/** The newer of the declared last charge and the latest journal charge. */
export function lastCharge(declared: { at: string | null; amount: number | null; currency: string | null }, charges: FinancialRecord[]): LastCharge | null {
  const journal = charges.at(-1);
  const fromJournal: LastCharge | null = journal ? { at: journal.date, amount: journal.amount, currency: journal.currency, source: 'journal', paymentMethod: journal.paymentMethod ?? null } : null;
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
