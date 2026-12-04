import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { journalRecords, renewalEvents, snapshots, subscriptionOverrides } from '@/db/schema';
import { withTenant, type Db } from './db';
import type { AppConfig } from './config';
import type { DecisionSummary, ProductOverview, ProductSubscription } from './overview';
import { safePaymentMethod } from './accounting';
import { BILLABLE_STATUSES, addPeriods, scheduleAnchor } from './renewals';
import type { QuotaUse } from './renewal-quota';

/**
 * Renewal decision loop (Renewals PR 3). Five days before a charge (`decisionDays`), one Telegram card per subscription
 * with signed links that open a Confirm page for Keep / Downgrade / Cancel / Move; a reminder one day before; Keep by default once the charge
 * date passes unanswered. Zecori records the decision; the collector-side executor acts on it (a task for an agent for
 * Cancel/Downgrade, `launch pools --disable` at the period end for Move). Nothing here touches a provider.
 *
 * Days are the tenant's local calendar days (`server.timezone`): a link expires at the end of the charge date there,
 * and the default Keep is recorded only once that local day has passed, so the two never overlap.
 */
export const CHOICES = ['keep', 'downgrade', 'cancel', 'move'] as const;
export type Choice = typeof CHOICES[number];
export const DEFAULT_DECISION_DAYS = 5;
export type EventKind = 'card_sent' | 'card_delivered' | 'reminder_sent' | 'reminder_delivered' | 'resend' | 'decision' | 'acknowledged' | 'execution';
export type RenewalEvent = { id: string; seq?: number; subscriptionId: string; period: string; kind: EventKind; choice: Choice | null;
  source: 'link' | 'dashboard' | 'default' | 'collector' | 'executor'; actor: string; nonce: string | null; detail: Record<string, unknown>; createdAt: string };
export type NewEvent = Omit<RenewalEvent, 'id' | 'createdAt'>;
export class DecisionInputError extends Error {}

// ---------------------------------------------------------------- signed links

/** A signed link: tenant, subscription, period and choice, a nonce shared by the card's four buttons, and an expiry. */
/** `a` is the subscription's schedule version (`anchorOf`) when the card went out: a link stops working once it changed. */
export type LinkClaims = { v: 1; t: string; s: string; p: string; c: Choice; n: string; e: number; a?: string };
const b64 = (value: Buffer | string) => Buffer.from(value).toString('base64url');
const mac = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest();
export function decisionSecret(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.AI_BILLS_DECISION_SECRET?.trim();
  return value && value.length >= 32 ? value : null;
}
export function signLink(claims: LinkClaims, secret: string): string {
  const payload = b64(JSON.stringify(claims));
  return `${payload}.${b64(mac(secret, payload))}`;
}
/** The claims of a link signed with `secret`, or why it cannot be used. Expiry is checked here; single use is the database's. */
export function verifyLink(token: string, secret: string, now = Date.now()): { ok: true; claims: LinkClaims } | { ok: false; reason: 'invalid' | 'expired' } {
  const match = /^([A-Za-z0-9_-]{10,1000})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return { ok: false, reason: 'invalid' };
  const expected = mac(secret, match[1]); const given = Buffer.from(match[2], 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'invalid' };
  let claims: LinkClaims;
  try { claims = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')); } catch { return { ok: false, reason: 'invalid' }; }
  if (claims?.v !== 1 || typeof claims.t !== 'string' || typeof claims.s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(claims.p ?? '') || !CHOICES.includes(claims.c)
    || typeof claims.n !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(claims.n) || typeof claims.e !== 'number') return { ok: false, reason: 'invalid' };
  return claims.e * 1000 <= now ? { ok: false, reason: 'expired' } : { ok: true, claims };
}
/** Links stay valid until the start of the day after the charge date in the tenant's timezone (epoch seconds, exclusive). */
export function linkExpiry(period: string, timezone = 'UTC'): number {
  const localDay = (instant: number) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(instant));
  // The first minute whose local date is after the period, searched around UTC midnight (offsets reach ±14 h; a clock
  // change at midnight moves the day start, so it is found, not computed).
  let low = Date.parse(`${period}T00:00:00Z`) - 15 * 3_600_000; let high = Date.parse(`${period}T00:00:00Z`) + 40 * 3_600_000;
  while (high - low > 60_000) { const middle = low + Math.floor((high - low) / 120_000) * 60_000; if (localDay(middle) > period) high = middle; else low = middle; }
  return Math.floor(high / 1000);
}
/**
 * Whether a decision still holds: the subscription's schedule version is the one it was made against (`anchor`: date,
 * period, price, end and their record versions), the period lies on that schedule, and it is not past the renewal the
 * overview derives now. Charges move the next date forward without touching the recorded date, so an accepted Move
 * survives them; a decision for a date that only a charge made reachable (January after a confirmed December) stops
 * holding once that charge is corrected away and December is unconfirmed again.
 */
export function decisionHolds(subscription: ProductSubscription | undefined, period: string, anchor: unknown, choice?: Choice | null): boolean {
  if (typeof anchor !== 'string' || !subscription || subscription.kind !== 'subscription') return false;
  // A plan that no longer bills (cancelled, expired, unknown, metered) has nothing left to decide or execute, whatever
  // its dates still say. Except a Move once the plan is cancelled: cancelling at the provider before the period end is
  // consistent with moving away, and the pools still have to be disabled at the period end.
  const billable = BILLABLE_STATUSES.has(subscription.status);
  const matches = billable ? anchorOf(subscription) === anchor : choice === 'move' && subscription.status === 'cancelled' && moveAnchors(subscription, period).includes(anchor);
  return matches && onSchedule(subscription, period) && reachable(subscription, period);
}
/**
 * The anchors a Move made on the billable plan may carry once the plan is cancelled: the same schedule with a billable
 * status, with or without an end date the cancellation recorded on or after the Move's date.
 */
