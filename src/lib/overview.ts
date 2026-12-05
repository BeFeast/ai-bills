import { loadConfig, type AppConfig } from './config';
import { defaultTenantSlug } from './db';
import { currentMonth, journalRecordsFromRows, safePaymentMethod, type FinancialRecord } from './accounting';
import { BILLABLE_STATUSES, SUBSCRIPTION_BILLING_FIELDS, chargedWhileCancelled, evidenceCharges, chargesFromOneSource, parseEvidence, paymentFailure, type UnknownCharge, SUBSCRIPTION_CATEGORIES, SUBSCRIPTION_KINDS, chargesBySubscription, deriveRenewal, lastCharge, localDate, monthToDate, priceConditions, scheduleAnchor, type LastCharge, type Renewal, type SubscriptionCategory, type SubscriptionCondition, type SubscriptionKind } from './renewals';
import { overrideScheduleVersion, readSubscriptionOverrides, type SubscriptionOverride } from './subscription-overrides';
import { journalStoreFor, overridesStoreFor, readSnapshot, type Scope } from './storage';
import { credentialSafeName } from './redact';

export type SubscriptionConfig = {
  id: string; provider: string; label?: string; plan: string; status?: string;
  amount?: number; currency?: string; period?: 'month' | 'year' | 'unknown';
  replaces_provider?: string; quantity?: number; renews_at?: string; ends_at?: string; manage_url?: string; login_url?: string;
  account_keys?: string[]; source_note?: string; observed_at?: string;
  cost_evidence?: 'verified' | 'declared' | 'estimated' | 'unknown';
  category?: SubscriptionCategory; kind?: SubscriptionKind; payment_method?: string; billing_account?: string;
  last_charge_at?: string; last_charge_amount?: number; last_charge_currency?: string; cancel_url?: string;
};
/**
 * `paymentMethod` is a label with the last four card digits at most; `billingAccount` is the login the provider bills.
 * `renewal`, `lastCharge`, `monthToDate` and `conditions` are derived from journal charges and are never written back.
 */
export type ProductSubscription = {
  id: string; provider: string; label: string; plan: string; status: string;
  amount: number | null; currency: string; period: 'month' | 'year' | 'unknown';
  quantity: number | null; renewsAt: string | null; endsAt: string | null;
  manageUrl: string | null; loginUrl: string | null; accountKeys: string[];
  sourceNote: string; observedAt: string | null;
  costEvidence: 'verified' | 'declared' | 'estimated' | 'unknown';
  category: SubscriptionCategory; kind: SubscriptionKind; paymentMethod: string | null; billingAccount: string | null;
  lastChargeAt: string | null; lastChargeAmount: number | null; lastChargeCurrency: string | null; cancelUrl: string | null;
  /** False when the id came from the row's position in the inventory: a removed row would hand it to the next one, so charges and billing edits never attach to it. */
  stableId: boolean;
  /** The schedule version decisions bind to (`scheduleAnchor`): set by the overview, sent back by the dashboard with a decision. */
  anchor?: string | null;
  /** When the record that sets the renewal schedule (date, end, period) was last written: a saved edit that touches the
   * schedule, otherwise the inventory row's observation time. Decisions are bound to it. */
  scheduleVersion?: string | null;
  /** `config`: declared in the instance configuration (shared by every tenant); `snapshot`: the tenant's own collector data. */
  origin?: 'config' | 'snapshot';
  /** True when `status` is `past_due` because of a failed payment in the evidence, not because it was recorded so. */
  statusDerived?: boolean;
  renewal?: Renewal; lastCharge?: LastCharge | null; monthToDate?: { currency: string; amount: number }[]; conditions?: SubscriptionCondition[];
};
/**
 * `apiEquivalentUsd` and `pricedApiEquivalentUsd` are verified prices only. A model priced only through an
 * earlier version of its family is an estimate: `estimatedApiEquivalentUsd`, with `estimatedFrom` naming the
 * source model per estimated model. `unpricedRequests` counts billable requests with no price at all.
 * The three optional fields are absent when the collector predates them. `tokenUsageUnknown` counts requests whose
 * token evidence is incomplete: `tokens` is then a known subtotal, not the full usage.
 */
