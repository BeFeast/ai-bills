import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.AI_BILLS_CONFIG = `${process.cwd()}/tests/fixtures/accounts.toml`; });
import { ProviderIcon } from '../src/components/ProviderIcon';
import { UsageCard } from '../src/components/UsageCard';
import { fetchAntigravityFromSnapshot, fetchMetaFromSnapshot, fetchUsageThroughCdp, fetchXaiFromSnapshot } from '../src/lib/cdp';
import type { AccountConfig } from '../src/lib/config';
import { accountWindows } from '../src/lib/limits-hero';
import { reportedPlan } from '../src/lib/plans';
import { quotaObservationsFrom } from '../src/lib/snapshot-store';
import {
  cursorOnDemandSummary,
  deriveAntigravityAvailability,
  deriveMetaAvailability,
  deriveXaiAvailability,
  type AntigravityUsagePayload,
  type CursorUsagePayload,
  type MetaUsagePayload,
  type ProviderUsage,
  type XaiUsagePayload,
} from '../src/lib/usage';
import { usageEvidence } from '../src/lib/usage-evidence';
import type { UsageResponseBody } from '../src/lib/usage-service';
import { buildWidgetPayload } from '../src/lib/widget';

const NOW = Date.parse('2026-11-21T14:00:00Z');
const FETCHED_AT = '2026-11-21T13:58:00Z';

const antigravityPayload = (argonCooldown = true): AntigravityUsagePayload => ({
  groups: [
    {
      key: 'gemini',
      display_name: 'Gemini Models',
      buckets: [
        { bucket_id: 'gemini-weekly', window: 'weekly', remaining_percent: 93.84, used_percent: 6.16, resets_at: '2026-11-28T09:07:24Z', exhausted: false, cooldown_until: null },
        { bucket_id: 'gemini-5h', window: '5h', remaining_percent: 78.44, used_percent: 21.56, resets_at: '2026-11-21T15:33:00Z', exhausted: false, cooldown_until: null },
      ],
      cooldown_until: null,
      cooldown_models: [],
    },
    {
      key: 'claude_gpt',
      display_name: 'Claude & GPT Models',
      buckets: [
        { bucket_id: '3p-weekly', window: 'weekly', remaining_percent: 100, used_percent: 0, resets_at: '2026-11-26T17:02:21Z', exhausted: false, cooldown_until: null },
        { bucket_id: '3p-5h', window: '5h', remaining_percent: 100, used_percent: 0, resets_at: '2026-11-21T19:00:00Z', exhausted: false, cooldown_until: null },
      ],
      cooldown_until: null,
      cooldown_models: [],
    },
    {
      key: 'argon',
      display_name: 'Gemini 4 Argon',
      buckets: argonCooldown
        ? [{ bucket_id: 'argon-weekly', window: 'weekly', remaining_percent: 0, used_percent: 100, resets_at: '2026-11-23T19:00:00Z', exhausted: true, cooldown_until: '2026-11-23T19:00:00Z' }]
        : [{ bucket_id: 'argon-weekly', window: 'weekly', remaining_percent: 60, used_percent: 40, resets_at: '2026-11-26T00:00:00Z', exhausted: false, cooldown_until: null }],
      cooldown_until: argonCooldown ? '2026-11-23T19:00:00Z' : null,
      cooldown_models: argonCooldown ? ['gemini-4-argon-high'] : [],
    },
  ],
  cooldowns: argonCooldown ? [{ scope: 'model', model_key: 'gemini-4-argon-high', retry_at: '2026-11-23T19:00:00Z', reason: 'quota' }] : [],
});

const xaiPayload = (overrides: Partial<XaiUsagePayload> = {}): XaiUsagePayload => ({
  email: 'dev@example.invalid',
  subscription_tier: 'XPremiumPlus',
  has_grok_code_access: true,
  credit_usage_percent: 85,
  current_period: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-11-19T14:10:59Z', end: '2026-11-26T14:10:59Z' },
  product_usage: [{ product: 'GrokBuild', usage_percent: 85 }],
  on_demand_cap: 0,
  on_demand_used: 0,
  prepaid_balance: 0,
  is_unified_billing_user: true,
  cooldowns: [],
  ...overrides,
});

