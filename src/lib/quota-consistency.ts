import { claudeWindows, codexWindowDurationLabel, type ClaudeUsagePayload, type CodexUsagePayload, type ProviderUsage } from './usage';

/**
 * Cross-checks two independent quota observations of one account and remembers the verdicts per
 * tenant and account. The framework is provider-agnostic: a provider contributes a `QuotaReading`
 * projection of its payload. Claude (claude.ai) and Codex (chatgpt.com) have a second source.
 *
 * One differing run is not a finding (the two sources are read minutes apart and a session window
 * moves quickly), so an account is flagged only after FLAG_AFTER consecutive mismatching runs.
 */
export const CHECK_INTERVAL_MS = 30 * 60_000;
export const DELTA_LIMIT_PP = 10;
export const FLAG_AFTER = 2;
/** Numbers are compared only when the proxy observation is this close to the website read: a busy session window
 * moves several points in half an hour, which would read as disagreement. The collector runs every 5 minutes. */
const PROXY_MAX_AGE_MS = 10 * 60_000;

export type QuotaState = 'sign_in' | 'available' | 'exhausted' | 'unknown';
/** Used percent per window label, plus the account state the windows imply. */
/** `labels`: a display label per `used` key, for providers (Codex) whose key is the exact window length in
 * seconds rather than a human string. Absent for providers (Claude) whose key already is the display label. */
/** `accountKeys`: which `used` keys are account-wide (session/weekly), when the reading has any key that is not —
 * a per-model window (Fable). Absent means every key is account-wide (Codex has no model-scoped windows at all). */
export type QuotaReading = { state: QuotaState; used: Record<string, number>; labels?: Record<string, string>; accountKeys?: Set<string> };
export type CheckVerdict = 'consistent' | 'mismatch' | 'insufficient';
export type CheckResult = { verdict: CheckVerdict; reason: string; proxy: QuotaReading; second: QuotaReading; maxDeltaPp: number | null };
/** `lastMismatchAt`: the newest run that found a disagreement; a flag nobody re-confirmed for FLAG_EXPIRES_MS lapses. */
export type AccountCheck = CheckResult & { accountKey: string; provider: string; checkedAt: string; streak: number; flagged: boolean; lastMismatchAt: string | null };
/** A flagged disagreement that no run could confirm for this long (only insufficient runs since) is no longer current. */
export const FLAG_EXPIRES_MS = 2 * 3600_000;

/** Session, weekly and every per-model weekly window of a Claude payload. Exhausted means an account-wide window is
 * used up; a used-up per-model allowance (Fable) is normal and compared only by its percentage. With `observedSince`,
 * a window that carries its own observation time (a per-model allowance carried over from an earlier read) is left
 * out when it was seen before then: an old value is no current evidence and must not read as a disagreement. */
export function claudeReading(data: ClaudeUsagePayload | undefined, observedSince?: number): QuotaReading {
  const current = claudeWindows(data).filter((window) => {
    if (observedSince === undefined || !window.observedAt) return true;
    const seen = Date.parse(window.observedAt);
    return !Number.isFinite(seen) || seen >= observedSince;
  });
  const used: Record<string, number> = {};
  for (const window of current) used[window.label] = window.usedPercent;
  if (!Object.keys(used).length) return { state: 'unknown', used };
  const accountWide = current.filter((window) => window.kind !== 'weekly_scoped');
  const hasScoped = accountWide.length !== current.length;
  return { state: accountWide.some((window) => window.usedPercent >= 100) ? 'exhausted' : 'available', used,
    ...(hasScoped ? { accountKeys: new Set(accountWide.map((window) => window.label)) } : {}) };
}

/** Whether a proxy observation is recent enough and the provider's own answer (direct, or quota headers of the
 * account's own traffic) to be compared; a retained number is an older observation, not current evidence. */
function proxyCurrent(proxy: ProviderUsage, now: number): boolean {
  const observed = Date.parse(proxy.fetchedAt);
  const derived = proxy.source === undefined || proxy.source === 'direct' || proxy.source === 'proxy_headers';
  return proxy.ok && derived && Number.isFinite(observed) && now - observed <= PROXY_MAX_AGE_MS;
}