export type OverviewUsageGroup = { name: string; tokens: number; tokenUsageUnknown?: number; requests: number; apiEquivalentUsd: number | null; pricedApiEquivalentUsd: number | null; estimatedApiEquivalentUsd?: number | null; unpricedRequests?: number; estimatedFrom?: Record<string, string>; failed?: number; rateLimited?: number; lastRequestAt?: string | null };
/** A model without a verified price, costed at the list price of `from` (an earlier version of the same family and tier). */
export type OverviewEstimate = { tokens: number; usd: number | null; from: string };
/** One proxy upstream (provider + account) in the rolling 24-hour window. Names are masked when they look like keys. */
export type OverviewUpstreamActivity = OverviewUsageGroup & { provider: string };
export type OverviewRecentUsage = { windowHours: number; observedAt: string | null; periodStart: string | null; periodEnd: string | null; requests: number | null; failed: number; rateLimited: number; byUpstream: OverviewUpstreamActivity[]; byAccount: OverviewUsageGroup[] };
export type ProductOverview = {
  month: string;
  links?: { proxyManagementUrl: string | null };
  subscriptions: ProductSubscription[];
  /** Fixed-price plans only: `payg` and `prepaid` rows are counted in `meteredCount` and never priced into the monthly total. */
  summary: { activeSubscriptionCount: number; subscriptionCountComplete: boolean; knownMonthlyCosts: { currency: string; amount: number }[]; unknownPriceCount: number; monthlyCostEvidence: 'verified' | 'declared' | 'estimated' | 'unknown'; meteredCount?: number; renewalsNotConfirmed?: number; priceChanges?: number; paymentFailures?: number; chargedWhileCancelled?: number };
  usage: { period: 'month'; apiEquivalentUsd: number | null; pricedApiEquivalentUsd: number | null; estimatedApiEquivalentUsd: number | null; estimated: Record<string, OverviewEstimate>; tokens: number | null; requests: number | null; byClient: OverviewUsageGroup[]; byProject: OverviewUsageGroup[]; byModel: OverviewUsageGroup[]; byAccount?: OverviewUsageGroup[]; reconciliation?: { status: string; confirmedTokens: number | null; confirmedRequests: number | null; nativeObservations: number | null; legacyObservations: number }; unpriced: Record<string, number>; observedAt: string | null; last24h?: OverviewRecentUsage };
  features: { routing: boolean };
  /** Recurring-looking charges from receipts or statements that match no subscription: for the operator to map, never counted. */
  unknownCharges?: UnknownCharge[];
  /** The collector could not read every statement or the receipts file: payment states may be missing. */
  billingEvidenceIncomplete?: boolean;
  /** Renewal decisions per subscription id, oldest first (added by the API route from renewal_events). */
  decisions?: Record<string, DecisionSummary[]>;
};
export type DecisionSummary = { period: string; choice: 'keep' | 'downgrade' | 'cancel' | 'move'; source: string; at: string; executed: string | null; stale?: boolean;
  /** In force but not executed any more: `missed` (charged before it was carried out) or `superseded` (a later charge has its own decision). */
  lapse?: 'missed' | 'superseded' | null };
