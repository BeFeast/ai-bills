import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.AI_BILLS_CONFIG = `${process.cwd()}/tests/fixtures/accounts.toml`; });
import { fetchCodex, resetClaudeWebReadsForTests } from '../src/lib/cdp';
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
    expect(codexReading(payload(20, 40))).toEqual({ state: 'available', used: { '5h usage': 20, 'Weekly usage': 40 } });
    // A 5 h window and a weekly window are not comparable quotas: no shared label, no delta.
    const weekOnly = { ...payload(20), rate_limit: { ...payload(20).rate_limit, primary_window: { used_percent: 90, limit_window_seconds: 604_800, reset_at: 1, reset_after_seconds: 1 } } } as CodexUsagePayload;
    expect(compareReadings(codexReading(payload(20)), codexReading(weekOnly))).toMatchObject({ verdict: 'consistent', maxDeltaPp: null });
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

  it('leaves accounts without codex_web_quota exactly as before', async () => {
    const readWeb = vi.fn(async () => web(payload(30)));
    const result = await fetchCodex({ ...account, codex_web_quota: undefined }, { snapshot: snapshot(rejected429) }, readWeb, now);
    expect(readWeb).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, status: 429, error: rejected429.error });
    expect(consistencyChecks(null)).toEqual([]);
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
});