const cursorUsage = (spending: CursorUsagePayload['spending']): ProviderUsage => ({
  account: { key: 'cursor-main', provider: 'cursor', label: 'Cursor · dev@example.invalid', email: 'dev@example.invalid' },
  ok: true,
  status: 200,
  fetchedAt: FETCHED_AT,
  sourceUrl: 'https://cursor.com/api/usage-summary',
  data: {
    stripe: { membershipType: 'pro_plus', subscriptionStatus: 'active' },
    legacyUsage: null,
    currentPeriod: {
      billingCycleEnd: '2026-12-01T00:00:00Z',
      planUsage: { enabled: true, limit: 6000, used: 2400, remaining: 3600, totalPercentUsed: 40 },
    },
    spending,
    billingModel: 'usd_credit',
  },
});

const wrapUsage = (accounts: ProviderUsage[]): UsageResponseBody => ({
  generatedAt: FETCHED_AT,
  timezone: 'UTC',
  accounts,
  combined: {} as never,
  apiShape: {},
  refreshing: false,
});

describe('Antigravity, Meta Muse, xAI and Cursor on-demand domain logic', () => {
  it('formats Cursor on-demand summary only when enabled or spend > $0', () => {
    expect(cursorOnDemandSummary(cursorUsage({ onDemandEnabled: false, onDemandCents: 0, budgetLimitCents: 5000 }).data as CursorUsagePayload)).toBeNull();
    expect(cursorOnDemandSummary(cursorUsage({ onDemandEnabled: true, onDemandCents: 1240, budgetLimitCents: 5000 }).data as CursorUsagePayload)).toBe('On-demand $12.40 / $50.00 cap');
    expect(cursorOnDemandSummary(cursorUsage({ onDemandEnabled: true, onDemandCents: 0, budgetLimitCents: null }).data as CursorUsagePayload)).toBe('On-demand enabled · no cap');
    expect(cursorOnDemandSummary(cursorUsage({ onDemandEnabled: false, onDemandCents: 350, budgetLimitCents: null }).data as CursorUsagePayload)).toBe('On-demand $3.50 · no cap');
  });

  it('derives availability and evidence for Antigravity, Meta Muse (3 states) and xAI', () => {
    const ag: ProviderUsage = { account: { key: 'ag-1', provider: 'antigravity', label: 'Antigravity', email: 'dev@example.invalid' }, ok: true, status: 200, fetchedAt: FETCHED_AT, sourceUrl: 'snapshot', data: antigravityPayload(true) };
    expect(usageEvidence(ag, NOW).state).toBe('fresh');
    expect(deriveAntigravityAvailability(ag.data as AntigravityUsagePayload)).toMatchObject({ available: true, tone: 'warn', label: 'Argon on cooldown · Gemini available' });
    expect(deriveAntigravityAvailability(antigravityPayload(false))).toMatchObject({ available: true, tone: 'ok', label: 'All groups available' });

    const metaActive: ProviderUsage = { account: { key: 'meta-1', provider: 'meta', label: 'Meta Muse', email: 'dev@example.invalid' }, ok: true, status: 200, fetchedAt: FETCHED_AT, sourceUrl: 'snapshot', data: { subs_tier_name: 'Muse Code Power Usage', is_subs_active: true, subs_usage: null, cooldowns: [], status_mode: 'active' } };
    expect(usageEvidence(metaActive, NOW).state).toBe('fresh');
    expect(deriveMetaAvailability(metaActive.data as MetaUsagePayload, NOW)).toMatchObject({ available: true, tone: 'ok', label: 'Active' });
    expect(reportedPlan(metaActive)).toBe('Muse Code Power Usage');

    const metaCooldown: MetaUsagePayload = { subs_tier_name: 'Muse Code Power Usage', is_subs_active: true, subs_usage: null, cooldowns: [{ scope: 'credential', retry_at: '2026-11-23T00:00:00Z', reason: 'quota' }], status_mode: 'cooldown' };
    expect(deriveMetaAvailability(metaCooldown, NOW)).toMatchObject({ available: false, tone: 'danger', label: 'Quota cooldown' });

    const metaUsage: MetaUsagePayload = { subs_tier_name: 'Muse Code Power Usage', is_subs_active: true, subs_usage: { window: { used_percent: 40, resets_at: '2026-11-21T19:00:00Z', window_duration_mins: 300 }, weekly: { used_percent: 80, resets_at: '2026-11-25T00:00:00Z' } }, cooldowns: [], status_mode: 'usage' };
    expect(deriveMetaAvailability(metaUsage, NOW)).toMatchObject({ available: true, tone: 'warn' });

    const xai: ProviderUsage = { account: { key: 'xai-1', provider: 'xai', label: 'xAI', email: 'dev@example.invalid' }, ok: true, status: 200, fetchedAt: FETCHED_AT, sourceUrl: 'snapshot', data: xaiPayload() };
    expect(usageEvidence(xai, NOW).state).toBe('fresh');
    expect(deriveXaiAvailability(xai.data as XaiUsagePayload)).toMatchObject({ available: true, tone: 'ok', label: 'XPremiumPlus · Available' });
    expect(reportedPlan(xai)).toBe('XPremiumPlus');
    expect(accountWindows(xai, NOW).limiting).toMatchObject({ label: 'Weekly', remainingPercent: 15, resetsAt: '2026-11-26T14:10:59Z', tone: 'warn' });
  });

  it('reads Antigravity, Meta Muse and xAI strictly from snapshot without touching CDP and ingests quota observations', async () => {
    const agAcct: AccountConfig = { key: 'ag', provider: 'antigravity', label: 'Antigravity', email: 'dev@example.invalid' };
    const metaAcct: AccountConfig = { key: 'meta', provider: 'meta', label: 'Meta Muse', email: 'dev@example.invalid' };
    const xaiAcct: AccountConfig = { key: 'xai', provider: 'xai', label: 'xAI', email: 'dev@example.invalid' };
    const snapshot = {
      antigravity_usage: { 'dev@example.invalid': { ok: true, status: 200, fetched_at: FETCHED_AT, source: 'direct', data: antigravityPayload(false) } },
      meta_usage: { 'dev@example.invalid': { ok: true, status: 200, fetched_at: FETCHED_AT, source: 'direct', data: { subs_tier_name: 'Muse Code Power Usage', is_subs_active: true, subs_usage: null, cooldowns: [], status_mode: 'active' } } },
      xai_usage: { 'dev@example.invalid': { ok: true, status: 200, fetched_at: FETCHED_AT, source: 'direct', data: xaiPayload() } },
    };

    expect(fetchAntigravityFromSnapshot(agAcct, snapshot).ok).toBe(true);
    expect(fetchMetaFromSnapshot(metaAcct, snapshot).ok).toBe(true);
    expect(fetchXaiFromSnapshot(xaiAcct, snapshot).ok).toBe(true);

    // fetchUsageThroughCdp resolves all 3 from snapshot without needing cdp_http.
    const [agRes, metaRes, xaiRes] = await Promise.all([
      fetchUsageThroughCdp(agAcct, { snapshot }),
      fetchUsageThroughCdp(metaAcct, { snapshot }),
      fetchUsageThroughCdp(xaiAcct, { snapshot }),
    ]);
    expect([agRes.ok, metaRes.ok, xaiRes.ok]).toEqual([true, true, true]);

    const rows = quotaObservationsFrom(snapshot);
    expect(rows.map((r) => r.provider).sort()).toEqual(['antigravity', 'meta', 'xai']);
  });
});

