import { computeQuotaPace, type QuotaPace } from './quota-pace';
import { summarizeT3State, type T3Summary } from './t3-state';
import { readWidgetPreferences } from './widget-preferences';
import { loadConfig } from './config';
import { accountWindows, LOW_REMAINING_PERCENT, type HeroWindow } from './limits-hero';
import { antigravityGroupKey, antigravityGroupShortName, antigravityWindows, claudeWindows, cursorOnDemandSummary, xaiOnDemandSummary, type AntigravityUsagePayload, type ClaudeUsagePayload, type CursorUsagePayload, type MetaUsagePayload, type QuotaTone, type XaiUsagePayload } from './usage';
import { groups, type OverviewUsageGroup } from './overview';
import { readSnapshot, type Scope } from './storage';
import { isPendingObservation, type ProviderUsage } from './usage';
import { usageEvidence, type UsageEvidence } from './usage-evidence';
import { getUsageResponse, type UsageResponseBody } from './usage-service';
import { creditDrain, PAYING_FROM_CREDITS, type CreditDrain } from './codex-credits';
import { reportedPlan } from './plans';

/**
 * The compact answer a desktop widget polls: every account of the tenant with its limit windows (the
 * same `accountWindows` the Overview hero draws, so the numbers agree), today's spend by client label
 * from the collector's ledger, and how old the evidence is. Read-only; nothing here refreshes a source
 * on its own beyond what any dashboard reader triggers.
 */
export type WidgetAccountState = UsageEvidence['state'] | 'pending';
/** A hero window plus whether it is scoped to one model (Claude's per-model weekly allowance) rather than the whole account. */
export type WidgetWindow = HeroWindow & { scoped: boolean; pace?: QuotaPace | null };
type WidgetQuotaWindow = { remainingPercent: number | null; resetsAt: string | null; windowSeconds?: number | null; pace?: QuotaPace | null };
type WidgetQuotaFamily = {
  key: string;
  label: string;
  fiveHour: WidgetQuotaWindow | null;
  weekly: WidgetQuotaWindow | null;
  other?: WidgetQuotaWindow;
};
export type WidgetAccount = {
  key: string; provider: string; label: string; email: string;
  /** The plan the provider's usage endpoint reports (Codex `plan_type`, e.g. `plus`); null when it reports none. */
  plan: string | null;
  state: WidgetAccountState; message: string | null; observedAt: string | null;
  /** The window that stops the next request first (as the Overview hero shows it); null while pending or when the source failed without a last answer. */
  limiting: WidgetWindow | null;
  /**
   * The window the bar leads with: the tightest account-wide window. A model-scoped allowance at 0 % reads
   * as "limits gone" in a bar when every other model still answers, so it leads only when nothing else is known. Antigravity uses Gemini for compact and older clients.
   */
  headline: WidgetWindow | null;
  /** Account-wide windows first (tightest first), then the model-scoped ones. */
  windows: WidgetWindow[];
  /** Independent model-family quotas, rendered without an account-wide meter. */
  quotaFamilies?: WidgetQuotaFamily[];
  /**
   * Codex: the window is used up but the account still answers, charging its credits. The used-up window's label
   * also says "(paying from credits)", so a client that predates this field shows it under the meter anyway; the
   * parentheses keep the clients' own "0% left" reading as the window's figure, not the credits'.
   */
  creditDrain: CreditDrain | null;
  /** Healthy non-percentage status when the provider exposes subscription health without percentages (e.g. Meta Muse `Active`). */
  statusLabel?: string;
  /** Compact provider-specific secondary lines (e.g. Antigravity Claude/GPT & Argon sublines, Cursor on-demand spend/cap). */
  sublines?: string[];
};
/**
 * One account's share of a model-scoped allowance. `remainingPercent` is null when the account reports no such
 * window right now (a header fallback that carried nothing, a pending or failed observation): the account is listed
 * as unknown rather than dropped, so the reader sees that half the pool is unaccounted for.
 */
export type WidgetModelAccount = { key: string; label: string; state: WidgetAccountState; remainingPercent: number | null; tone: QuotaTone | null; exhausted: boolean; resetsAt: string | null; observedAt: string | null };
/**
 * A model-scoped allowance across every account of one provider. The pool fails over between the accounts, so the
 * question is "does any account still answer for this model": `best` is the account with the most left and `usable`
 * says whether it has anything at all. Not a sum and not an average.
 */