type Row = Record<string, unknown>;
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(row) : [];
/** The routing service was retired; its tab and proxy linkage only render when it is explicitly configured. */
export const routingConfigured = () => Boolean(process.env.AI_BILLS_ROUTING_URL && process.env.AI_BILLS_ROUTING_TOKEN);
const text = (value: unknown): string => typeof value === 'string' ? value : '';
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const key = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const url = (value: unknown): string | null => { try { const parsed = new URL(text(value)); return ['https:', 'http:'].includes(parsed.protocol) && !/\s/.test(text(value)) ? parsed.href : null; } catch { return null; } };
const date = (value: unknown): string | null => { const v = text(value); return /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(v) && Number.isFinite(Date.parse(v)) ? v : null; };
const links: Record<string, [string, string]> = {
  anthropic: ['https://claude.ai/login', 'https://claude.ai/new#settings/usage'],
  openai: ['https://chatgpt.com/auth/login', 'https://chatgpt.com/#settings'],
  google: ['https://accounts.google.com/', 'https://one.google.com/settings'],
  ollamacloud: ['https://ollama.com/signin', 'https://ollama.com/settings'],
  kimi: ['https://www.kimi.ai/', 'https://www.kimi.ai/code/console'],
  // grok.com/settings and opencode.ai/workspace answer 404; billing is a grok.com panel, and /auth lands in the signed-in workspace.
  xai: ['https://grok.com/', 'https://grok.com/?_s=billing'],
  opencodesst: ['https://opencode.ai/auth', 'https://opencode.ai/auth'],
};
function subscription(raw: Row, fallbackId: string): ProductSubscription {
  const provider = text(raw.provider); const defaults = links[key(provider)];
  const period = raw.period === 'month' || raw.period === 'year' ? raw.period : 'unknown';
  const amount = number(raw.amount);
  const evidence = ['verified', 'declared', 'estimated'].includes(text(raw.cost_evidence)) ? raw.cost_evidence as ProductSubscription['costEvidence'] : amount === null ? 'unknown' : 'declared';
  const result: ProductSubscription = { id: text(raw.id) || fallbackId, provider, label: text(raw.label) || provider, plan: text(raw.plan) || 'Plan not recorded',
    status: text(raw.status) || 'unknown', amount, currency: /^[A-Z]{3}$/.test(text(raw.currency)) ? text(raw.currency) : 'USD', period,
    quantity: raw.quantity === null ? null : number(raw.quantity) ?? 1, renewsAt: date(raw.renews_at), endsAt: date(raw.ends_at),
    manageUrl: url(raw.manage_url) || url(raw.dashboard) || defaults?.[1] || null, loginUrl: url(raw.login_url) || defaults?.[0] || null,
    accountKeys: Array.isArray(raw.account_keys) ? raw.account_keys.filter((value): value is string => typeof value === 'string') : [],
    sourceNote: text(raw.source_note) || 'Provider inventory; renewal date and charged amount have not been reconciled.', observedAt: date(raw.observed_at) || date(raw.verified), costEvidence: evidence,
    category: SUBSCRIPTION_CATEGORIES.includes(raw.category as SubscriptionCategory) ? raw.category as SubscriptionCategory : 'ai',
    kind: SUBSCRIPTION_KINDS.includes(raw.kind as SubscriptionKind) ? raw.kind as SubscriptionKind : 'subscription',
    paymentMethod: safePaymentMethod(raw.payment_method), billingAccount: text(raw.billing_account).trim().slice(0, 200) || null,
    lastChargeAt: date(raw.last_charge_at), lastChargeAmount: number(raw.last_charge_amount),
    lastChargeCurrency: /^[A-Z]{3}$/.test(text(raw.last_charge_currency)) ? text(raw.last_charge_currency) : null, cancelUrl: httpsUrl(raw.cancel_url), stableId: Boolean(text(raw.id)),
    scheduleVersion: date(raw.observed_at) || date(raw.verified) };
  return result;
}
const httpsUrl = (value: unknown): string | null => { const href = url(value); return href?.startsWith('https:') ? href : null; };
function legacyProvider(raw: Row, index: number): ProductSubscription {
  const original = text(raw.cost_usd_month); const parsed = typeof raw.cost_usd_month === 'number' ? number(raw.cost_usd_month) : /^~?\d+(?:\.\d+)?$/.test(original) ? Number(original.replace('~', '')) : null;
  const quantity = text(raw.plan).match(/×\s*(\d+)/)?.[1];
  return subscription({ ...raw, amount: raw.amount ?? parsed, currency: raw.currency ?? 'USD', period: raw.period ?? 'month',
    quantity: raw.quantity ?? (quantity ? Number(quantity) : text(raw.provider).includes('+') ? null : 1),
    cost_evidence: raw.cost_evidence ?? (original.startsWith('~') ? 'estimated' : parsed === null ? 'unknown' : 'declared'),
    source_note: raw.source_note ?? (text(raw.provider).includes('+') ? 'Grouped provider inventory: separate subscriptions and renewal dates still need to be recorded.' : 'Provider subscription inventory. Amount is declared, not a verified charge; record renewal date from billing settings.') }, `provider-${index}`);
}
/** Upstream-key providers and keyless proxy requests are logged under a raw key; show a sha256 fingerprint
 * with no key characters (`key:sha256:<10 hex>`), never any part of the credential. */