function moveAnchors(subscription: ProductSubscription, period: string): string[] {
  const active = { ...subscription, status: 'active' };
  const ended = subscription.endsAt && subscription.endsAt.slice(0, 10) >= period ? [scheduleAnchor({ ...active, endsAt: null })] : [];
  return [scheduleAnchor(active), ...ended].filter((value): value is string => Boolean(value));
}
/** The version of a subscription's schedule a decision is made against (`scheduleAnchor`), computed from its fields. */
export function anchorOf(subscription: ProductSubscription | undefined): string | null {
  return subscription ? scheduleAnchor(subscription) : null;
}
/** Whether `period` is a renewal date of the subscription's schedule: its recorded renewal date or a whole number of billing periods from it. */
export function onSchedule(subscription: ProductSubscription | undefined, period: string): boolean {
  const anchor = subscription?.renewsAt?.slice(0, 10);
  if (!subscription || !anchor) return false;
  if (anchor === period) return true;
  if (subscription.period !== 'month' && subscription.period !== 'year') return false;
  for (let step = -36; step <= 120; step++) if (addPeriods(anchor, subscription.period, step) === period) return true;
  return false;
}
/**
 * Whether the derivation reaches `period`: it is not after the renewal the overview derives now (the next scheduled date,
 * or the first one still unconfirmed). Without a derivation (a plan no longer billable) only dates up to the recorded one.
 */
export function reachable(subscription: ProductSubscription | undefined, period: string): boolean {
  const renewal = subscription?.renewal;
  const limit = renewal && renewal.state !== 'none' ? renewal.nextRenewsAt : subscription?.renewsAt?.slice(0, 10) ?? null;
  return Boolean(limit) && period <= limit!;
}
export const newNonce = () => randomBytes(18).toString('base64url');

/**
 * What a decision acts on, fixed when it is recorded (spec: the decision record names the target plan of a Downgrade and
 * the target pool of a Move): `targetPools` from the operator's `[renewal.move_pools]` table (subscription id → Launch
 * pool names; operator configuration, never the repo), `targetPlan` from the dashboard request or the operator's
 * `[renewal.downgrade_plans]`. A Move without a mapped pool records `[]`: the executor hands it to an agent instead.
 *
 * The operator's tables are keyed by subscription id alone and belong to the instance configuration, so they apply to the
 * tenant that owns it (the default tenant) only, as the configured subscriptions do: another tenant's row with the same
 * id never gets the operator's pools or plan (`ownsConfig` false).
 */
export type DecisionTargets = { targetPlan?: string | null; targetPools?: string[] };
/** A Launch pool name as `launch pools --disable` takes it: never an option (no leading dash), no spaces. */
const POOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,99}$/;
export function movePools(config: Pick<AppConfig, 'renewal'>, subscriptionId: string, ownsConfig: boolean): string[] {
  const value = ownsConfig ? config.renewal?.move_pools?.[subscriptionId] : undefined;
  const list: unknown[] = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return [...new Set(list.filter((pool): pool is string => typeof pool === 'string' && POOL_NAME.test(pool)))];
}
export function decisionTargets(config: Pick<AppConfig, 'renewal'>, subscriptionId: string, choice: Choice, options: { ownsConfig: boolean; requestedPlan?: unknown }): DecisionTargets {
  const { ownsConfig, requestedPlan } = options;
  if (choice === 'move') return { targetPools: movePools(config, subscriptionId, ownsConfig) };
  if (choice !== 'downgrade') return {};
  const configured = ownsConfig ? config.renewal?.downgrade_plans?.[subscriptionId] : undefined;
  const plan = (typeof requestedPlan === 'string' && requestedPlan.trim() ? requestedPlan : typeof configured === 'string' ? configured : '').trim().slice(0, 100);
  return { targetPlan: plan || null };
}
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;

// ---------------------------------------------------------------- planning

export type CardButton = { choice: Choice; url: string };
/** `resend` with `attempt` n: the collector reserves attempt n (`resend` event) before sending again; one pass wins it. */
export type Card = { kind: 'card' | 'reminder'; resend: boolean; attempt: number; subscriptionId: string; period: string; anchor: string | null; nonce: string; daysLeft: number;
  title: string; lines: string[]; buttons: CardButton[] };
export type Acknowledgement = { subscriptionId: string; period: string; choice: Choice; source: RenewalEvent['source']; decisionId: string; message: Record<string, unknown> };
export type PendingAction = { decisionId: string; subscriptionId: string; period: string; choice: 'downgrade' | 'cancel' | 'move'; provider: string; plan: string;
  label: string; manageUrl: string | null; cancelUrl: string | null; periodEnded: boolean; started: boolean;
  /** Recorded with the decision (`decisionTargets`): the plan a Downgrade goes to (null: the agent asks), the pools a Move disables. */
  targetPlan: string | null; targetPools: string[];
  /** Pools of `targetPools` already reported disabled for this decision (`pool_disabled`): a resumed Move skips them. */
  poolsDisabled: string[];
  /** The schedule version the decision holds for: the executor sends it with `started`, and an agent re-asks with it before acting. */
  anchor: string };
