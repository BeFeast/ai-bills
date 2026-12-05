import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';

vi.hoisted(() => { process.env.AI_BILLS_CONFIG = `${process.cwd()}/tests/fixtures/accounts.toml`; });
import { codexFetchExpression, codexSessionEmailMatches, codexSessionHasUser, codexSessionStatus, fetchCodex, pickCodexWebQuotaFields, resetClaudeWebReadsForTests } from '../src/lib/cdp';
import { codexReading, compareReadings, consistencyChecks, proxyCodexReading, resetConsistencyChecksForTests, webCodexReading } from '../src/lib/quota-consistency';
import { buildGuardsReport } from '../src/lib/guards';
import type { AccountConfig } from '../src/lib/config';
import type { CodexUsagePayload, ProviderUsage } from '../src/lib/usage';

const now = Date.parse('2026-12-05T09:00:00Z');
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
const account: AccountConfig = { key: 'codex-personal', provider: 'codex', label: 'Codex · personal', email: 'personal@example.test',
  cdp_http: 'http://127.0.0.1:18811', cdp_profile_id: 'ai-bills-codex-personal', codex_web_quota: true };
const payload = (primary: number, secondary?: number, extra: Partial<CodexUsagePayload['rate_limit']> = {}): CodexUsagePayload => ({
  email: 'personal@example.test',
  rate_limit: { allowed: primary < 100, limit_reached: primary >= 100,
    primary_window: { used_percent: primary, limit_window_seconds: 18_000, reset_at: 1_796_000_000, reset_after_seconds: 3600 },
    ...(secondary === undefined ? {} : { secondary_window: { used_percent: secondary, limit_window_seconds: 604_800, reset_at: 1_796_500_000, reset_after_seconds: 86_400 } }),
    ...extra },
} as unknown as CodexUsagePayload);
const web = (data: CodexUsagePayload, minutesAgo = 0): ProviderUsage => ({ account, ok: true, status: 200, data, fetchedAt: at(minutesAgo), sourceUrl: 'chatgpt.com usage (account browser)', source: 'web' });
const signedOut = (): ProviderUsage => ({ account, ok: false, status: 401, error: 'chatgpt.com is signed out in the account browser', fetchedAt: at(0), sourceUrl: 'chatgpt.com', source: 'web' });
const snapshot = (entry: unknown) => ({ codex_usage: { 'personal@example.test': entry } });
const direct = (data: CodexUsagePayload, minutesAgo = 2) => ({ ok: true, status: 200, source: 'direct', fetched_at: at(minutesAgo), data });
const rejected429 = { ok: false, status: 429, error: 'Rate limited by the provider; next attempt after 09:15 UTC', fetched_at: at(1) };

afterEach(() => { resetClaudeWebReadsForTests(); resetConsistencyChecksForTests(); });