export function maskAccountName(name: string): string {
  return credentialSafeName(name);
}
/** Model → source model pairs; anything that is not a pair of non-empty strings is dropped. */
const sources = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries(row(value)).filter((entry): entry is [string, string] => Boolean(entry[0]) && typeof entry[1] === 'string' && entry[1].length > 0));
/** `mask` only for account-shaped names: model and client ids are never credentials and must stay intact. */
function group(value: Row, mask = false): OverviewUsageGroup {
  const lastRequestAt = date(value.last_request_at);
  const estimatedFrom = sources(value.estimated_from);
  return { name: mask ? maskAccountName(text(value.name)) : text(value.name), tokens: number(value.tokens) ?? 0, ...(number(value.token_usage_unknown) ? { tokenUsageUnknown: number(value.token_usage_unknown)! } : {}), requests: number(value.requests) ?? 0,
    apiEquivalentUsd: number(value.api_equivalent_usd), pricedApiEquivalentUsd: number(value.priced_api_equivalent_usd) ?? number(value.api_equivalent_usd),
    ...(number(value.estimated_api_equivalent_usd) !== null ? { estimatedApiEquivalentUsd: number(value.estimated_api_equivalent_usd) } : {}),
    ...(number(value.unpriced_requests) !== null ? { unpricedRequests: number(value.unpriced_requests)! } : {}),
    ...(Object.keys(estimatedFrom).length ? { estimatedFrom } : {}),
    ...(number(value.failed) !== null ? { failed: number(value.failed)! } : {}), ...(number(value.rate_limited) !== null ? { rateLimited: number(value.rate_limited)! } : {}),
    ...(lastRequestAt ? { lastRequestAt } : {}) };
}
/** Ledger group rows (`by_client`, `by_model`, …) as the product shows them; the widget reads today's `by_client` through this too. */
export function groups(value: unknown, mask = false): OverviewUsageGroup[] {
  return rows(value).map(value => group(value, mask)).filter(value => value.name).sort((a, b) => b.tokens - a.tokens);
}
/** The collector's rolling window is the only recency evidence; a calendar day or month is never relabelled as it. */
function recentUsage(ledger: Row, snapshot: Row): OverviewRecentUsage | undefined {
  const candidate = row(ledger.last_24h);
  if (text(candidate.period) !== 'rolling_24h') return undefined;
  const windowHours = number(candidate.window_hours) ?? 24;
  return { windowHours, observedAt: date(ledger.generated) || date(snapshot.generated), periodStart: date(candidate.period_start), periodEnd: date(candidate.period_end),
    requests: number(candidate.requests), failed: number(candidate.failed) ?? 0, rateLimited: number(candidate.rate_limited) ?? 0,
    byUpstream: rows(candidate.by_upstream).map(value => ({ ...group(value, true), provider: text(value.provider) })).filter(value => value.name && value.provider).sort((a, b) => b.requests - a.requests),
    byAccount: groups(candidate.by_account, true) };
}

/**
 * Billing edits and `past_due` saved under a position-derived id could belong to a row since removed; they are not
 * applied. Older edits (price, dates, other statuses) keep their previous behaviour.
 */
