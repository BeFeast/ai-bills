import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.AI_BILLS_CONFIG = `${process.cwd()}/tests/fixtures/accounts.toml`; });
import { buildGuardsReport } from '../src/lib/guards';
import { accountGuardNotes, pageGuardsDown } from '../src/lib/guard-notes';
import { claudeReading, compareReadings, consistencyChecks, proxyClaudeReading, recordCheck, resetConsistencyChecksForTests, webClaudeReading, type QuotaReading } from '../src/lib/quota-consistency';
import type { ProviderUsage } from '../src/lib/usage';

const now = Date.parse('2026-10-01T09:00:00Z');
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
const reading = (week: number, fable = 50, state: QuotaReading['state'] = 'available'): QuotaReading => ({ state, used: { Session: 10, 'Weekly all models': week, 'Fable weekly': fable } });
const claude = (key: string, overrides: Partial<ProviderUsage> = {}): ProviderUsage => ({ account: { key, provider: 'claude', label: key, email: `${key}@example.test` }, ok: true, status: 200,
  data: { five_hour: { utilization: 10 }, seven_day: { utilization: 40 } }, fetchedAt: at(1), sourceUrl: 'fixture', ...overrides });

afterEach(() => resetConsistencyChecksForTests());

describe('consistency checker', () => {
  it('treats a used-up per-model week as normal and an account-wide one as exhausted', () => {
    expect(claudeReading({ seven_day: { utilization: 74 }, limits: [{ kind: 'weekly_scoped', percent: 100, scope: { model: { display_name: 'Fable' } } }] }).state).toBe('available');
    expect(claudeReading({ seven_day: { utilization: 100 } }).state).toBe('exhausted');
    expect(claudeReading({}).state).toBe('unknown');
  });

  it('never reads a model-scoped window at 100% as account exhaustion (Claude #95 regression)', () => {
    // Fable at 100% on one side and 96% on the other, with session and weekly agreeing on both sides: this is a
    // 4 pp difference well within tolerance, not account-wide exhaustion, so it must stay consistent even after
    // a second consecutive check.
    const fable = (percent: number) => ({ kind: 'weekly_scoped' as const, percent, scope: { model: { display_name: 'Fable' } } });
    const payload = (percent: number) => ({ five_hour: { utilization: 10 }, seven_day: { utilization: 40 }, limits: [fable(percent)] });
    const result = compareReadings(claudeReading(payload(100)), claudeReading(payload(96)));
    expect(result).toMatchObject({ verdict: 'consistent' });
    recordCheck(null, 'claude-work', 'claude', result, now);
    expect(recordCheck(null, 'claude-work', 'claude', result, now + 30 * 60_000)).toMatchObject({ verdict: 'consistent', streak: 0, flagged: false });
  });

  it('flags more than 10 pp only on the second consecutive run', () => {
    const first = recordCheck(null, 'claude-work', 'claude', compareReadings(reading(40), reading(55)), now);
    expect(first).toMatchObject({ verdict: 'mismatch', streak: 1, flagged: false, maxDeltaPp: 15, reason: 'Weekly all models differs by 15 pp' });
    const second = recordCheck(null, 'claude-work', 'claude', compareReadings(reading(42), reading(56)), now + 30 * 60_000);
    expect(second).toMatchObject({ streak: 2, flagged: true });
  });

  it('does not flag 10 pp or a single mismatch followed by agreement', () => {
    expect(compareReadings(reading(40), reading(50)).verdict).toBe('consistent');
    recordCheck(null, 'claude-work', 'claude', compareReadings(reading(40), reading(60)), now);
    expect(recordCheck(null, 'claude-work', 'claude', compareReadings(reading(40), reading(41)), now + 30 * 60_000)).toMatchObject({ streak: 0, flagged: false });
  });

  it('catches a state mismatch and keeps tenants apart', () => {
    const result = compareReadings({ state: 'sign_in', used: {} }, reading(74, 100));
    expect(result).toMatchObject({ verdict: 'mismatch', reason: 'proxy says sign_in, website says available' });
    recordCheck('tenant-a', 'claude-work', 'claude', result, now);
    recordCheck('tenant-a', 'claude-work', 'claude', result, now + 30 * 60_000);
    expect(consistencyChecks('tenant-a')[0].flagged).toBe(true);
    expect(consistencyChecks('tenant-b')).toEqual([]);
  });

  it('does not count a run without both observations as evidence either way', () => {
    expect(compareReadings({ state: 'unknown', used: {} }, reading(40))).toMatchObject({ verdict: 'insufficient' });
    // A mismatch, a proxy back-off, then another mismatch: still two in a row.
    recordCheck(null, 'claude-work', 'claude', compareReadings(reading(40), reading(60)), now);
    expect(recordCheck(null, 'claude-work', 'claude', compareReadings({ state: 'unknown', used: {} }, reading(60)), now + 30 * 60_000)).toMatchObject({ streak: 1, flagged: false });
    expect(recordCheck(null, 'claude-work', 'claude', compareReadings(reading(40), reading(60)), now + 60 * 60_000)).toMatchObject({ streak: 2, flagged: true });
  });
});