describe('Codex readings for the consistency checker', () => {
  it('compares the primary and secondary windows by their length, never across lengths', () => {
    expect(codexReading(payload(20, 40))).toEqual({ state: 'available', used: { '18000': 20, '604800': 40 }, labels: { '18000': '5h usage', '604800': 'Weekly usage' } });
    // A 5 h window and a weekly window are not comparable quotas: no shared window, no delta — and no verdict either.
    const weekOnly = { ...payload(20), rate_limit: { ...payload(20).rate_limit, primary_window: { used_percent: 90, limit_window_seconds: 604_800, reset_at: 1, reset_after_seconds: 1 } } } as CodexUsagePayload;
    expect(compareReadings(codexReading(payload(20)), codexReading(weekOnly))).toMatchObject({ verdict: 'insufficient', maxDeltaPp: null });
  });

  it('never pairs two windows of a different exact length even when they round to the same label', () => {
    const shortFiveHour = { rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: 1, reset_after_seconds: 1 } } } as unknown as CodexUsagePayload;
    const longFiveHour = { rate_limit: { primary_window: { used_percent: 90, limit_window_seconds: 19_000, reset_at: 1, reset_after_seconds: 1 } } } as unknown as CodexUsagePayload;
    expect(compareReadings(codexReading(shortFiveHour), codexReading(longFiveHour))).toMatchObject({ verdict: 'insufficient', maxDeltaPp: null });
  });

  it('checks for a shared window before comparing state, even when the two unshared windows disagree on exhaustion', () => {
    // 18 000 s at 100 % and 19 000 s at 20 % are different exact-length windows (never shared): there is nothing
    // in common to judge, so this must read as insufficient, not as a mismatch from comparing unrelated states.
    const exhaustedShort = { rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: 1, reset_after_seconds: 1 } } } as unknown as CodexUsagePayload;
    const availableLong = { rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 19_000, reset_at: 1, reset_after_seconds: 1 } } } as unknown as CodexUsagePayload;
    const proxy = codexReading(exhaustedShort);
    const second = codexReading(availableLong);
    expect(proxy.state).toBe('exhausted');
    expect(second.state).toBe('available');
    expect(compareReadings(proxy, second)).toMatchObject({ verdict: 'insufficient', maxDeltaPp: null });
  });

  it('calls an account exhausted only when a window is used up, not from the credit-aware allowed flag', () => {
    expect(codexReading(payload(100, 40)).state).toBe('exhausted');
    expect(codexReading(payload(30, 100)).state).toBe('exhausted');
    expect(codexReading(payload(30, 40, { allowed: false, limit_reached: true })).state).toBe('available');
    expect(codexReading(undefined)).toEqual({ state: 'unknown', used: {} });
  });

  it('uses only a recent direct or header observation of the proxy', () => {
    const proxy = (source: string | undefined, minutesAgo: number): ProviderUsage => ({ account, ok: true, status: 200, source: source as ProviderUsage['source'], data: payload(20), fetchedAt: at(minutesAgo), sourceUrl: 'proxy' });
    expect(proxyCodexReading(proxy(undefined, 2), now).state).toBe('available');
    expect(proxyCodexReading(proxy('proxy_headers', 9), now).state).toBe('available');
    expect(proxyCodexReading(proxy('retained', 2), now).state).toBe('unknown');
    expect(proxyCodexReading(proxy(undefined, 11), now).state).toBe('unknown');
  });

  it('reads a signed-out website as sign_in and a website signed in as someone else as unknown', () => {
    expect(webCodexReading(signedOut()).state).toBe('sign_in');
    expect(webCodexReading(web({ ...payload(20), email: 'other@example.test' })).state).toBe('unknown');
    expect(webCodexReading(web({ ...payload(20), email: 'Personal@Example.test' })).state).toBe('available');
  });
});