describe('Widget payload for Antigravity, Meta Muse, xAI and Cursor on-demand', () => {
  it('separates Antigravity families while keeping the compact headline on Gemini', () => {
    const agCooldown: ProviderUsage = { account: { key: 'ag', provider: 'antigravity', label: 'Antigravity · dev@example.invalid', email: 'dev@example.invalid' }, ok: true, status: 200, fetchedAt: FETCHED_AT, sourceUrl: 'snapshot', data: antigravityPayload(true) };
    const payload = buildWidgetPayload({ usage: wrapUsage([agCooldown]), snapshot: { body: {}, version: FETCHED_AT }, now: NOW, timezone: 'UTC' });
    const row = payload.accounts[0];
    expect(row.headline).toMatchObject({ label: 'Gemini 5h', remainingPercent: 78.44 });
    expect(row.quotaFamilies).toMatchObject([
      { label: 'Gemini', fiveHour: { remainingPercent: 78.44 }, weekly: { remainingPercent: 93.84 } },
      { label: 'Claude/GPT', fiveHour: { remainingPercent: 100 }, weekly: { remainingPercent: 100 } },
      { label: 'Argon', fiveHour: null, weekly: { remainingPercent: 0 } },
    ]);
    expect(row.sublines).toEqual([
      'Gemini weekly 94% left · resets in 6d 19h',
      'Claude/GPT weekly 100% left', 'Claude/GPT 5h 100% left', 'Argon weekly 0% left · resets in 2d 5h',
    ]);

    const agHealthy: ProviderUsage = { ...agCooldown, data: antigravityPayload(false) };
    const healthyRow = buildWidgetPayload({ usage: wrapUsage([agHealthy]), snapshot: { body: {}, version: FETCHED_AT }, now: NOW, timezone: 'UTC' }).accounts[0];
    expect(healthyRow.headline).toMatchObject({ label: 'Gemini 5h', remainingPercent: 78.44 });
    expect(healthyRow.sublines).toContain('Argon weekly 60% left · resets in 4d 10h');

    const agOkArgon: ProviderUsage = { ...agCooldown, data: { groups: [...antigravityPayload(false).groups!.slice(0, 2), { key: 'argon', display_name: 'Gemini 4 Argon', buckets: [], cooldown_until: null, cooldown_models: [] }], cooldowns: [] } };
    const okRow = buildWidgetPayload({ usage: wrapUsage([agOkArgon]), snapshot: { body: {}, version: FETCHED_AT }, now: NOW, timezone: 'UTC' }).accounts[0];
    expect(okRow.sublines).toContain('Argon ok');
  });

  it('projects Meta Muse Active, cooldown (0% + reset), and subs_usage states', () => {
    const base = { account: { key: 'meta', provider: 'meta' as const, label: 'Meta Muse', email: 'dev@example.invalid' }, ok: true, status: 200, fetchedAt: FETCHED_AT, sourceUrl: 'snapshot' };
    const activeRow = buildWidgetPayload({
      usage: wrapUsage([{ ...base, data: { subs_tier_name: 'Muse Code Power Usage', is_subs_active: true, subs_usage: null, cooldowns: [], status_mode: 'active' } }]),
      snapshot: { body: {}, version: FETCHED_AT }, now: NOW, timezone: 'UTC',
    }).accounts[0];
    expect(activeRow).toMatchObject({ state: 'fresh', message: null, headline: null, windows: [], statusLabel: 'Active', plan: 'Muse Code Power Usage' });

    const cdRow = buildWidgetPayload({
      usage: wrapUsage([{ ...base, data: { subs_tier_name: 'Muse Code Power Usage', is_subs_active: true, subs_usage: null, cooldowns: [{ scope: 'credential', retry_at: '2026-11-23T00:00:00Z', reason: 'quota' }], status_mode: 'cooldown' } }]),
      snapshot: { body: {}, version: FETCHED_AT }, now: NOW, timezone: 'UTC',
    }).accounts[0];
    expect(cdRow).toMatchObject({ state: 'fresh', headline: { label: 'Quota cooldown', remainingPercent: 0, exhausted: true, resetsAt: '2026-11-23T00:00:00Z' } });
    expect(cdRow.statusLabel).toBeUndefined();

    const usageRow = buildWidgetPayload({
      usage: wrapUsage([{ ...base, data: { subs_tier_name: 'Muse Code Power Usage', is_subs_active: true, subs_usage: { window: { used_percent: 30, resets_at: '2026-11-21T19:00:00Z', window_duration_mins: 300 }, weekly: { used_percent: 65, resets_at: '2026-11-25T00:00:00Z' } }, cooldowns: [], status_mode: 'usage' } }]),
      snapshot: { body: {}, version: FETCHED_AT }, now: NOW, timezone: 'UTC',
    }).accounts[0];
    expect(usageRow.headline).toMatchObject({ label: 'Weekly', remainingPercent: 35, resetsAt: '2026-11-25T00:00:00Z' });

    const retained = fetchMetaFromSnapshot(base.account, {
      meta_usage: { 'dev@example.invalid': {
        ok: true, fetched_at: FETCHED_AT, source: 'retained',
        data: { is_subs_active: true, subs_usage: {
          window: { used_percent: 0, resets_at: null, window_duration_mins: 300 },
          weekly: { used_percent: 65, resets_at: '2026-11-25T00:00:00Z' },
        } },
      } },
    });
    const retainedRow = buildWidgetPayload({
      usage: wrapUsage([retained]), snapshot: { body: {}, version: FETCHED_AT }, now: NOW, timezone: 'UTC',
    }).accounts[0];
    expect(retainedRow).toMatchObject({
      state: 'stale',
      windows: expect.arrayContaining([
        expect.objectContaining({ label: '5h window', remainingPercent: 100, resetsAt: null }),
        expect.objectContaining({ label: 'Weekly', remainingPercent: 35, resetsAt: '2026-11-25T00:00:00Z' }),
      ]),
    });
  });

  it('projects xAI GrokBuild weekly pool and Cursor on-demand subline conditionally', () => {
    const xai: ProviderUsage = { account: { key: 'xai', provider: 'xai', label: 'xAI · dev@example.invalid', email: 'dev@example.invalid' }, ok: true, status: 200, fetchedAt: FETCHED_AT, sourceUrl: 'snapshot', data: xaiPayload() };
    const cursorWithCap = cursorUsage({ onDemandEnabled: true, onDemandCents: 1240, budgetLimitCents: 5000 });
    const cursorNoCap = cursorUsage({ onDemandEnabled: true, onDemandCents: 0, budgetLimitCents: null });
    const cursorOff = cursorUsage({ onDemandEnabled: false, onDemandCents: 0, budgetLimitCents: 5000 });

    const payload = buildWidgetPayload({
      usage: wrapUsage([xai, cursorWithCap, { ...cursorNoCap, account: { ...cursorNoCap.account, key: 'cursor-nocap' } }, { ...cursorOff, account: { ...cursorOff.account, key: 'cursor-off' } }]),
      snapshot: { body: {}, version: FETCHED_AT }, now: NOW, timezone: 'UTC',
    });
    const byKey = Object.fromEntries(payload.accounts.map((a) => [a.key, a]));
    expect(byKey['xai']).toMatchObject({ state: 'fresh', plan: 'XPremiumPlus', headline: { label: 'Weekly', remainingPercent: 15, resetsAt: '2026-11-26T14:10:59Z' } });
    expect(byKey['xai'].sublines).toBeUndefined();
    expect(byKey['cursor-main'].headline).toMatchObject({ label: 'Monthly credits', remainingPercent: 60 });
    expect(byKey['cursor-main'].sublines).toEqual(['On-demand $12.40 / $50.00 cap']);
    expect(byKey['cursor-nocap'].sublines).toEqual(['On-demand enabled · no cap']);
    expect(byKey['cursor-off'].sublines).toBeUndefined();
  });

  it('keeps Omarchy Panel.qml helpers aligned for new provider names and sublines', () => {
    const panel = readFileSync('integrations/omarchy/befeast.zecori/Panel.qml', 'utf8');
    const helpers = [...panel.matchAll(/^  function \w+\([^]*?^  }/gm)].map((m) => m[0]).join('\n');
    const ctx = {
      root: { nowMs: NOW },
      payload: {
        accounts: [
          { provider: 'antigravity', label: 'Antigravity', headline: { label: 'Gemini 5h', remainingPercent: 78 }, windows: [
            { label: 'Gemini 5h', remainingPercent: 78, scoped: false },
            { label: 'Gemini weekly', remainingPercent: 94, scoped: false },
            { label: 'Argon weekly', remainingPercent: 0, scoped: true },
          ], sublines: ['Claude/GPT weekly 100% · 5h 100%', 'Argon cooldown · resets in 2d 5h'] },
          { provider: 'meta', label: 'Meta Muse', headline: null, statusLabel: 'Active', windows: [] },
          { provider: 'xai', label: 'xAI', headline: { label: 'Weekly', remainingPercent: 15 }, windows: [{ label: 'Weekly', remainingPercent: 15, scoped: false }] },
        ],
      },
      accounts: [] as unknown[],
      models: [] as unknown[],
      errorText: '',
      stale: false,
    };
    ctx.accounts = ctx.payload.accounts;
    const out = runInNewContext(`${helpers}
      var providers = selectedProviders(providerSummaries(accounts));
      ({ label: barLabel(), otherAg: otherWindowsText(accounts[0]) });`, ctx);
    expect(out.label).toBe('Antigravity 78% · Meta Muse – · xAI 15%');
    // Scoped Argon window is omitted from otherWindowsText because structured sublines cover it.
    expect(out.otherAg).toBe('Gemini weekly 94% left');
  });
});