describe('consistency checker after a manual usage reset (17.11)', () => {
  const fable = (percent: number, observedAt?: string) => ({ kind: 'weekly_scoped' as const, percent, resets_at: '2026-10-03T17:00:00Z', scope: { model: { display_name: 'Fable' } }, ...(observedAt ? { observed_at: observedAt } : {}) });

  it('compares only what the proxy observed recently: an old carried Fable value is no disagreement', () => {
    // Header fallback: the account-wide week is current (61 %), the Fable allowance was carried from before the reset.
    const proxy = claude('claude-personal', { source: 'proxy_headers', status: undefined, fetchedAt: at(2), data: { seven_day: { utilization: 61 }, limits: [fable(100, at(26 * 60))] } });
    const web = claude('claude-personal', { fetchedAt: at(0), data: { seven_day: { utilization: 61 }, limits: [fable(0)] } });
    const reading = proxyClaudeReading(proxy, now);
    expect(reading).toEqual({ state: 'available', used: { 'Weekly all models': 61 } });
    expect(compareReadings(reading, webClaudeReading(web))).toMatchObject({ verdict: 'consistent' });
    // A Fable value the proxy saw within the comparison window still counts.
    expect(proxyClaudeReading({ ...proxy, data: { seven_day: { utilization: 61 }, limits: [fable(82, at(3))] } }, now).used).toEqual({ 'Weekly all models': 61, 'Fable weekly': 82 });
    // Nothing recent at all: no evidence either way.
    expect(proxyClaudeReading({ ...proxy, data: { limits: [fable(100, at(26 * 60))] } }, now).state).toBe('unknown');
  });

  it('lets a flag that no run could confirm for two hours lapse, and flags again on the next mismatch', () => {
    const mismatch = compareReadings(reading(100, 82, 'exhausted'), reading(61));
    recordCheck(null, 'claude-personal', 'claude', mismatch, now);
    expect(recordCheck(null, 'claude-personal', 'claude', mismatch, now + 30 * 60_000)).toMatchObject({ flagged: true });
    const unknown = compareReadings({ state: 'unknown', used: {} }, reading(61));
    expect(recordCheck(null, 'claude-personal', 'claude', unknown, now + 90 * 60_000)).toMatchObject({ flagged: true, streak: 2 });
    expect(recordCheck(null, 'claude-personal', 'claude', unknown, now + 151 * 60_000)).toMatchObject({ flagged: false, streak: 2 });
    expect(recordCheck(null, 'claude-personal', 'claude', mismatch, now + 180 * 60_000)).toMatchObject({ flagged: true, streak: 3 });
    expect(recordCheck(null, 'claude-personal', 'claude', compareReadings(reading(61), reading(61)), now + 210 * 60_000)).toMatchObject({ flagged: false, streak: 0, lastMismatchAt: null });
  });
});