describe('chatgpt.com as the second Codex quota source', () => {
  it('flags proxy and website more than 10 pp apart only on the second consecutive check', async () => {
    const readWeb = vi.fn(async () => web(payload(45, 40)));
    await fetchCodex(account, { snapshot: snapshot(direct(payload(20, 40))) }, readWeb, now);
    await vi.waitFor(() => expect(consistencyChecks(null)[0]).toMatchObject({ accountKey: 'codex-personal', provider: 'codex', verdict: 'mismatch', streak: 1, flagged: false, reason: '5h usage differs by 25 pp' }));
    await fetchCodex(account, { snapshot: snapshot(direct(payload(20, 40), -29)) }, readWeb, now + 30 * 60_000);
    await vi.waitFor(() => expect(consistencyChecks(null)[0]).toMatchObject({ verdict: 'mismatch', streak: 2, flagged: true }));
  });

  it('returns the current proxy answer at once and reads the website only every 30 minutes for the checker', async () => {
    const readWeb = vi.fn(async () => web(payload(20, 40)));
    const entry = direct(payload(20, 40));
    const first = await fetchCodex(account, { snapshot: snapshot(entry) }, readWeb, now);
    expect(first).toMatchObject({ ok: true, data: payload(20, 40) });
    expect(first.source).toBeUndefined();
    await fetchCodex(account, { snapshot: snapshot(entry) }, readWeb, now + 5 * 60_000);
    expect(readWeb).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(consistencyChecks(null)).toMatchObject([{ accountKey: 'codex-personal', verdict: 'consistent', flagged: false }]));
  });

  it('fills a failed proxy observation from the website and names how the proxy failed', async () => {
    const result = await fetchCodex(account, { snapshot: snapshot(rejected429) }, vi.fn(async () => web(payload(30, 50))), now);
    expect(result).toMatchObject({ ok: true, source: 'web', direct: { status: 429, error: 'Rate limited by the provider; next attempt after 09:15 UTC' } });
    expect((result.data as CodexUsagePayload).rate_limit.primary_window?.used_percent).toBe(30);
  });

  it('returns the proxy failure unchanged when the website is signed out or older than 5 h', async () => {
    expect(await fetchCodex(account, { snapshot: snapshot(rejected429) }, vi.fn(async () => signedOut()), now)).toMatchObject({ ok: false, status: 429 });
    resetClaudeWebReadsForTests(); resetConsistencyChecksForTests();
    expect(await fetchCodex(account, { snapshot: snapshot(rejected429) }, vi.fn(async () => web(payload(30), 5 * 60 + 1)), now)).toMatchObject({ ok: false, status: 429 });
  });

  it('keeps a good cached web quota when the session body fails to parse, instead of reading it as signed out', async () => {
    const goodWeb = vi.fn(async () => web(payload(30, 50)));
    const first = await fetchCodex(account, { snapshot: snapshot(rejected429) }, goodWeb, now);
    expect(first).toMatchObject({ ok: true, source: 'web' });
    // A parse failure (an HTML error page under a 200, for instance) must read like a real 401/403 on this
    // endpoint: transient, status null, not a sign-out that clears the cache.
    const unparsed: ProviderUsage = { account, ok: false, status: undefined, error: 'chatgpt.com usage request failed (HTTP unknown)',
      fetchedAt: at(0), sourceUrl: 'chatgpt.com', source: 'web' };
    const result = await fetchCodex(account, { snapshot: snapshot(rejected429) }, vi.fn(async () => unparsed), now + 10 * 60_000);
    expect(result).toMatchObject({ ok: true, source: 'web' });
    expect((result.data as CodexUsagePayload).rate_limit.primary_window?.used_percent).toBe(30);
  });

  it('drops a cached web quota once nobody is signed in any more, instead of showing it stale for up to 5 h', async () => {
    const goodWeb = vi.fn(async () => web(payload(30, 50)));
    const first = await fetchCodex(account, { snapshot: snapshot(rejected429) }, goodWeb, now);
    expect(first).toMatchObject({ ok: true, source: 'web' });
    // `/api/auth/session` answering 200 {} (nobody signed in) must read exactly like the old 401 path, not linger.
    const notSignedIn = await fetchCodex(account, { snapshot: snapshot(rejected429) }, vi.fn(async () => signedOut()), now + 10 * 60_000);
    expect(notSignedIn).toMatchObject({ ok: false, status: 429 });
  });

  it('drops a cached web quota once a different account is signed in, instead of showing it stale for up to 5 h', async () => {
    const goodWeb = vi.fn(async () => web(payload(30, 50)));
    const first = await fetchCodex(account, { snapshot: snapshot(rejected429) }, goodWeb, now);
    expect(first).toMatchObject({ ok: true, source: 'web' });
    const mismatch: ProviderUsage = { account, ok: false, error: 'chatgpt.com session does not match the configured account e-mail in the account browser',
      fetchedAt: at(0), sourceUrl: 'chatgpt.com', source: 'web', identityMismatch: true };
    const result = await fetchCodex(account, { snapshot: snapshot(rejected429) }, vi.fn(async () => mismatch), now + 10 * 60_000);
    expect(result).toMatchObject({ ok: false, status: 429 });
  });

  it('leaves accounts without codex_web_quota exactly as before', async () => {
    const readWeb = vi.fn(async () => web(payload(30)));
    const result = await fetchCodex({ ...account, codex_web_quota: undefined }, { snapshot: snapshot(rejected429) }, readWeb, now);
    expect(readWeb).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, status: 429, error: rejected429.error });
    expect(consistencyChecks(null)).toEqual([]);
  });
});