/** A non-Keep decision that will not be executed any more (`decisionLapse`), listed so the collector and the dashboard say so. */
export type LapsedDecision = { decisionId: string; subscriptionId: string; period: string; choice: Choice; lapse: Lapse; label: string };
export type Plan = { defaults: NewEvent[]; cards: Card[]; acknowledgements: Acknowledgement[]; actions: PendingAction[]; lapsed: LapsedDecision[] };
/** `includeConfigured`: the tenant owns the instance configuration (the default tenant): its configured rows are carded
 * and the operator's mapping tables (Move pools) apply to its decisions. */
export type PlanOptions = { decisionDays?: number; includeConfigured?: boolean; now?: number };
/** A reserved message without a delivery report is offered again only after this long: another pass may still be sending it. */
export const RESEND_AFTER_MS = 3 * 60_000;

const daysUntil = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
const money = (amount: number | null, currency: string) => {
  if (amount === null) return 'price not recorded';
  // A currency code Intl does not know is shown as recorded rather than failing the whole plan.
  try { return new Intl.NumberFormat('en', { style: 'currency', currency }).format(amount); } catch { return `${amount} ${currency}`; }
};
const percent = (value: number | null) => value === null ? 'unknown' : `${Math.round(value)}%`;
const of = (events: RenewalEvent[], subscriptionId: string, period: string, kind: EventKind) => events.filter(event => event.kind === kind && event.subscriptionId === subscriptionId && event.period === period);
/**
 * The decision in force for a period: the latest one a person made (link or dashboard). A default Keep counts only when
 * nobody decided, so a tap that lands at the same moment as the default is never overridden by it.
 */
export function latestDecision(events: RenewalEvent[], subscriptionId: string, period: string): RenewalEvent | null {
  const decisions = of(events, subscriptionId, period, 'decision');
  return decisions.filter(event => event.source !== 'default').at(-1) ?? decisions.at(-1) ?? null;
}
/** The decision in force for a period: the latest one that still holds for the subscription's current schedule. */
export function decisionInForce(events: RenewalEvent[], subscription: ProductSubscription | undefined, subscriptionId: string, period: string): RenewalEvent | null {
  return latestDecision(events.filter(event => event.kind !== 'decision' || event.subscriptionId !== subscriptionId || event.period !== period
    || decisionHolds(subscription, period, event.detail.anchor, event.choice)), subscriptionId, period);
}
/**
 * Why a decision in force is no longer executed, or null while it is:
 * - `missed`: a Cancel or Downgrade whose charge was confirmed (the renewal derivation moved past its date) before it was
 *   carried out: the plan renewed anyway. Executing it now would act on a period the person never decided on.
 * - `superseded`: a later charge date of the same subscription has its own decision in force; that one is what counts.
 * A Move is not missed by its charge: it runs after the paid period, whether or not the plan renewed.
 */
export type Lapse = 'missed' | 'superseded';
export function decisionLapse(events: RenewalEvent[], subscription: ProductSubscription | undefined, decision: Pick<RenewalEvent, 'subscriptionId' | 'period' | 'choice'>): Lapse | null {
  if ((decision.choice === 'cancel' || decision.choice === 'downgrade') && charged(subscription, decision.period)) return 'missed';
  const later = new Set(events.filter(event => event.kind === 'decision' && event.subscriptionId === decision.subscriptionId && event.period > decision.period).map(event => event.period));
  for (const period of later) {
    const next = decisionInForce(events, subscription, decision.subscriptionId, period);
    if (next?.source === 'link' || next?.source === 'dashboard') return 'superseded';
  }
  return null;
}
/** The charge of `period` was confirmed: the derived renewal is past it (only a matching charge moves it past a date). */
function charged(subscription: ProductSubscription | undefined, period: string): boolean {
  const renewal = subscription?.renewal;
  return Boolean(renewal && renewal.state !== 'none' && renewal.confirmedBy.length && renewal.nextRenewsAt && (period < renewal.nextRenewsAt || (renewal.state === 'period_unknown' && period === renewal.nextRenewsAt)));
}

/**
 * The text of a card: price and payment card, last charge, quota use over the billing period, and the API-equivalent
 * value. Every figure has its own line and says «unknown» when it is not recorded, never left out or guessed. The
 * API-equivalent value is an estimate from metered usage and is never added to the price or to a payment.
 * `quota`: the weekly quota use over the period (`readQuotaUse`); undefined or null when it was not read or not known.
 */