describe('quota guards', () => {
  const probe = (minutesAgo: number, status: string, models: unknown[]) => ({ model_probe: { checked_at: at(minutesAgo), status, message: null, models } });

  it('is up when every Claude account was observed within 5 h, from any source', () => {
    const report = buildGuardsReport({ accounts: [claude('claude-work'), claude('claude-personal', { source: 'web', fetchedAt: at(3) }), claude('claude-old', { source: 'retained', fetchedAt: at(4 * 60) })], checks: [], snapshot: probe(10, 'up', []), now });
    expect(report.guards.stale).toMatchObject({ status: 'up' });
  });

  it('goes down after 5 h without a usable observation, and on a failure with nothing to show', () => {
    const report = buildGuardsReport({ accounts: [claude('claude-work', { fetchedAt: at(5 * 60 + 1) }), claude('claude-personal', { ok: false, status: 429, data: undefined })], checks: [], snapshot: {}, now });
    expect(report.guards.stale.status).toBe('down');
    expect(report.stale.map((entry) => entry.accountKey)).toEqual(['claude-work', 'claude-personal']);
    expect(report.guards.stale.message).toContain('claude-work');
  });

  it('relays a flagged cross-check and a checker that stopped running', () => {
    const result = compareReadings({ state: 'sign_in', used: {} }, reading(74));
    recordCheck(null, 'claude-personal', 'claude', result, now - 30 * 60_000);
    recordCheck(null, 'claude-personal', 'claude', result, now);
    const flagged = buildGuardsReport({ accounts: [], checks: consistencyChecks(null), snapshot: {}, now });
    expect(flagged.guards.consistency).toMatchObject({ status: 'down', message: expect.stringContaining('claude-personal: proxy says sign_in') });
    expect(pageGuardsDown(flagged).map(([name]) => name)).toContain('consistency');
    resetConsistencyChecksForTests();
    recordCheck(null, 'claude-work', 'claude', compareReadings(reading(40), reading(41)), now - 2 * 3600_000);
    const quiet = buildGuardsReport({ accounts: [], checks: consistencyChecks(null), snapshot: {}, now });
    expect(quiet.guards.consistency).toMatchObject({ status: 'down', message: expect.stringContaining('stopped') });
    // The push monitor still sees it; the page shows it on the account card instead of the page-wide notice.
    expect(quiet.silentChecks).toEqual([{ accountKey: 'claude-work', checkedAt: new Date(now - 2 * 3600_000).toISOString() }]);
    expect(pageGuardsDown(quiet).map(([name]) => name)).not.toContain('consistency');
    expect(accountGuardNotes(quiet)['claude-work']).toEqual([expect.stringContaining('Cross-check stopped running')]);
  });

  it('treats a rate-limited Fable as normal and an unknown model as down, with the last run time', () => {
    const fine = buildGuardsReport({ accounts: [], checks: [], now, snapshot: probe(20, 'up', [{ model: 'claude-opus-5-5', outcome: 'ok', http_status: 200 }, { model: 'claude-fable-5-1', outcome: 'rate_limited', http_status: 429 }]) });
    expect(fine.guards.probe).toMatchObject({ status: 'up', lastRunAt: at(20), message: '2 models callable (1 rate-limited)' });
    const broken = buildGuardsReport({ accounts: [], checks: [], now, snapshot: probe(20, 'down', [{ model: 'claude-fable-5-1', outcome: 'unknown_model', http_status: 400, retried: true }]) });
    expect(broken.guards.probe).toMatchObject({ status: 'down', message: 'Models failing: claude-fable-5-1 unknown_model (HTTP 400)' });
    expect(broken.probe.models[0].retried).toBe(true);
  });

  it('stays up when the probe ran out of time but every checked model passed', () => {
    const report = buildGuardsReport({ accounts: [], checks: [], now, snapshot: { model_probe: { checked_at: at(5), status: 'partial', message: '3 of 5 Claude models checked before the time budget ran out', models: [] } } });
    expect(report.guards.probe).toMatchObject({ status: 'up', message: '3 of 5 Claude models checked before the time budget ran out' });
  });

  it('keeps a model the provider retired visible without paging', () => {
    const report = buildGuardsReport({ accounts: [], checks: [], now, snapshot: probe(10, 'up', [{ model: 'claude-opus-5-5', outcome: 'ok', http_status: 200 }, { model: 'claude-3-5-haiku-20241022', outcome: 'retired', http_status: 404 }]) });
    expect(report.guards.probe).toMatchObject({ status: 'up', message: '1 model callable (0 rate-limited, 1 retired upstream)' });
    // An older collector's retired row becomes a catalogue note, not a model row.
    expect(report.probe.models.map((model) => model.model)).toEqual(['claude-opus-5-5']);
    expect(report.probe.retired).toEqual([{ model: 'claude-3-5-haiku-20241022', since: null }]);
    const current = buildGuardsReport({ accounts: [], checks: [], now, snapshot: { model_probe: { checked_at: at(10), status: 'up', message: null, pool: 'available',
      models: [{ model: 'claude-opus-5-5', outcome: 'ok', http_status: 200 }], retired: [{ model: 'claude-opus-4-20250514', since: at(600), http_status: 404 }] } } });
    expect(current.probe.retired).toEqual([{ model: 'claude-opus-4-20250514', since: at(600) }]);
    expect(current.guards.probe.message).toBe('1 model callable (0 rate-limited, 1 retired upstream)');
  });

  it('reports an exhausted pool as account state, not as failing models', () => {
    const report = buildGuardsReport({ accounts: [], checks: [], now, snapshot: { model_probe: { checked_at: at(3), status: 'up', pool: 'exhausted', exhausted_until: '2026-10-02T17:00:00+00:00',
      message: 'Every Claude account is out of quota', models: [], retired: [{ model: 'claude-3-5-haiku-20241022', since: at(60) }] } } });
    expect(report.guards.probe).toMatchObject({ status: 'up', message: 'Not verified: every Claude account is out of quota until 2026-10-02 17:00 UTC (account state, not a model fault); 1 retired upstream, not probed' });
    expect(report.probe).toMatchObject({ pool: 'exhausted', exhaustedUntil: '2026-10-02T17:00:00+00:00', models: [] });
  });

  it('goes down when the probe stopped reporting', () => {
    expect(buildGuardsReport({ accounts: [], checks: [], now, snapshot: probe(26 * 60 + 1, 'up', []) }).guards.probe).toMatchObject({ status: 'down', message: expect.stringContaining('stopped') });
    // The probe runs once a day: a result from this morning is current.
    expect(buildGuardsReport({ accounts: [], checks: [], now, snapshot: probe(20 * 60, 'up', []) }).guards.probe.status).toBe('up');
    expect(buildGuardsReport({ accounts: [], checks: [], now, snapshot: {} }).guards.probe.status).toBe('down');
  });
});