export type WidgetModel = {
  provider: string;
  /** The window label as it appears in `windows[]` ("Fable weekly"). */
  label: string;
  /** The model's display name ("Fable"). */
  model: string;
  best: WidgetModelAccount | null;
  usable: boolean;
  /** Bad when nothing is usable, warn when the best account is under 25 %, otherwise none. */
  tone: QuotaTone;
  /** The earliest reset among the accounts that report the window: when the pool may answer again once nothing is usable. */
  nextResetAt: string | null;
  /** Every account of the provider, most remaining first, unknown ones last. */
  accounts: WidgetModelAccount[];
};
export type WidgetPayload = {
  t3Summary?: T3Summary;
  now: string;
  snapshot: { generatedAt: string | null; receivedAt: string | null; ageSeconds: number | null; stale: boolean; reason: 'no-snapshot' | 'snapshot-age' | null };
  usage: { refreshedAt: string | null; refreshing: boolean; timezone: string };
  accounts: WidgetAccount[];
  bar?: { providers: string[] };
  /** Model-scoped allowances aggregated across the pool, one per provider and window label; empty when no account reports one. */
  models: WidgetModel[];
  /** Today's ledger by client label, or null when the stored ledger is not for today in the instance's timezone. */
  today: { date: string; byClient: OverviewUsageGroup[] } | null;
};

/** A snapshot older than this is shown as stale: the collector ticks every five minutes, so three missed ticks is a real gap. */
export const WIDGET_STALE_AFTER_SECONDS = 15 * 60;

type Row = Record<string, unknown>;
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const text = (value: unknown): string => typeof value === 'string' ? value : '';