const withoutRenewalFields = (override: SubscriptionOverride): SubscriptionOverride => Object.fromEntries(Object.entries(override).filter(([field, value]) => !(SUBSCRIPTION_BILLING_FIELDS as readonly string[]).includes(field) && !(field === 'status' && value === 'past_due'))) as SubscriptionOverride;
/** Paid evidence whose rule names a subscription that no longer exists (or has no stable id): listed, not dropped. */
function orphanEvidence(evidence: ReturnType<typeof parseEvidence>['evidence'], subscriptions: ProductSubscription[], today: string): UnknownCharge[] {
  const known = new Set(subscriptions.filter(value => value.stableId).map(value => value.id));
  return evidence.filter(row => row.status === 'paid' && row.date <= today && !known.has(row.subscriptionId))
    .map(row => ({ date: row.date, amount: row.amount!, currency: row.currency!, merchant: row.merchant, evidence: row.evidence }));
}
/** Saved edits are read with today's rules: a payment method or cancel page an earlier version accepted is dropped. */
const safeOverride = (override: SubscriptionOverride): SubscriptionOverride => {
  const result = { ...override };
  if (result.paymentMethod !== undefined && result.paymentMethod !== null && safePaymentMethod(result.paymentMethod) === null) delete result.paymentMethod;
  if (result.cancelUrl !== undefined && result.cancelUrl !== null && httpsUrl(result.cancelUrl) === null) delete result.cancelUrl;
  return result;
};
/** Product projection: subscriptions are commercial plans, never credential rows. */
/** `charges` are the tenant's journal records (other kinds are ignored); `today` is the tenant-local date the renewals are judged against. */
export type RenewalInput = { charges?: FinancialRecord[]; today?: string };
/** `configAccounts`: resolve account keys through the instance configuration's accounts (its emails). Only the tenant
 * that owns the configuration (the default tenant) may: another tenant's snapshot can name a colliding key.
 * `configSubscriptions`: include the instance configuration's subscriptions (their billing accounts, prices, cards). The
 * same rule: they are the default tenant's rows, never shown to another tenant nor displacing its own rows. */