describe('chatgpt.com identity and field allow-list at the page-script boundary', () => {
  it('requires the signed-in session e-mail to match the configured account, case-insensitively', () => {
    expect(codexSessionEmailMatches({ user: { email: 'Personal@Example.test' } }, 'personal@example.test')).toBe(true);
    expect(codexSessionEmailMatches({ user: { email: 'other@example.test' } }, 'personal@example.test')).toBe(false);
    expect(codexSessionEmailMatches({}, 'personal@example.test')).toBe(false);
    expect(codexSessionEmailMatches(null, 'personal@example.test')).toBe(false);
    expect(codexSessionEmailMatches({ user: { email: 'personal@example.test' } }, undefined)).toBe(false);
    // The old bug: a wham/usage answer with rate_limit but no email field must never be read as a silent match —
    // this function never looks at wham/usage at all, only at the session's own identity.
    expect(codexSessionEmailMatches({ user: {} }, 'personal@example.test')).toBe(false);
  });

  it('treats a session body that failed to parse as transient, unlike a parsed session with no user', () => {
    // An HTML error page under a 200 status fails `.json()`; that must read exactly like a real 401/403 on
    // this endpoint (transient, status null), never as a genuine sign-out.
    expect(codexSessionStatus(null, false)).toBeNull();
    expect(codexSessionStatus({}, true)).toBe(401);
    expect(codexSessionStatus({ user: {} }, true)).toBe(401);
    expect(codexSessionStatus({ user: { email: 'personal@example.test' } }, true)).toBeNull();
  });

  it('tells "nobody is signed in" apart from "a different account is signed in"', () => {
    // `/api/auth/session` answers 200 {} when signed out: no `user` at all, not merely a mismatching one.
    expect(codexSessionHasUser({})).toBe(false);
    expect(codexSessionHasUser(null)).toBe(false);
    expect(codexSessionHasUser({ user: {} })).toBe(false);
    expect(codexSessionHasUser({ user: { email: 'other@example.test' } })).toBe(true);
    expect(codexSessionHasUser({ user: { email: 'personal@example.test' } })).toBe(true);
  });

  it('drops everything from wham/usage except the rate-limit windows and the plan name', () => {
    const raw = { email: 'leak@example.test', account_id: 'acct-secret', user_id: 'user-secret', access_token: 'should-not-leak',
      credits: { balance: '42.00' }, plan_type: 'plus',
      rate_limit: { allowed: true, limit_reached: false,
        primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: 1, reset_after_seconds: 2 }, secondary_window: null } };
    const picked = pickCodexWebQuotaFields(raw);
    expect(picked).toEqual({ plan_type: 'plus', rate_limit: { allowed: true, limit_reached: false,
      primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: 1, reset_after_seconds: 2 }, secondary_window: null } });
    const serialized = JSON.stringify(picked);
    expect(serialized).not.toContain('access_token');
    expect(serialized).not.toContain('leak@example.test');
    expect(serialized).not.toContain('acct-secret');
    expect(serialized).not.toContain('user-secret');
    expect(serialized).not.toContain('42.00');
  });

  it('returns null when there is no usable rate_limit window to read', () => {
    expect(pickCodexWebQuotaFields({ access_token: 'x', rate_limit: {} })).toBeNull();
    expect(pickCodexWebQuotaFields({ access_token: 'x' })).toBeNull();
    expect(pickCodexWebQuotaFields(null)).toBeNull();
  });
});

