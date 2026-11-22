import { describe, expect, it, vi } from 'vitest';
import { buildGuardsReport } from '../src/lib/guards';
import { accountResetAdvice } from '../src/lib/account-reset-advice';
import { evaluateResetAdvice, type ResetCredit } from '../src/lib/reset-advisor';
import { activeSessionProviders } from '../src/lib/t3-state';
import type { CodexUsagePayload, ProviderUsage } from '../src/lib/usage';

vi.mock('../src/lib/usage-service', () => ({ getUsageResponse: vi.fn() }));

const now = Date.parse('2026-11-22T12:00:00Z');
const inHours = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
const credit: ResetCredit = { id: 'example-credit', reset_type: 'codex_rate_limits', status: 'available',
  title: 'Full reset (Weekly + 5 hr)', granted_at: null, expires_at: inHours(120), redeemed_at: null };
const defaults = { now, credit, availableCount: 1, autoResetAt: inHours(48), usedPercent: 100,
  otherAccountHasRoom: false, poolExhausted: true, spendingPerHour: null, activeSessions: true };
const verdict = (options: Partial<Parameters<typeof evaluateResetAdvice>[0]>) =>
  evaluateResetAdvice({ ...defaults, ...options }).verdict;

describe('Reset Advisor', () => {
  it('uses the pool first, even if another account is spending', () => {
    expect(verdict({ otherAccountHasRoom: true, spendingPerHour: 2 })).toBe('HOLD');
  });

  it('requires work and at least 48 hours left for a full reset', () => {
    expect(verdict({ autoResetAt: inHours(47.99) })).toBe('HOLD');
    expect(verdict({ activeSessions: false })).toBe('HOLD');
    expect(verdict({})).toBe('USE_NOW');
  });

  it('requires two hours left for a short reset', () => {
    const short = { ...credit, title: '5 hr only' };
    expect(verdict({ credit: short, autoResetAt: inHours(1.99) })).toBe('HOLD');
    expect(verdict({ credit: short, autoResetAt: inHours(2) })).toBe('USE_NOW');
  });

  it('recommends stopping measured spend only if the pool is exhausted and the window qualifies', () => {
    const spending = { activeSessions: false, spendingPerHour: 1 };
    expect(verdict(spending)).toBe('USE_NOW');
    expect(verdict({ ...spending, poolExhausted: false })).toBe('HOLD');
    expect(verdict({ ...spending, autoResetAt: inHours(47) })).toBe('HOLD');
    expect(verdict({ ...spending, spendingPerHour: 0 })).toBe('HOLD');
  });

  it.each([[72, 50], [24, 20]])('uses expiring credits at %sh with %s%% spent even with pool room', (hours, usedPercent) => {
    const expiring = { ...credit, expires_at: inHours(hours) };
    expect(verdict({ credit: expiring, usedPercent, otherAccountHasRoom: true })).toBe('EXPIRING');
    expect(verdict({ credit: expiring, usedPercent: usedPercent - 1, otherAccountHasRoom: true })).toBe('HOLD');
  });

  it('holds when the credit is expired, already used, or its details are missing', () => {
    expect(verdict({ credit: { ...credit, expires_at: inHours(0) } })).toBe('HOLD');
    expect(verdict({ credit: { ...credit, status: 'redeemed' } })).toBe('HOLD');
    expect(verdict({ credit: undefined })).toBe('HOLD');
  });

  it('reads provider-independent credits and history and observes the 10% pool boundary', () => {
    const result: ProviderUsage = {
      account: { key: 'primary', provider: 'claude', label: 'Primary', email: '', manageUrl: 'https://example.invalid/settings' },
      ok: true, fetchedAt: inHours(0), sourceUrl: 'fixture', activeSessions: true,
      data: { seven_day: { utilization: 100, resets_at: inHours(50) }, reset_credits: [
        { ...credit, reset_type: 'weekly', title: 'Weekly', expires_at: inHours(100) },
        { ...credit, id: 'redeemed-credit', status: 'redeemed', redeemed_at: inHours(-1) },
      ] },
    };
    const other: ProviderUsage = { ...result, account: { ...result.account, key: 'backup' },
      data: { seven_day: { utilization: 90, resets_at: inHours(50) } } };
    expect(accountResetAdvice(result, [result, other], now)).toMatchObject({
      advice: { verdict: 'HOLD', autoResetAt: inHours(50), availableCount: 1, title: 'Weekly' },
      history: [{ id: 'redeemed-credit' }],
      manageUrl: 'https://example.invalid/settings',
    });
    expect(accountResetAdvice(result, [result, { ...other, fetchedAt: inHours(-1) }], now)?.advice.verdict).toBe('USE_NOW');
    expect(accountResetAdvice({ ...result, fetchedAt: inHours(-1) }, [result], now)?.advice.verdict).toBe('HOLD');
  });

  it('reports paid drain against the weekly reset and leaves stale observations out of the guard', () => {
    const result: ProviderUsage = {
      account: { key: 'primary', provider: 'codex', label: 'Primary', email: '' },
      ok: true, fetchedAt: inHours(0), sourceUrl: 'fixture',
      creditDrain: { perHour: 2 } as ProviderUsage['creditDrain'],
      data: {
        rate_limit: {
          allowed: false, limit_reached: true,
          primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: Date.parse(inHours(1)) / 1000 },
          secondary_window: { used_percent: 99, limit_window_seconds: 604_800, reset_at: Date.parse(inHours(48)) / 1000 },
        },
        rate_limit_reset_credits_detail: { available_count: 1, credits: [credit] },
      } as CodexUsagePayload,
    };
    const report = (account: ProviderUsage) => buildGuardsReport({ accounts: [account], checks: [], snapshot: {}, now });
    expect(report(result).resetAdvice).toMatchObject([{ accountKey: 'primary', advice: {
      verdict: 'USE_NOW', autoResetAt: inHours(48), expiresAt: inHours(120),
    } }]);
    expect(report({ ...result, fetchedAt: inHours(-1) }).resetAdvice).toEqual([]);
  });

  it('uses the provider mapped to a busy or quota-blocked T3 session', () => {
    const current = { instanceId: 'synthetic-instance', model: 'synthetic-model' };
    expect(activeSessionProviders({ t3_orchestration: {
      candidates: [{ ...current, provider: 'codex' }],
      threads: [{ threadId: 'session', status: 'usage_limit', current }, { threadId: 'idle', current: { ...current, instanceId: 'claude' } }],
    } })).toEqual(new Set(['codex']));
  });
});