/** What the proxy knows about the account: its credential state first, then a recent direct or header observation.
 * Windows older than PROXY_MAX_AGE_MS (a Fable allowance a header fallback carried from hours ago) are not compared. */
export function proxyClaudeReading(proxy: ProviderUsage, now: number): QuotaReading {
  if (proxy.proxyAuth?.state === 'expired') return { state: 'sign_in', used: {} };
  if (!proxyCurrent(proxy, now)) return { state: 'unknown', used: {} };
  return claudeReading(proxy.data as ClaudeUsagePayload | undefined, now - PROXY_MAX_AGE_MS);
}

/** The website's own answer: signed out (401/403), or its windows. */
export function webClaudeReading(web: ProviderUsage): QuotaReading {
  if (!web.ok) return { state: web.status === 401 || web.status === 403 ? 'sign_in' : 'unknown', used: {} };
  return claudeReading(web.data as ClaudeUsagePayload | undefined);
}

/** The primary and secondary Codex windows, labelled by their length ("5h usage", "Weekly usage"): windows of different
 * lengths are different quotas and never share a label, so they are never compared. Exhausted means a window is used up;
 * `allowed` / `limit_reached` are left out because a used-up account with credits still answers (see codex-credits). */
export function codexReading(data: CodexUsagePayload | undefined): QuotaReading {
  const used: Record<string, number> = {};
  const labels: Record<string, string> = {};
  let exhausted = false;
  for (const window of [data?.rate_limit?.primary_window, data?.rate_limit?.secondary_window]) {
    if (!window || typeof window.used_percent !== 'number' || !Number.isFinite(window.used_percent) || !(window.limit_window_seconds > 0)) continue;
    // Keyed by the exact window length, never the rounded label: an 18 000 s window and a 19 000 s window both
    // read as "5h usage" but are not the same quota and must never be paired for comparison.
    const key = String(window.limit_window_seconds);
    if (key in used) continue;
    used[key] = window.used_percent;
    labels[key] = codexWindowDurationLabel(window);
    exhausted ||= window.used_percent >= 100;
  }
  if (!Object.keys(used).length) return { state: 'unknown', used };
  return { state: exhausted ? 'exhausted' : 'available', used, labels };
}

/** The proxy's recent direct or header observation of a Codex account. */
export function proxyCodexReading(proxy: ProviderUsage, now: number): QuotaReading {
  if (!proxyCurrent(proxy, now)) return { state: 'unknown', used: {} };
  return codexReading(proxy.data as CodexUsagePayload | undefined);
}

/** chatgpt.com's own answer: signed out (401/403), or its windows. A session signed in as another account than the
 * configured one is no evidence about this account. */
export function webCodexReading(web: ProviderUsage): QuotaReading {
  if (!web.ok) return { state: web.status === 401 || web.status === 403 ? 'sign_in' : 'unknown', used: {} };
  const data = web.data as CodexUsagePayload | undefined;
  const seen = typeof data?.email === 'string' ? data.email.trim().toLowerCase() : '';
  const expected = (web.account.email ?? '').trim().toLowerCase();
  if (seen && expected && seen !== expected) return { state: 'unknown', used: {} };
  return codexReading(data);
}

