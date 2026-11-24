import { describe, expect, it } from 'vitest';
import { parseBillingSource } from '../src/lib/billing';

describe('Vast.ai billing snapshot', () => {
  const observed = '2026-11-24T08:00:00Z';
  const running = {
    id: 321, label: 'Fixture GPU', gpu: 'RTX 4090', gpuCount: 1,
    rateUsdPerHour: 0.5, uptimeSeconds: 14_400, estimatedCostUsd: 2,
  };

  it('projects the collector balance and estimates together with running instances', () => {
    const result = parseBillingSource(JSON.stringify({
      generated: observed,
      vast: {
        credit: 3,
        credits: { ok: true, observedAt: observed, balanceUsd: 3, burnUsdPerDay: 2, daysLeft: 1.5 },
        instances: { ok: true, observedAt: observed, running: [running] },
      },
    }));
    expect(result.balances).toEqual([{ provider: 'Vast.ai', balanceUsd: 3 }]);
    expect(result.vast).toEqual({
      creditObservedAt: observed, burnUsdPerDay: 2, daysLeft: 1.5,
      instancesObservedAt: observed, running: [running],
    });
  });

  it('distinguishes failed, empty and legacy observations', () => {
    const legacy = parseBillingSource('{"vast":{"credit":5}}');
    expect(legacy.balances[0].balanceUsd).toBe(5);
    expect(legacy.vast).toBeUndefined();
    const failed = parseBillingSource('{"vast":{"credit":5,"credits":{"ok":false},"instances":{"ok":false}}}');
    expect(failed.balances[0].balanceUsd).toBeNull();
    expect(failed.vast?.running).toBeNull();
    const empty = parseBillingSource('{"vast":{"instances":{"ok":true,"running":[]}}}');
    expect(empty.vast?.running).toEqual([]);
  });
});
