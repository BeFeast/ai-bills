import { describe, expect, it } from 'vitest';
import { declaredPlanMatches, planDrift, planName, reportedPlan } from '../src/lib/plans';
import type { ProviderUsage } from '../src/lib/usage';

const codex = (key: string, plan: string | undefined, ok = true): ProviderUsage => ({ account: { key, provider: 'codex', label: key, email: `${key}@example.test` }, ok, status: ok ? 200 : 500,
  data: ok ? { plan_type: plan, rate_limit: { primary_window: { used_percent: 10 } } } : undefined, fetchedAt: '2026-11-17T18:00:00Z', sourceUrl: 'fixture' } as ProviderUsage);

describe('provider-reported plan', () => {
  it('reads the plan from the Codex usage endpoint only', () => {
    expect(reportedPlan(codex('codex-personal', 'plus'))).toBe('plus');
    expect(reportedPlan(codex('codex-personal', undefined))).toBeNull();
    expect(reportedPlan(codex('codex-personal', 'plus', false))).toBeNull();
    expect(reportedPlan({ ...codex('claude-work', 'pro'), account: { key: 'claude-work', provider: 'claude', label: 'c', email: 'c' } })).toBeNull();
    expect(planName('codex', 'plus')).toBe('ChatGPT Plus');
    expect(planName('codex', 'mystery')).toBe('ChatGPT mystery');
  });

  it('matches a declared plan by word, so Pro does not cover Plus', () => {
    expect(declaredPlanMatches('ChatGPT Pro', 'pro')).toBe(true);
    expect(declaredPlanMatches('ChatGPT Pro', 'plus')).toBe(false);
    expect(declaredPlanMatches('ChatGPT Pro ×2', 'PRO')).toBe(true);
  });

  it('shows the reported plan when the inventory names another one (17.11: Codex gmail moved from Pro to Plus)', () => {
    const accounts = [codex('codex-personal', 'plus'), codex('codex-work', 'pro')];
    expect(planDrift({ plan: 'ChatGPT Pro', accountKeys: ['codex-personal'] }, accounts)).toEqual({ plan: 'ChatGPT Plus', accountKey: 'codex-personal', declared: 'ChatGPT Pro' });
    expect(planDrift({ plan: 'ChatGPT Pro', accountKeys: ['codex-work'] }, accounts)).toBeNull();
    expect(planDrift({ plan: 'ChatGPT Pro', accountKeys: ['missing'] }, accounts)).toBeNull();
  });
});