describe('Vast.ai guards', () => {
  const credits = { ok: true, observedAt: at(2), balanceUsd: 4.5 };
  const instances = { ok: true, observedAt: at(3), running: [
    { id: 321, uptimeSeconds: 4 * 3600 },
    { id: 322, uptimeSeconds: 3 * 3600 },
    { id: 323, uptimeSeconds: 5 * 3600 },
  ] };
  const report = (vast: unknown, config?: Parameters<typeof buildGuardsReport>[0]['config']) =>
    buildGuardsReport({ accounts: [], checks: [], now, snapshot: { vast }, config });

  it('reports low balance separately from overdue instances and recovers on fresh data', () => {
    const down = report({ credits, instances });
    expect(down.guards.vast_balance).toEqual({
      status: 'down', lastRunAt: at(2), message: 'Vast.ai prepaid credit $4.50 (minimum $5.00)',
    });
    expect(down.guards.vast_instances).toEqual({
      status: 'down', lastRunAt: at(3), message: 'Vast.ai: 2 over 3 h: #323 (5.00 h), #321 (4.00 h)',
    });
    expect(pageGuardsDown(down).map(([name]) => name)).toEqual(expect.arrayContaining(['vast_balance', 'vast_instances']));

    const up = report({ credits: { ...credits, balanceUsd: 5 }, instances: { ...instances, running: [] } });
    expect(up.guards.vast_balance?.status).toBe('up');
    expect(up.guards.vast_instances?.status).toBe('up');
  });

  it('uses configured thresholds and permits values exactly at each limit', () => {
    const config = { accounts: [], guards: { vast: { min_balance_usd: 4.5, max_instance_hours: 5 } } };
    const { guards } = report({ credits, instances }, config);
    expect(guards.vast_balance?.status).toBe('up');
    expect(guards.vast_instances).toMatchObject({ status: 'up', message: 'Vast.ai: 3 running, none over 5 h' });
  });

  it('reports missing or stale evidence without treating it as a healthy observation', () => {
    const stale = report({ credits: { ...credits, observedAt: at(21) }, instances: { ok: false, observedAt: at(1) } });
    expect(stale.guards.vast_balance).toMatchObject({ status: 'down', message: expect.stringContaining('stale') });
    expect(stale.guards.vast_instances).toMatchObject({ status: 'down', message: expect.stringContaining('unavailable') });
    const partial = report({ credits: { ...credits, balanceUsd: 10 }, instances: { ...instances, running: [{ id: 321, uptimeSeconds: null }] } });
    expect(partial.guards.vast_balance?.status).toBe('up');
    expect(partial.guards.vast_instances).toMatchObject({ status: 'down', message: 'Vast.ai uptime unavailable for 1 running instance(s)' });

    const legacy = report({ credit: 9 });
    expect(legacy.guards.vast_balance).toBeUndefined();
    expect(legacy.guards.vast_instances).toBeUndefined();
    const expected = report(undefined, { accounts: [], guards: { vast: {} } });
    expect(expected.guards.vast_balance?.status).toBe('down');
    expect(expected.guards.vast_instances?.status).toBe('down');
  });
});