export function cardLines(subscription: ProductSubscription, overview: ProductOverview, period: string, quota?: QuotaUse | null): string[] {
  const every = subscription.period === 'year' ? 'year' : subscription.period === 'month' ? 'month' : 'billing period';
  // The card that pays: the plan's own label, else the one the last charge was paid with (both last four digits at most).
  const card = subscription.paymentMethod ?? safePaymentMethod(subscription.lastCharge?.paymentMethod);
  const last = subscription.lastCharge;
  // The account first: two plans of one provider can look alike, and each card's buttons act on one of them only.
  const lines = [`Account: ${subscription.billingAccount && subscription.billingAccount !== subscription.label ? `${subscription.label} (billed to ${subscription.billingAccount})` : subscription.label}`,
    `${subscription.plan} · ${money(subscription.amount, subscription.currency)} per ${every}`,
    `Payment card: ${card ?? 'unknown'}`,
    `Charge on ${period}`,
    `Last charge: ${last ? `${last.at} · ${last.amount !== null && last.currency ? money(last.amount, last.currency) : 'amount unknown'}` : 'unknown'}`,
    `Quota use since ${quota?.since ?? 'the period start'}: ${quota && quota.peakPercent !== null ? `weekly limit peak ${percent(quota.peakPercent)}, latest ${percent(quota.latestPercent)} (${quota.latestAt?.slice(0, 10) ?? 'date unknown'})` : 'unknown'}`];
  // The label carries the account emails linked through the subscription's account keys (overview), the names usage rows use.
  // An email shared with another subscription (one login at two providers) cannot be split: no usage figure then.
  const labels = overview.subscriptions.filter(other => other.id !== subscription.id).flatMap(other => other.label.split(', '));
  const names = new Set(subscription.accountKeys.length ? subscription.label.split(', ').filter(name => !labels.includes(name)) : []);
  const usage = (overview.usage.byAccount ?? []).filter(row => names.has(row.name));
  const tokens = usage.reduce((total, row) => total + row.tokens, 0);
  const priced = usage.every(row => row.apiEquivalentUsd !== null);
  const api = usage.reduce((total, row) => total + (row.apiEquivalentUsd ?? row.pricedApiEquivalentUsd ?? 0), 0);
  const value = !usage.length ? 'unknown' : priced ? money(api, 'USD') : api > 0 ? `at least ${money(api, 'USD')}` : 'unknown';
  lines.push(`API equivalent, ${overview.month} so far: ${value}${usage.length ? ` from ${tokens.toLocaleString('en')} tokens` : ''} (an estimate, not a payment; not added to the price)`);
  for (const condition of subscription.conditions ?? []) {
    if (condition.kind === 'price_change') lines.push(`Price changed: last charge ${money(condition.chargeAmount, condition.currency)} vs ${money(condition.expectedAmount, condition.currency)}`);
    if (condition.kind === 'payment_failed') lines.push(`Payment failed since ${condition.since}`);
  }
  return lines;
}

/**
 * What to do now (`today` is the tenant's local date). `link` builds a button URL for (subscription, period, choice, nonce).
 * - A card is reserved (`card_sent`) by the collector before sending and marked `card_delivered` after; until then it is
 *   offered again with the same nonce, so a lost report never makes a second, different card. Same for the reminder.
 *   A resend is offered only `RESEND_AFTER_MS` after the last attempt and is reserved too (`resend`, numbered), so two
 *   passes never both send it.
 * - Every period whose card of the current schedule version was reserved and whose charge date passed without a decision
 *   gets a default Keep (recorded once, by the caller). A card of an older version is dead: it gets no default.
 * - Decided periods with delivered messages and no acknowledgement are acknowledged (card and reminder edited together).
 * - Downgrade and Cancel become actions now, Move only once the charge date has passed, until the executor reports the
 *   step that hands them over: `task_created` (an agent task opened; the agent then reports its own `started` and `done`)
 *   or `done` (the executor finished it itself, e.g. disabled the Move's pools).
 * - A decision in force that lapsed (`decisionLapse`: a Cancel or Downgrade whose charge was confirmed first, or any
 *   decision replaced by one about a later charge) is never an action; it is listed in `lapsed` until carried out.
 * - Rows from the instance configuration (not the tenant's own snapshot) are carded only when `includeConfigured`.
 */