describe('Dashboard card rendering for Antigravity, Meta Muse and xAI', () => {
  const render = (result: ProviderUsage) => renderToStaticMarkup(<UsageCard result={result} now={NOW} tz="UTC" onAuthorized={() => {}} />);

  it('renders Antigravity 3 groups including Argon cooldown', () => {
    const html = render({ account: { key: 'ag', provider: 'antigravity', label: 'Antigravity', email: 'dev@example.invalid' }, ok: true, status: 200, fetchedAt: FETCHED_AT, sourceUrl: 'snapshot', data: antigravityPayload(true) });
    expect(html).toContain('Gemini Models · weekly');
    expect(html).toContain('Gemini Models · 5h');
    expect(html).toContain('Claude &amp; GPT Models · weekly');
    expect(html).toContain('Gemini 4 Argon · weekly');
    expect(html).toContain('Cooldown');
    expect(html).toContain('gemini-4-argon-high');
  });

  it('renders Meta Muse healthy Active state without error or invented percentage, and cooldown state at 0%', () => {
    const activeHtml = render({ account: { key: 'meta', provider: 'meta', label: 'Meta Muse', email: 'dev@example.invalid' }, ok: true, status: 200, fetchedAt: FETCHED_AT, sourceUrl: 'snapshot', data: { subs_tier_name: 'Muse Code Power Usage', is_subs_active: true, subs_usage: null, cooldowns: [], status_mode: 'active' } });
    expect(activeHtml).toContain('Active');
    expect(activeHtml).toContain('Muse Code Power Usage');
    expect(activeHtml).toContain('API-only');
    expect(activeHtml).not.toContain('Availability unknown');

    const cdHtml = render({ account: { key: 'meta', provider: 'meta', label: 'Meta Muse', email: 'dev@example.invalid' }, ok: true, status: 200, fetchedAt: FETCHED_AT, sourceUrl: 'snapshot', data: { subs_tier_name: 'Muse Code Power Usage', is_subs_active: true, subs_usage: null, cooldowns: [{ scope: 'credential', retry_at: '2026-11-23T00:00:00Z', reason: 'quota' }], status_mode: 'cooldown' } });
    expect(cdHtml).toContain('Quota cooldown');
    expect(cdHtml).toContain('0%');
  });

  it('renders xAI GrokBuild weekly pool and on-demand details', () => {
    const html = render({ account: { key: 'xai', provider: 'xai', label: 'xAI · Grok', email: 'dev@example.invalid' }, ok: true, status: 200, fetchedAt: FETCHED_AT, sourceUrl: 'snapshot', data: xaiPayload({ on_demand_cap: 5000, on_demand_used: 1200 }) });
    expect(html).toContain('Weekly credit pool');
    expect(html).toContain('15%');
    expect(html).toContain('85.0%');
    expect(html).toContain('XPremiumPlus');
    expect(html).toContain('GrokBuild');
    expect(html).toContain('$12.00');
    expect(html).toContain('$50.00');
  });

  it('maps icons for antigravity, meta and xai', () => {
    expect(renderToStaticMarkup(<ProviderIcon provider="antigravity" />)).toContain('/provider-icons/antigravity.svg');
    expect(renderToStaticMarkup(<ProviderIcon provider="meta" />)).toContain('/provider-icons/meta.svg');
    expect(renderToStaticMarkup(<ProviderIcon provider="xai" />)).toContain('/provider-icons/grok.svg');
  });
});