describe('stale guard covers Codex', () => {
  const codex = (key: string, overrides: Partial<ProviderUsage> = {}): ProviderUsage => ({ account: { key, provider: 'codex', label: key, email: `${key}@example.test` }, ok: true, status: 200,
    data: payload(10), fetchedAt: at(1), sourceUrl: 'fixture', ...overrides });

  it('is up for Codex accounts observed within 5 h from any source and down after that', () => {
    const up = buildGuardsReport({ accounts: [codex('codex-a'), codex('codex-b', { source: 'retained', fetchedAt: at(4 * 60) })], checks: [], snapshot: {}, now });
    expect(up.guards.stale).toMatchObject({ status: 'up' });
    const down = buildGuardsReport({ accounts: [codex('codex-a', { fetchedAt: at(5 * 60 + 1) }), codex('codex-b', { ok: false, status: 429, data: undefined })], checks: [], snapshot: {}, now });
    expect(down.guards.stale.status).toBe('down');
    expect(down.stale.map((entry) => entry.accountKey)).toEqual(['codex-a', 'codex-b']);
  });

  it('excludes an account the operator disabled at the proxy from the stale guard', () => {
    const disabled = codex('codex-disabled', { ok: false, status: undefined, data: undefined,
      error: 'Proxy account is disabled; quota was not queried', fetchedAt: at(999 * 60) });
    const report = buildGuardsReport({ accounts: [disabled], checks: [], snapshot: {}, now });
    expect(report.guards.stale).toMatchObject({ status: 'up' });
    expect(report.stale).toEqual([]);
  });

  it('excludes a disabled account even when its retained reading carries the marker under direct, not at the top level', () => {
    // A kept `retained` reading clears the top-level `error` (fallback() pops it) but keeps it under `direct.error`.
    const disabledRetained = codex('codex-disabled-retained', { source: 'retained', fetchedAt: at(999 * 60),
      direct: { status: null, error: 'Proxy account is disabled; quota was not queried', attemptedAt: at(999 * 60) } });
    const report = buildGuardsReport({ accounts: [disabledRetained], checks: [], snapshot: {}, now });
    expect(report.guards.stale).toMatchObject({ status: 'up' });
    expect(report.stale).toEqual([]);
  });

  it('treats an empty rate_limit as no usable data even when ok and fresh', () => {
    const emptyWindow = codex('codex-empty', { data: { rate_limit: {} } as unknown as CodexUsagePayload, fetchedAt: at(1) });
    const report = buildGuardsReport({ accounts: [emptyWindow], checks: [], snapshot: {}, now });
    expect(report.guards.stale.status).toBe('down');
    expect(report.stale.map((entry) => entry.accountKey)).toEqual(['codex-empty']);
  });

  it('treats a rate_limit window with no usable numbers as no usable data', () => {
    const emptyPrimary = codex('codex-empty-primary', { data: { rate_limit: { primary_window: {} } } as unknown as CodexUsagePayload, fetchedAt: at(1) });
    const report = buildGuardsReport({ accounts: [emptyPrimary], checks: [], snapshot: {}, now });
    expect(report.guards.stale.status).toBe('down');
    expect(report.stale.map((entry) => entry.accountKey)).toEqual(['codex-empty-primary']);
  });

  it('is up for a single failed read shortly after a successful one, judged by the age of the last usable quota', () => {
    // A 401 one minute after a good reading carries no data of its own (ok: false) but the collector still
    // records when the credential last had usable quota; that age, not the attempt time, decides staleness.
    const transient401 = codex('codex-blip', { ok: false, status: 401, data: undefined, error: 'Proxy quota request rejected (HTTP 401)',
      fetchedAt: at(1), lastUsableAt: at(2) });
    const report = buildGuardsReport({ accounts: [transient401], checks: [], snapshot: {}, now });
    expect(report.guards.stale).toMatchObject({ status: 'up' });
    expect(report.stale).toEqual([]);
    // Still down when the last usable quota really was more than 5 h ago, even if lastUsableAt is present.
    const longDown = codex('codex-long-down', { ok: false, status: 401, data: undefined, error: 'Proxy quota request rejected (HTTP 401)',
      fetchedAt: at(1), lastUsableAt: at(5 * 60 + 1) });
    const downReport = buildGuardsReport({ accounts: [longDown], checks: [], snapshot: {}, now });
    expect(downReport.guards.stale.status).toBe('down');
    expect(downReport.stale.map((entry) => entry.accountKey)).toEqual(['codex-long-down']);
  });
});

describe('codex page script (executed as shipped)', () => {
  const run = (sessionResponse: { ok: boolean; json: () => Promise<unknown> }) => {
    const calls: string[] = [];
    const fetch = async (url: string) => {
      calls.push(url);
      if (url === '/api/auth/session') return sessionResponse;
      return { ok: true, status: 200, json: async () => ({ rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } } }) };
    };
    return { result: runInNewContext(codexFetchExpression('owner@example.test'), { location: { origin: 'https://chatgpt.com' }, fetch }) as Promise<Record<string, unknown>>, calls };
  };

  it('treats an unparsable session body (HTML under 200) as transient, not as an identity mismatch or a sign-out', async () => {
    const { result, calls } = run({ ok: true, json: async () => { throw new SyntaxError('Unexpected token <'); } });
    const value = await result;
    expect(value).toEqual({ ok: false, status: null, data: null });
    expect(value).not.toHaveProperty('identity');
    expect(calls).toEqual(['/api/auth/session']);
  });

  it('still reads a parsed session without a user as signed out', async () => {
    const { result, calls } = run({ ok: true, json: async () => ({}) });
    expect(await result).toEqual({ ok: false, status: 401, data: null });
    expect(calls).toEqual(['/api/auth/session']);
  });
});