export function plan(overview: ProductOverview, events: RenewalEvent[], today: string, link: (claims: Omit<LinkClaims, 'v' | 't' | 'e'>) => string, options: PlanOptions = {}): Plan {
  const decisionDays = options.decisionDays ?? DEFAULT_DECISION_DAYS;
  const now = options.now ?? Date.now();
  const result: Plan = { defaults: [], cards: [], acknowledgements: [], actions: [], lapsed: [] };
  const byId = new Map(overview.subscriptions.map(value => [value.id, value]));
  // Cards, reminders and their deliveries belong to one version of the schedule (`detail.anchor`): after the operator
  // changes the renewal date, the next card is a new one with a new nonce, never a continuation of the old one.
  const versioned = (subscriptionId: string, period: string, kind: EventKind, anchor: string | null) => of(events, subscriptionId, period, kind).filter(event => (event.detail.anchor ?? null) === anchor);
  // The decision in force for a period: the latest one that still holds for the subscription's current schedule
  // (a default Keep holds for the card version it closed).
  const inForce = (all: RenewalEvent[], subscriptionId: string, period: string) => decisionInForce(all, byId.get(subscriptionId), subscriptionId, period);
  for (const card of events.filter(event => event.kind === 'card_sent')) {
    const anchor = typeof card.detail.anchor === 'string' ? card.detail.anchor : null;
    const subscription = byId.get(card.subscriptionId);
    // Only the current schedule version's card is live: a default for an older card would never hold and would take the
    // live card's place.
    if (!anchor || !decisionHolds(subscription, card.period, anchor)) continue;
    if (card.period < today && !inForce(events, card.subscriptionId, card.period) && !result.defaults.some(row => row.subscriptionId === card.subscriptionId && row.period === card.period && row.detail.anchor === anchor))
      result.defaults.push({ subscriptionId: card.subscriptionId, period: card.period, kind: 'decision', choice: 'keep', source: 'default', actor: 'zecori',
        nonce: `default:${createHash('sha256').update(`${card.subscriptionId}\0${card.period}\0${anchor}`).digest('hex').slice(0, 40)}`, detail: { reason: 'No answer by the charge date', anchor } });
  }
  const decided = [...events, ...result.defaults.map(row => ({ ...row, id: '', createdAt: '' }))];
  for (const subscription of overview.subscriptions) {
    if (!subscription.stableId || subscription.kind !== 'subscription' || !BILLABLE_STATUSES.has(subscription.status)) continue;
    if (subscription.origin === 'config' && !options.includeConfigured) continue;
    const period = subscription.renewal?.state === 'scheduled' ? subscription.renewal.nextRenewsAt : null;
    if (!period) continue;
    const left = daysUntil(today, period);
    if (left < 0 || left > decisionDays || inForce(decided, subscription.id, period)) continue;
    const anchor = anchorOf(subscription);
    const card = versioned(subscription.id, period, 'card_sent', anchor)[0];
    const reminder = versioned(subscription.id, period, 'reminder_sent', anchor)[0];
    const cardNonce = typeof card?.detail.nonce === 'string' && NONCE.test(card.detail.nonce) ? card.detail.nonce : null;
    // An undelivered message is sent again once its last attempt is old enough to have failed; the attempt is numbered.
    const retry = (sent: RenewalEvent, of: Card['kind']) => {
      const attempts = versioned(subscription.id, period, 'resend', anchor).filter(event => event.detail.of === of);
      const last = Math.max(Date.parse(sent.createdAt), ...attempts.map(event => Date.parse(event.createdAt)));
      return now - last >= RESEND_AFTER_MS ? attempts.length + 1 : null;
    };
    let kind: Card['kind'] | null = null; let attempt = 0;
    // A first card on the charge day itself comes too late to decide anything: it is not sent (the default Keep applies).
    if (!card) kind = left >= 1 ? 'card' : null;
    else if (!versioned(subscription.id, period, 'card_delivered', anchor).length) { const next = retry(card, 'card'); if (next) { kind = 'card'; attempt = next; } }
    else if (left <= 1 && !reminder) kind = 'reminder';
    else if (left <= 1 && !versioned(subscription.id, period, 'reminder_delivered', anchor).length) { const next = retry(reminder, 'reminder'); if (next) { kind = 'reminder'; attempt = next; } }
    if (!kind) continue;
    const resend = attempt > 0;
    // A reminder and a resend reuse the card's nonce, so a button pressed on any of the messages closes them all.
    const nonce = cardNonce ?? newNonce();
    result.cards.push({ kind, resend, attempt, subscriptionId: subscription.id, period, anchor, nonce, daysLeft: left, title: `${kind === 'reminder' ? 'Reminder: ' : ''}${subscription.provider} renews in ${left} day${left === 1 ? '' : 's'}`,
      lines: cardLines(subscription, overview, period), buttons: CHOICES.map(choice => ({ choice, url: link({ s: subscription.id, p: period, c: choice, n: nonce, a: anchor ?? undefined }) })) });
  }
  // Each delivered message of a period shows the decision in force: acknowledged once per (decision, message), so a late
  // reminder, a changed decision or an older card version is edited to show it.
  const periods = new Set(events.filter(event => event.kind === 'card_sent').map(event => `${event.subscriptionId}\0${event.period}`));
  for (const key of periods) {
    const [subscriptionId, period] = key.split('\0');
    const decision = inForce(decided, subscriptionId, period);
    if (!decision?.choice || !decision.id) continue;
    // A delivery whose message is unknown (`detail.unknown`: the send timed out) has nothing to edit.
    const messages = [...of(events, subscriptionId, period, 'card_delivered'), ...of(events, subscriptionId, period, 'reminder_delivered')].filter(event => typeof event.detail.message_id === 'number')
      .map(event => ({ chat_id: event.detail.chat_id, message_id: event.detail.message_id }));
    const messageKey = (detail: Record<string, unknown>) => `${String(detail.chat_id ?? '')}:${String(detail.message_id)}`;
    const done = new Set(of(events, subscriptionId, period, 'acknowledged').filter(event => event.detail.decisionId === decision.id).map(event => messageKey(event.detail)));
    for (const message of messages) if (!done.has(messageKey(message)))
      result.acknowledgements.push({ subscriptionId, period, choice: decision.choice, source: decision.source, decisionId: decision.id, message });
  }
  const execution = (decisionId: string, state: string) => events.some(event => event.kind === 'execution' && event.detail.decisionId === decisionId && event.detail.state === state);
  const keys = new Set(events.filter(event => event.kind === 'decision').map(event => `${event.subscriptionId}\0${event.period}`));
  for (const key of keys) {
    const [subscriptionId, period] = key.split('\0');
    const decision = inForce(events, subscriptionId, period);
    if (!decision?.choice || decision.choice === 'keep' || execution(decision.id, 'done')) continue;
    const subscription = byId.get(subscriptionId);
    // Never for an instance-configured row of a tenant that does not own it.
    if (subscription?.origin === 'config' && !options.includeConfigured) continue;
    // Paid before it was carried out, or replaced by a decision about a later charge: listed, never executed silently.
    const lapse = decisionLapse(events, subscription, decision);
    if (lapse) { result.lapsed.push({ decisionId: decision.id, subscriptionId, period, choice: decision.choice, lapse, label: subscription?.label ?? subscriptionId }); continue; }
    if (execution(decision.id, 'task_created')) continue;
    const periodEnded = period < today;
    if (decision.choice === 'move' && !periodEnded) continue;
    // The operator's pools apply to the tenant that owns the instance configuration only (`decisionTargets`); a record
    // that names pools for another tenant is handed to an agent instead.
    const targetPools = options.includeConfigured && Array.isArray(decision.detail.targetPools) ? decision.detail.targetPools.filter((pool): pool is string => typeof pool === 'string' && POOL_NAME.test(pool)) : [];
    result.actions.push({ decisionId: decision.id, subscriptionId, period, choice: decision.choice, provider: subscription?.provider ?? '', plan: subscription?.plan ?? '',
      label: subscription?.label ?? subscriptionId, manageUrl: subscription?.manageUrl ?? null, cancelUrl: subscription?.cancelUrl ?? null, periodEnded, started: execution(decision.id, 'started'),
      anchor: String(decision.detail.anchor), targetPlan: typeof decision.detail.targetPlan === 'string' ? decision.detail.targetPlan : null, targetPools,
      poolsDisabled: [...new Set(events.filter(event => event.kind === 'execution' && event.detail.decisionId === decision.id && event.detail.state === 'pool_disabled' && typeof event.detail.pool === 'string')
        .map(event => String(event.detail.pool)))].filter(pool => targetPools.includes(pool)) });
  }
  return result;
}