export type OverviewOptions = { configAccounts?: boolean; configSubscriptions?: boolean };
function savedScheduleVersion(override: SubscriptionOverride, inventoryVersion: string | null | undefined) {
  const version = overrideScheduleVersion(override);
  return version === null ? inventoryVersion : `${version}|${inventoryVersion ?? ''}`;
}
export function buildProductOverview(config: AppConfig, input: unknown, month = currentMonth(config.server.timezone), overrides: Record<string, SubscriptionOverride> = {}, features: ProductOverview['features'] = { routing: routingConfigured() }, renewals: RenewalInput = {}, options: OverviewOptions = {}): ProductOverview {
  const snapshot = row(input);
  const configured = options.configSubscriptions === false ? [] : config.subscriptions ?? [];
  const explicit = configured.map(value => ({ ...subscription(value as unknown as Row, value.id), origin: 'config' as const }));
  const sourceExplicit = rows(snapshot.subscriptions).map((value, index) => subscription(value, `subscription-${index}`));
  const nested = rows(snapshot.providers).flatMap(provider => rows(provider.subscriptions).map((value, index) => subscription({ ...value, provider: value.provider ?? provider.provider }, `provider-${key(text(provider.provider))}-${index}`)));
  const configuredProviders = new Set(explicit.map(value => key(value.provider)));
  const authoritative = [...explicit, ...[...sourceExplicit, ...nested].filter(value => !configuredProviders.has(key(value.provider)))];
  const coveredProviders = new Set([...authoritative.map(value => key(value.provider)), ...configured.map(value => key(value.replaces_provider || '')), ...rows(snapshot.subscriptions).map(value => key(text(value.replaces_provider)))]);
  // Legacy provider notes become rows only as subscriptions (ids by position, unchanged from before Renewals).
  // Metered (payg/prepaid) accounts are declared as explicit inventory rows with an id, never derived from a note.
  const subscriptions = [...authoritative, ...rows(snapshot.providers).filter(value => !coveredProviders.has(key(text(value.provider))) && (text(value.billing).toLowerCase().includes('subscription') || text(value.status) === 'cancelled')).map(legacyProvider)];
  const unique = [...new Map(subscriptions.map(value => [value.id, value])).values()].map(value => overrides[value.id] ? { ...value, ...safeOverride(value.stableId ? overrides[value.id] : withoutRenewalFields(overrides[value.id])), stableId: value.stableId,
    // Both versions count: an edit of the date and a later inventory change of the period are each a new schedule.
    scheduleVersion: savedScheduleVersion(overrides[value.id], value.scheduleVersion),
    costEvidence: overrides[value.id].costEvidence ?? value.costEvidence, sourceNote: `${value.sourceNote} Manual update saved ${overrides[value.id].updatedAt}.`, observedAt: overrides[value.id].updatedAt } : value);
  const accountEmails = new Map(options.configAccounts === false ? [] : (config.accounts ?? []).map(account => [account.key, account.email?.trim()]));
  for (const value of unique) {
    const emails = [...new Set(value.accountKeys.map(accountKey => accountEmails.get(accountKey)).filter((email): email is string => Boolean(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))))];
    if (emails.length) value.label = emails.join(', ');
    else if (value.accountKeys.length) value.label = `${value.provider} · email not recorded`;
  }
  for (const value of unique) value.anchor = scheduleAnchor(value);
  const today = renewals.today ?? localDate(config.server.timezone);
  const charges = chargesBySubscription(renewals.charges ?? [], today);
  // Collector evidence (receipts, statements) adds charges and dunning events; it is derived on read, never stored.
  const billing = parseEvidence(snapshot.billing_evidence, safePaymentMethod);
  const fromEvidence = chargesBySubscription(evidenceCharges(billing.evidence, today), today);
  for (const value of unique) {
    // Charges link by id; a position-derived id is not stable enough to carry them.
    const own = value.stableId ? chargesFromOneSource([...charges.get(value.id) ?? [], ...fromEvidence.get(value.id) ?? []], billing.covered.has(value.id)) : [];
    const failures = value.stableId ? billing.evidence.filter(row => row.subscriptionId === value.id && row.status === 'failed') : [];
    const dunning = paymentFailure(failures, own, today);
    // A failed payment with no later success makes an active plan past due (the provider is retrying).
    if (dunning && value.status === 'active') { value.status = 'past_due'; value.statusDerived = true; }
    value.renewal = deriveRenewal(value, own, today);
    // A subscription read from a statement shows only the statement's lines: an operator's last charge saved before a void
    // or a correction is never shown as a payment.
    const declared = billing.covered.has(value.id) ? { at: null, amount: null, currency: null } : { at: value.lastChargeAt, amount: value.lastChargeAmount, currency: value.lastChargeCurrency };
    value.lastCharge = lastCharge(declared, own);
    const cancelledCharge = chargedWhileCancelled(value, own, today);
    value.conditions = [...priceConditions(value, own), ...(dunning ? [dunning] : []), ...(cancelledCharge ? [cancelledCharge] : [])];
    if (value.kind !== 'subscription') value.monthToDate = monthToDate(own, month);
  }
  // A `past_due` plan still bills (the provider retries); metered and prepaid rows have no fixed price to total.
  const active = unique.filter(value => BILLABLE_STATUSES.has(value.status) && value.kind === 'subscription');
  const metered = unique.filter(value => value.kind !== 'subscription' && !['cancelled', 'expired'].includes(value.status));
  const costs = new Map<string, number>();
  for (const value of active) if (value.amount !== null && value.period !== 'unknown') costs.set(value.currency, (costs.get(value.currency) ?? 0) + value.amount / (value.period === 'year' ? 12 : 1));
  const ledger = row(snapshot.usage_ledger); const candidate = row(ledger.month);
  // Today's totals/trend cannot supply month rankings; never relabel them.
  const current = text(candidate.date) === month && text(candidate.period_start || `${month}-01`).startsWith(month) ? candidate : {};
  const unpriced = Object.fromEntries(Object.entries(row(current.unpriced)).filter((entry): entry is [string, number] => number(entry[1]) !== null));
  const estimated = Object.fromEntries(Object.entries(row(current.estimated)).flatMap(([model, value]): [string, OverviewEstimate][] => {
    const item = row(value); const from = text(item.from); const tokens = number(item.tokens);
    return model && from && tokens !== null ? [[model, { tokens, usd: number(item.usd), from }]] : [];
  }));
  const reconciliation = row(current.reconciliation);
  return { month, links: { proxyManagementUrl: url(config.server.codex_proxy_management_url) }, subscriptions: unique, summary: { activeSubscriptionCount: active.reduce((count, value) => count + (value.quantity ?? 0), 0),
    subscriptionCountComplete: (rows(snapshot.providers).length > 0 || snapshot.subscription_inventory_complete === true) && unique.filter(value => value.kind === 'subscription' && !['cancelled', 'expired'].includes(value.status)).every(value => BILLABLE_STATUSES.has(value.status) && value.quantity !== null), knownMonthlyCosts: [...costs].map(([currency, amount]) => ({ currency, amount })),
    unknownPriceCount: active.filter(value => value.amount === null || value.period === 'unknown').length, monthlyCostEvidence: active.some(value => value.costEvidence === 'estimated') ? 'estimated' : active.some(value => value.costEvidence === 'declared') ? 'declared' : active.length > 0 && active.every(value => value.costEvidence === 'verified') ? 'verified' : 'unknown',
    meteredCount: metered.length, renewalsNotConfirmed: active.filter(value => value.renewal?.state === 'not_confirmed').length, priceChanges: active.filter(value => value.conditions?.some(condition => condition.kind === 'price_change')).length, paymentFailures: unique.filter(value => value.conditions?.some(condition => condition.kind === 'payment_failed')).length, chargedWhileCancelled: unique.filter(value => value.conditions?.some(condition => condition.kind === 'charged_while_cancelled')).length },
    usage: { period: 'month', apiEquivalentUsd: number(current.api_equivalent_usd), pricedApiEquivalentUsd: number(current.priced_api_equivalent_usd) ?? number(current.api_equivalent_usd),
      estimatedApiEquivalentUsd: number(current.estimated_api_equivalent_usd), estimated,
      tokens: number(current.tokens_total), requests: number(current.requests), byClient: groups(current.by_client), byProject: groups(current.by_project), byModel: groups(current.by_model), byAccount: groups(current.by_account, true), unpriced,
      reconciliation: { status: text(reconciliation.status) || 'unknown', confirmedTokens: number(reconciliation.confirmed_tokens), confirmedRequests: number(reconciliation.confirmed_requests), nativeObservations: number(reconciliation.unreconciled_native_observations), legacyObservations: number(reconciliation.unreconciled_legacy_observations) ?? 0 },
      observedAt: Object.keys(current).length ? date(ledger.generated) || date(snapshot.generated) : null, last24h: recentUsage(ledger, snapshot) }, features, unknownCharges: [...billing.unknown, ...orphanEvidence(billing.evidence, unique, today)], ...(billing.complete ? {} : { billingEvidenceIncomplete: true }) };
}
export async function productOverview(config: AppConfig = loadConfig(), scope?: Scope): Promise<ProductOverview> {
  // Explicit plans remain useful while usage is unavailable: an unreadable snapshot is an empty one here.
  const snapshot = (await readSnapshot(config, scope)).body;
  const journal = journalStoreFor(scope);
  // The journal only refines renewals; an unreadable one leaves every past date unconfirmed rather than failing the page.
  const charges = journal ? await journal.read().then(read => journalRecordsFromRows(read.rows)).catch(() => []) : [];
  // Without a tenant (file mode) the instance is the owner; a tenant scope without its slug is treated as another tenant.
  const owner = !scope || scope.slug === defaultTenantSlug();
  return buildProductOverview(config, snapshot, currentMonth(config.server.timezone), await readSubscriptionOverrides(config, overridesStoreFor(scope)), undefined, { charges }, { configAccounts: owner, configSubscriptions: owner });
}