export function compareReadings(proxy: QuotaReading, second: QuotaReading): CheckResult {
  if (proxy.state === 'unknown' || second.state === 'unknown') {
    return { verdict: 'insufficient', reason: `${proxy.state === 'unknown' ? 'proxy' : 'second source'} has no current observation`, proxy, second, maxDeltaPp: null };
  }
  // sign_in carries no windows at all, so it can never be judged by the shared-window check below; a sign_in
  // disagreement is real regardless of what either side's windows say.
  if ((proxy.state === 'sign_in' || second.state === 'sign_in') && proxy.state !== second.state) {
    return { verdict: 'mismatch', reason: `proxy says ${proxy.state}, website says ${second.state}`, proxy, second, maxDeltaPp: null };
  }
  const proxyKeys = Object.keys(proxy.used);
  const secondKeys = Object.keys(second.used);
  const shared = proxyKeys.filter((key) => key in second.used);
  // Both sides have windows, but none match by exact length: there is nothing in common to judge agreement from.
  // This must be decided before comparing state, or a 5 h window at 100% on one side and an unrelated 5 h-ish
  // window at 20% on the other (different exact lengths, never shared) would read as a mismatch instead.
  if (!shared.length && (proxyKeys.length || secondKeys.length)) {
    return { verdict: 'insufficient', reason: 'no shared quota window between proxy and website', proxy, second, maxDeltaPp: null };
  }
  // Exhausted means a *shared* window is used up; a window only one side reports is not evidence either way.
  // A per-model window (Fable) used up is not account exhaustion: only a shared window that both sides regard
  // as account-wide (session/weekly) may drive this. If either side marks a shared key model-scoped, it is
  // compared below purely by value, within tolerance, and never decides exhausted vs. available here.
  const accountWide = (reading: QuotaReading, key: string) => !reading.accountKeys || reading.accountKeys.has(key);
  const accountShared = shared.filter((key) => accountWide(proxy, key) && accountWide(second, key));
  const stateOverShared = (reading: QuotaReading): QuotaState => reading.state === 'sign_in' ? 'sign_in' : accountShared.some((key) => reading.used[key] >= 100) ? 'exhausted' : 'available';
  const proxyState = stateOverShared(proxy);
  const secondState = stateOverShared(second);
  if (proxyState !== secondState) return { verdict: 'mismatch', reason: `proxy says ${proxyState}, website says ${secondState}`, proxy, second, maxDeltaPp: null };
  const label = (key: string) => proxy.labels?.[key] ?? second.labels?.[key] ?? key;
  const deltas = shared.map((key) => ({ label: label(key), delta: Math.abs(proxy.used[key] - second.used[key]) }));
  const worst = deltas.sort((a, b) => b.delta - a.delta)[0];
  const maxDeltaPp = worst ? Math.round(worst.delta * 10) / 10 : null;
  if (worst && worst.delta > DELTA_LIMIT_PP) return { verdict: 'mismatch', reason: `${worst.label} differs by ${maxDeltaPp} pp`, proxy, second, maxDeltaPp };
  return { verdict: 'consistent', reason: worst ? `largest difference ${maxDeltaPp} pp (${worst.label})` : 'states agree', proxy, second, maxDeltaPp };
}

const checks = new Map<string, AccountCheck>();
const slot = (scope: string | null, accountKey: string) => `${scope ?? ''}\u0000${accountKey}`;

/** Whether the account is due for its next cross-check. */
export function checkDue(scope: string | null, accountKey: string, now = Date.now()): boolean {
  const last = checks.get(slot(scope, accountKey));
  return !last || now - Date.parse(last.checkedAt) >= CHECK_INTERVAL_MS;
}

/** Records one run. A mismatch extends the streak, agreement ends it; an insufficient run is no evidence either way and
 * leaves the streak as it was (a long proxy back-off must not hide a disagreement on either side of it). A flag carried
 * only by insufficient runs lapses FLAG_EXPIRES_MS after the last mismatch, so a stale disagreement does not stay on
 * screen for days; the kept streak still flags again on the very next mismatch. */
export function recordCheck(scope: string | null, accountKey: string, provider: string, result: CheckResult, now = Date.now()): AccountCheck {
  const previous = checks.get(slot(scope, accountKey));
  const streak = result.verdict === 'mismatch' ? (previous?.streak ?? 0) + 1 : result.verdict === 'insufficient' ? previous?.streak ?? 0 : 0;
  const lastMismatchAt = result.verdict === 'mismatch' ? new Date(now).toISOString() : result.verdict === 'insufficient' ? previous?.lastMismatchAt ?? null : null;
  const recent = lastMismatchAt !== null && now - Date.parse(lastMismatchAt) <= FLAG_EXPIRES_MS;
  const check: AccountCheck = { ...result, accountKey, provider, checkedAt: new Date(now).toISOString(), streak, lastMismatchAt,
    flagged: streak >= FLAG_AFTER && recent && (result.verdict === 'mismatch' || previous?.flagged === true) };
  checks.set(slot(scope, accountKey), check);
  return check;
}

export function consistencyChecks(scope: string | null): AccountCheck[] {
  const prefix = `${scope ?? ''}\u0000`;
  return [...checks.entries()].filter(([key]) => key.startsWith(prefix)).map(([, check]) => check).sort((a, b) => a.accountKey.localeCompare(b.accountKey));
}

/** Test hook. */
export function resetConsistencyChecksForTests(): void { checks.clear(); }