// ---------------------------------------------------------------- store

/** Serialises writes about one subscription (all its periods) for the rest of the transaction. */
async function lockPeriod(tx: Db, tenantId: string, event: { subscriptionId: string }) {
  await lockSubscription(tx, tenantId, event.subscriptionId);
}
/**
 * Serialises renewal writes and subscription edits of one subscription for the rest of the transaction. It also holds
 * the tenant's schedule lock shared, so a snapshot being stored (which takes it exclusively, `lockSchedules`) never
 * changes a schedule between a check and its write. Always tenant first, then subscription: no lock-order deadlock.
 */
export async function lockSubscription(tx: Db, tenantId: string, subscriptionId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext(${`renewal-schedules|${tenantId}`}))`);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`renewal|${tenantId}|${subscriptionId}`}))`);
}
/** Every subscription of the tenant at once, for the rest of the transaction: taken by snapshot ingest. */
export async function lockSchedules(tx: Db, tenantId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`renewal-schedules|${tenantId}`}))`);
}

const row = (value: typeof renewalEvents.$inferSelect): RenewalEvent => ({ id: value.id, seq: value.seq, subscriptionId: value.subscriptionId, period: value.period, kind: value.kind, choice: value.choice,
  source: value.source, actor: value.actor, nonce: value.nonce, detail: (value.detail ?? {}) as Record<string, unknown>, createdAt: value.createdAt.toISOString() });
export type DecisionStore = { read(): Promise<RenewalEvent[]>; add(event: NewEvent): Promise<RenewalEvent | null>;
  /** Insert under the subscription's lock after `check` approved its events (every period: a decision about a later
   * charge supersedes an earlier one) read in the same transaction: a decision and an execution start never interleave.
   * `check` returning false inserts nothing. */
  addChecked(event: NewEvent, check: (events: RenewalEvent[], versions: Versions) => boolean): Promise<{ allowed: boolean; event: RenewalEvent | null }>;
  /** The versions the overview of this subscription depends on: its saved edit, the tenant's latest snapshot and journal. */
  versions(subscriptionId: string): Promise<Versions> };
/**
 * Compared before and under the lock: an edit, a new snapshot or a journal record (a charge or its correction moves the
 * derived renewal) in between refuses the write. The journal is append-only, so its row count and newest insert name its
 * version; journal writes take the tenant's schedule lock (`lockSchedules`) and cannot land between this check and the insert.
 */
export type Versions = { overrideWrittenAt: string | null; snapshotId: string | null; journal: string };
export const sameVersions = (a: Versions, b: Versions) => a.overrideWrittenAt === b.overrideWrittenAt && a.snapshotId === b.snapshotId && a.journal === b.journal;
async function readVersions(tx: Db, tenantId: string, subscriptionId: string): Promise<Versions> {
  const [saved] = await tx.select({ override: subscriptionOverrides.override }).from(subscriptionOverrides)
    .where(and(eq(subscriptionOverrides.tenantId, tenantId), eq(subscriptionOverrides.subscriptionId, subscriptionId)));
  const written = (saved?.override as { updatedAt?: unknown } | undefined)?.updatedAt;
  const [latest] = await tx.select({ id: snapshots.id }).from(snapshots).where(eq(snapshots.tenantId, tenantId)).orderBy(desc(snapshots.receivedAt), desc(snapshots.id)).limit(1);
  const [journal] = await tx.select({ count: sql<string>`count(*)::text`, newest: sql<string | null>`max(${journalRecords.createdAt})::text` }).from(journalRecords).where(eq(journalRecords.tenantId, tenantId));
  return { overrideWrittenAt: typeof written === 'string' ? written : null, snapshotId: latest?.id ?? null, journal: `${journal?.count ?? '0'}|${journal?.newest ?? ''}` };
}
/** Insert-only. `add` answers null when a unique rule (a used nonce, a second card for a period) refused the row. */
export function dbDecisionStore(db: Db, tenantId: string): DecisionStore {
  return {
    async read() {
      // Insertion order (drizzle/0010): the order of `latestDecision`. `created_at` is not it (see the migration).
      const rows = await withTenant(db, tenantId, tx => tx.select().from(renewalEvents).where(eq(renewalEvents.tenantId, tenantId)).orderBy(asc(renewalEvents.seq)));
      return rows.map(row);
    },
    async add(event) {
      return withTenant(db, tenantId, async tx => {
        await lockPeriod(tx, tenantId, event);
        const [inserted] = await tx.insert(renewalEvents).values({ tenantId, ...event }).onConflictDoNothing().returning();
        return inserted ? row(inserted) : null;
      });
    },
    async versions(subscriptionId) {
      return withTenant(db, tenantId, tx => readVersions(tx, tenantId, subscriptionId));
    },
    async addChecked(event, check) {
      return withTenant(db, tenantId, async tx => {
        await lockPeriod(tx, tenantId, event);
        const current = (await tx.select().from(renewalEvents).where(and(eq(renewalEvents.tenantId, tenantId), eq(renewalEvents.subscriptionId, event.subscriptionId)))
          .orderBy(asc(renewalEvents.seq))).map(row);
        // Read on this transaction's own connection while the lock is held: an edit of the subscription (which takes the
        // same lock) waits, and the caller compares this version with the overview it read before.
        if (!check(current, await readVersions(tx, tenantId, event.subscriptionId))) return { allowed: false, event: null };
        const [inserted] = await tx.insert(renewalEvents).values({ tenantId, ...event }).onConflictDoNothing().returning();
        return { allowed: true, event: inserted ? row(inserted) : null };
      });
    },
  };
}

/** Decisions per subscription for the dashboard, each with what the executor did about it. Empty without a database. */
export async function decisionSummaries(db: Db | null, tenantId: string | null, subscriptions: ProductSubscription[] = []): Promise<Record<string, DecisionSummary[]>> {
  if (!db || !tenantId) return {};
  try {
    const events = await dbDecisionStore(db, tenantId).read();
    const executions = new Map<string, string>();
    const finished = new Set<string>();
    for (const event of events) if (event.kind === 'execution') {
      const id = String(event.detail.decisionId ?? '');
      if (event.detail.state === 'done') finished.add(id);
      // A `done` is final: a late progress report does not turn it back into "in progress".
      if (!finished.has(id) || event.detail.state === 'done')
        executions.set(id, String(event.detail.state === 'done' ? event.detail.result ?? 'done' : event.detail.state === 'task_created' ? 'task_created' : 'in progress'));
    }
    const result: Record<string, DecisionSummary[]> = {};
    for (const event of events) if (event.kind === 'decision' && event.choice) {
      const subscription = subscriptions.find(value => value.id === event.subscriptionId);
      // Made against an earlier version of the renewal schedule (a default Keep included: it closed a card of that
      // version): kept in the history, never shown as in force. A decision already carried out is history, not stale.
      const stale = !finished.has(event.id) && !decisionHolds(subscription, event.period, event.detail.anchor, event.choice);
      // In force but no longer executed (paid before it was carried out, or replaced by a later charge's decision).
      const inForce = !stale && !finished.has(event.id) && event.choice !== 'keep' && decisionInForce(events, subscription, event.subscriptionId, event.period)?.id === event.id;
      (result[event.subscriptionId] ??= []).push({ period: event.period, choice: event.choice, source: event.source, at: event.createdAt, executed: executions.get(event.id) ?? null,
        stale, lapse: inForce ? decisionLapse(events, subscription, event) : null });
    }
    // The decision in force is listed last: a person's decision over a default Keep of the same period.
    // Within a source, insertion order (the read order) is kept: `sort` is stable.
    for (const list of Object.values(result)) list.sort((a, b) => a.period.localeCompare(b.period) || Number(a.source !== 'default') - Number(b.source !== 'default'));
    return result;
  } catch { return {}; }
}

/**
 * One subscription's renewal history for the dashboard, newest first (`renewal_events` insertion order, reversed): cards,
 * reminders, their deliveries, decisions (with who made them and their targets) and execution reports. Read-only. Message
 * ids, chats, link nonces and schedule versions stay on the server: the page shows what happened, not how to replay it.
 */
export type HistoryEntry = { id: string; at: string; period: string; kind: EventKind; choice: Choice | null; source: RenewalEvent['source']; actor: string;
  targetPlan: string | null; targetPools: string[]; state: string | null; result: string | null; pool: string | null; attempt: number | null;
  deliveryUnknown: boolean; reason: string | null; decisionChoice: Choice | null };
export const HISTORY_LIMIT = 200;
export function renewalHistory(events: RenewalEvent[], subscriptionId: string, limit = HISTORY_LIMIT): HistoryEntry[] {
  const own = events.filter(event => event.subscriptionId === subscriptionId);
  const choices = new Map(own.filter(event => event.kind === 'decision').map(event => [event.id, event.choice]));
  const str = (value: unknown) => typeof value === 'string' && value ? value.slice(0, 200) : null;
  return own.slice().reverse().slice(0, limit).map(event => {
    const d = event.detail;
    return { id: event.id, at: event.createdAt, period: event.period, kind: event.kind, choice: event.choice, source: event.source, actor: event.actor,
      targetPlan: event.kind === 'decision' ? str(d.targetPlan) : null,
      targetPools: event.kind === 'decision' && Array.isArray(d.targetPools) ? d.targetPools.filter((pool): pool is string => typeof pool === 'string').slice(0, 20) : [],
      state: event.kind === 'execution' ? str(d.state) : null, result: event.kind === 'execution' ? str(d.result) : null,
      pool: event.kind === 'execution' ? str(d.pool) : null,
      attempt: event.kind === 'resend' && typeof d.attempt === 'number' ? d.attempt : null,
      deliveryUnknown: (event.kind === 'card_delivered' || event.kind === 'reminder_delivered') && d.unknown === true,
      reason: event.kind === 'decision' ? str(d.reason) : null,
      decisionChoice: typeof d.decisionId === 'string' ? choices.get(d.decisionId) ?? null : null };
  });
}

/**
 * Whether the collector may reserve a message now (`card_sent`, `reminder_sent`, `resend`), judged under the
 * subscription's lock: the reservation names the schedule version its card was planned for, which must still be the
 * subscription's (a card planned before an edit would go out stale); nothing is sent for a period that already has a
 * decision in force (a Keep made on the dashboard after the plan was fetched); and a resend is refused once the message
 * it resends was reported delivered, or its delivery reported unknown (by another collector pass, after this one planned it).
 */
export function reservationAllowed(event: NewEvent, events: RenewalEvent[], subscription: ProductSubscription | undefined): boolean {
  const anchor = typeof event.detail.anchor === 'string' ? event.detail.anchor : null;
  if (!anchor || anchor !== anchorOf(subscription)) return false;
  if (decisionInForce(events, subscription, event.subscriptionId, event.period)) return false;
  if (event.kind !== 'resend') return true;
  const delivered: EventKind = event.detail.of === 'reminder' ? 'reminder_delivered' : 'card_delivered';
  return !of(events, event.subscriptionId, event.period, delivered).some(other => other.detail.anchor === anchor);
}

/** Validates an event posted by the collector. Reservations name the card's nonce; deliveries name the message. */
export function validateCollectorEvent(input: unknown): NewEvent {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new DecisionInputError('Expected an event object');
  const body = input as Record<string, unknown>;
  const kinds = ['card_sent', 'card_delivered', 'reminder_sent', 'reminder_delivered', 'resend', 'acknowledged', 'execution'] as const;
  if (!kinds.includes(body.kind as typeof kinds[number])) throw new DecisionInputError('Invalid event kind');
  if (typeof body.subscriptionId !== 'string' || !body.subscriptionId || body.subscriptionId.length > 200) throw new DecisionInputError('Invalid subscription');
  if (typeof body.period !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.period)) throw new DecisionInputError('Invalid period');
  const detail = body.detail && typeof body.detail === 'object' && !Array.isArray(body.detail) ? body.detail as Record<string, unknown> : {};
  if (JSON.stringify(detail).length > 4000) throw new DecisionInputError('Detail too large');
  const kind = body.kind as NewEvent['kind'];
  if ((kind === 'card_sent' || kind === 'reminder_sent') && (typeof detail.nonce !== 'string' || !NONCE.test(detail.nonce))) throw new DecisionInputError('A card names its link nonce');
  // `unknown`: the send may have reached Telegram (it timed out after the request went out) and no message ref came back.
  // It counts as delivered, so the message is not sent a second time; there is nothing to edit later.
  if ((kind === 'card_delivered' || kind === 'reminder_delivered') && detail.unknown !== true && (detail.chat_id === undefined || typeof detail.message_id !== 'number')) throw new DecisionInputError('A delivery names its message');
  if (detail.anchor !== undefined && detail.anchor !== null && (typeof detail.anchor !== 'string' || detail.anchor.length > 100)) throw new DecisionInputError('Invalid schedule version');
  let nonce: string | null = null;
  if (kind === 'resend') {
    // Attempt n of sending a message again: unique, so of two passes offered the same resend only one sends it.
    if (typeof detail.nonce !== 'string' || !NONCE.test(detail.nonce) || (detail.of !== 'card' && detail.of !== 'reminder')
      || typeof detail.attempt !== 'number' || !Number.isInteger(detail.attempt) || detail.attempt < 1 || detail.attempt > 1000) throw new DecisionInputError('A resend names its card, message and attempt');
    nonce = `resend:${detail.of}:${detail.nonce}:${detail.attempt}`;
  }
  if (kind === 'acknowledged') {
    if (typeof detail.decisionId !== 'string' || !/^[0-9a-f-]{36}$/.test(detail.decisionId) || typeof detail.message_id !== 'number') throw new DecisionInputError('An acknowledgement names its decision and message');
    nonce = `ack:${detail.decisionId}:${String(detail.chat_id ?? '').slice(0, 20)}:${detail.message_id}`;
  }
  if (kind === 'execution') {
    if (typeof detail.decisionId !== 'string' || !/^[0-9a-f-]{36}$/.test(detail.decisionId)) throw new DecisionInputError('An execution names its decision');
    // `started`: a check before acting (the collector before it opens a task or disables pools, the agent before it acts on
    // the provider). `task_created`: the collector handed the decision to an agent; the agent's `started` and `done` follow.
    // `done`: carried out (by the collector for pools, by the agent on the provider), with its result.
    // `pool_disabled`: one pool of a Move disabled (with `pool`), reported per pool so a resumed Move skips it.
    if (detail.state !== 'started' && detail.state !== 'task_created' && detail.state !== 'done' && detail.state !== 'pool_disabled') throw new DecisionInputError('Execution state is started, task_created, pool_disabled or done');
    if (detail.state === 'pool_disabled' && (typeof detail.pool !== 'string' || !POOL_NAME.test(detail.pool))) throw new DecisionInputError('A disabled pool names the pool');
    // A start names the schedule version the executor was given: it is refused when that is no longer the current one.
    if (detail.state === 'started' && (typeof detail.anchor !== 'string' || !detail.anchor)) throw new DecisionInputError('An execution start names its schedule version');
    // One of each state per decision, enforced by the nonce index (a repeated `started` is a check, not a new row).
    nonce = detail.state === 'pool_disabled' ? `pool:${detail.decisionId}:${detail.pool}` : `${detail.state === 'done' ? 'done' : detail.state === 'task_created' ? 'task' : 'exec'}:${detail.decisionId}`;
  }
  return { subscriptionId: body.subscriptionId, period: body.period, kind, choice: null, source: kind === 'execution' ? 'executor' : 'collector', actor: 'collector', nonce, detail };
}