export function localDate(timezone: string, at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const part = (type: string) => parts.find(entry => entry.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

const stateOrder: Record<WidgetAccountState, number> = { fresh: 0, stale: 1, unknown: 2, error: 3, pending: 4 };

const byRemaining = (a: WidgetWindow, b: WidgetWindow) => (a.remainingPercent ?? 101) - (b.remainingPercent ?? 101);

/** Claude reports per-model weekly allowances beside the account-wide ones: their window labels, each with the model it belongs to. */
function scopedModels(result: ProviderUsage): Map<string, string> {
  if (result.account.provider !== 'claude') return new Map();
  return new Map(claudeWindows(result.data as ClaudeUsagePayload | undefined).filter(item => item.kind === 'weekly_scoped').map(item => [item.label, item.model ?? item.label]));
}

/**
 * The tone of a model-scoped allowance in the pool view. The question here is "can this model still be used", so
 * only nothing left is bad and anything under 25 % is a warning; quotaTone's "bad under 10 %" is for the account
 * as a whole, where 5 % left means the next requests are about to fail.
 */
export function modelTone(remainingPercent: number | null, exhausted: boolean): QuotaTone {
  if (exhausted || remainingPercent === 0) return 'bad';
  if (remainingPercent !== null && remainingPercent < LOW_REMAINING_PERCENT) return 'warn';
  return undefined;
}

function widgetModels(results: ProviderUsage[], accounts: WidgetAccount[]): WidgetModel[] {
  // Every model-scoped window label the tenant's accounts report, per provider, with the model behind it.
  const groups = new Map<string, { provider: string; label: string; model: string }>();
  for (const result of results) for (const [label, model] of scopedModels(result)) groups.set(`${result.account.provider}\u0000${label}`, { provider: result.account.provider, label, model });
  const ordered = [...groups.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.label.localeCompare(b.label));
  return ordered.map(group => {
    const rows: WidgetModelAccount[] = accounts.filter(account => account.provider === group.provider).map(account => {
      const window = account.windows.find(entry => entry.scoped && entry.label === group.label) ?? null;
      const remainingPercent = window?.remainingPercent ?? null;
      const exhausted = window?.exhausted === true;
      return { key: account.key, label: account.label, state: account.state, remainingPercent, tone: window ? modelTone(remainingPercent, exhausted) : null, exhausted,
        resetsAt: window?.resetsAt ?? null, observedAt: window?.observedAt ?? null };
    }).sort((a, b) => (b.remainingPercent ?? -1) - (a.remainingPercent ?? -1) || a.label.localeCompare(b.label));
    const best = rows.find(row => row.remainingPercent !== null) ?? null;
    const usable = best !== null && (best.remainingPercent ?? 0) > 0 && !best.exhausted;
    const resets = rows.map(row => row.resetsAt).filter((value): value is string => Boolean(value) && Number.isFinite(Date.parse(value as string)));
    const nextResetAt = resets.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
    return { ...group, best, usable, tone: usable ? modelTone(best!.remainingPercent, false) : 'bad', nextResetAt, accounts: rows };
  });
}

function formatResetCountdown(resetsAt: string | null | undefined, now: number): string {
  if (!resetsAt) return '';
  const ms = Date.parse(resetsAt);
  if (!Number.isFinite(ms)) return '';
  const diff = ms - now;
  if (diff <= 0) return 'reset due';
  const minutes = Math.floor(diff / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `resets in ${days}d ${hours % 24}h`;
  if (hours > 0) return `resets in ${hours}h ${minutes % 60}m`;
  return `resets in ${Math.max(1, minutes)}m`;
}

function antigravityQuotaFamilies(data: AntigravityUsagePayload | undefined, now: number): WidgetQuotaFamily[] {
  const families = new Map<string, WidgetQuotaFamily>();
  for (const window of antigravityWindows(data)) {
    const family = families.get(window.groupKey) ?? {
      key: window.groupKey,
      label: antigravityGroupShortName(window.groupKey, window.groupName),
      fiveHour: null,
      weekly: null,
    };
    const pace = computeQuotaPace({ remainingPercent: window.remainingPercent, resetsAt: window.resetsAt, windowSeconds: window.windowSeconds, now });
    const quota: WidgetQuotaWindow = {
      remainingPercent: window.remainingPercent,
      resetsAt: window.resetsAt,
      ...(window.windowSeconds ? { windowSeconds: window.windowSeconds } : {}),
      ...(pace ? { pace } : {}),
    };
    if (window.window === '5h') family.fiveHour = quota;
    else if (window.window === 'weekly') family.weekly = quota;
    else family.other = quota;
    families.set(window.groupKey, family);
  }
  return [...families.values()];
}

function accountSublines(result: ProviderUsage, evidence: UsageEvidence, now: number, headline: WidgetWindow | null): string[] {
  if (evidence.state !== 'fresh' && !evidence.lastKnown) return [];
  if (result.account.provider === 'antigravity') {
    const data = result.data as AntigravityUsagePayload | undefined;
    const windows = antigravityWindows(data);
    const headlineIndex = windows.findIndex(window => window.label === headline?.label
      && window.usedPercent !== null && 100 - window.usedPercent === headline.remainingPercent);
    const lines = windows
      .filter((_, index) => index !== headlineIndex)
      .map(window => {
        const value = window.remainingPercent === null ? '—' : `${Math.round(window.remainingPercent)}% left`;
        const reset = window.remainingPercent === 100 ? '' : formatResetCountdown(window.resetsAt, now);
        return `${window.label} ${value}${reset ? ` · ${reset}` : ''}`;
      });
    const groups = Array.isArray(data?.groups) ? data.groups : [];
    if (groups.some(group => group && antigravityGroupKey(group) === 'argon')
      && !windows.some(window => window.groupKey === 'argon')) lines.push('Argon ok');
    return lines;
  }
  if (result.account.provider === 'cursor') {
    const summary = cursorOnDemandSummary(result.data as CursorUsagePayload | undefined);
    return summary ? [summary] : [];
  }
  if (result.account.provider === 'xai') {
    const summary = xaiOnDemandSummary(result.data as XaiUsagePayload | undefined);
    return summary ? [summary] : [];
  }
  return [];
}

function accountStatusLabel(result: ProviderUsage, evidence: UsageEvidence, windows: WidgetWindow[]): string | undefined {
  if (result.account.provider !== 'meta' || (evidence.state !== 'fresh' && !evidence.lastKnown) || windows.length > 0) return undefined;
  const data = result.data as MetaUsagePayload | undefined;
  if (data?.is_subs_active === true) return 'Active';
  if (data?.is_subs_active === false) return 'Inactive';
  return undefined;
}

function widgetAccount(result: ProviderUsage, now: number): WidgetAccount {
  const base = { key: result.account.key, provider: result.account.provider, label: result.account.label, email: result.account.email, plan: reportedPlan(result) };
  if (isPendingObservation(result)) return { ...base, state: 'pending', message: 'Waiting for the first quota observation', observedAt: null, limiting: null, headline: null, windows: [], creditDrain: null };
  const evidence = usageEvidence(result, now);
  const { windows: heroWindows, limiting: heroLimiting } = accountWindows(result, now);
  const scoped = scopedModels(result);
  const antigravity = result.account.provider === 'antigravity';
  const drain = result.creditDrain ?? creditDrain(result, []);
  // The spent window carries the note (the limiting one when the provider reports the limit without a 100 % window).
  const spent = drain ? heroWindows.filter(window => window.remainingPercent === 0) : [];
  const marked = new Set(spent.length ? spent : drain && heroLimiting ? [heroLimiting] : []);
  const windows = heroWindows.map(window => {
    const pace = computeQuotaPace({ remainingPercent: window.remainingPercent, resetsAt: window.resetsAt, windowSeconds: window.windowSeconds, now });
    return { ...window, scoped: antigravity || scoped.has(window.label), ...(marked.has(window) ? { label: `${window.label} (${PAYING_FROM_CREDITS})` } : {}), ...(pace ? { pace } : {}) };
  });
  const general = windows.filter(window => !window.scoped).sort(byRemaining);
  const model = windows.filter(window => window.scoped).sort(byRemaining);
  // The hero's limiting entry by position: the copies above keep heroWindows' order, and labels are not unique by contract.
  const limitingIndex = heroLimiting ? heroWindows.indexOf(heroLimiting) : -1;
  const limiting = limitingIndex >= 0 ? windows[limitingIndex] : null;
  const primary = model.find(window => window.label === 'Gemini 5h' || window.label === 'Gemini weekly') ?? null;
  const headline = antigravity ? primary : general[0] ?? model[0] ?? null;
  const quotaFamilies = antigravity && (evidence.state === 'fresh' || evidence.lastKnown)
    ? antigravityQuotaFamilies(result.data as AntigravityUsagePayload | undefined, now) : [];
  const sublines = accountSublines(result, evidence, now, headline);
  const statusLabel = accountStatusLabel(result, evidence, windows);
  return {
    ...base,
    state: evidence.state,
    message: evidence.state === 'fresh' ? null : evidence.message,
    observedAt: result.fetchedAt || null,
    limiting: antigravity ? primary : limiting,
    headline,
    windows: [...general, ...model],
    ...(quotaFamilies.length ? { quotaFamilies } : {}),
    creditDrain: drain,
    ...(statusLabel ? { statusLabel } : {}),
    ...(sublines.length ? { sublines } : {}),
  };
}

export function buildWidgetPayload({ usage, snapshot, now, timezone, staleAfterSeconds = WIDGET_STALE_AFTER_SECONDS }: {
  usage: UsageResponseBody; snapshot: { body: unknown; version: string | null }; now: number; timezone: string; staleAfterSeconds?: number;
}): WidgetPayload {
  const body = row(snapshot.body);
  const receivedMs = snapshot.version ? Date.parse(snapshot.version) : NaN;
  const ageSeconds = Number.isFinite(receivedMs) ? Math.max(0, Math.round((now - receivedMs) / 1000)) : null;
  const reason = ageSeconds === null ? 'no-snapshot' : ageSeconds > staleAfterSeconds ? 'snapshot-age' : null;
  const accounts = usage.accounts.map(result => widgetAccount(result, now)).sort((a, b) => {
    const order = stateOrder[a.state] - stateOrder[b.state];
    if (order !== 0) return order;
    return (a.headline?.remainingPercent ?? 101) - (b.headline?.remainingPercent ?? 101) || a.label.localeCompare(b.label);
  });
  const today = row(row(body.usage_ledger).today);
  const date = text(today.date);
  const t3Summary = summarizeT3State(body.t3_orchestration);
  return {
    now: new Date(now).toISOString(),
    snapshot: { generatedAt: text(body.generated) || null, receivedAt: snapshot.version, ageSeconds, stale: reason !== null, reason },
    usage: { refreshedAt: usage.generatedAt, refreshing: usage.refreshing === true, timezone },
    accounts,
    models: widgetModels(usage.accounts, accounts),
    ...(t3Summary ? { t3Summary } : {}),
    // A snapshot that outlived midnight carries yesterday's "today"; never relabel it as the current day.
    today: date && date === localDate(timezone, new Date(now)) && text(today.period) === 'day' ? { date, byClient: groups(today.by_client) } : null,
  };
}

export async function widgetPayload(scope: Scope, now = Date.now()): Promise<WidgetPayload> {
  const config = loadConfig();
  const [usage, snapshot] = await Promise.all([getUsageResponse(false, scope), readSnapshot(config, scope)]);
  const payload = buildWidgetPayload({ usage, snapshot, now, timezone: config.server.timezone });
  const selected = await readWidgetPreferences(scope);
  payload.bar = { providers: selected ?? [...new Set(payload.accounts.map(a => a.provider))].sort().slice(0, 8) };
  return payload;
}
