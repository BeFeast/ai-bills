import { describe, expect, it } from 'vitest';
import { computeQuotaPace, formatPaceCompact, formatPaceDetail } from '../src/lib/quota-pace';

describe('quota burn pace', () => {
  const now = Date.parse('2026-09-23T17:00:00Z');
  const WEEK = 7 * 86_400;
  const FIVE_HOURS = 5 * 3_600;

  it('detects above-pace burn on a weekly window', () => {
    // 3.5 days left in 7d window => 50% elapsed (expected 50% used), actual 72% used (28% left) => +22% above pace.
    const resetsAt = new Date(now + 3.5 * 86_400 * 1000).toISOString();
    const pace = computeQuotaPace({ remainingPercent: 28, resetsAt, windowSeconds: WEEK, now });
    expect(pace).toEqual({
      status: 'above',
      deltaPercent: 22,
      actualUsedPercent: 72,
      expectedUsedPercent: 50,
      linearRatePercent: 14.3,
      linearRateUnit: 'day',
      windowSeconds: WEEK,
      elapsedFraction: 0.5,
    });
    expect(formatPaceCompact(pace!)).toBe('▲ +22%');
    expect(formatPaceDetail(pace!)).toBe('72% used vs 50% expected (14.3%/d linear) · above pace');
  });

  it('detects below-pace burn (headroom) on a weekly window', () => {
    // 3.5 days left in 7d window => 50% expected used, actual 28% used (72% left) => -22% below pace.
    const resetsAt = new Date(now + 3.5 * 86_400 * 1000).toISOString();
    const pace = computeQuotaPace({ remainingPercent: 72, resetsAt, windowSeconds: WEEK, now });
    expect(pace?.status).toBe('below');
    expect(pace?.deltaPercent).toBe(-22);
    expect(formatPaceCompact(pace!)).toBe('▼ -22%');
    expect(formatPaceDetail(pace!)).toBe('28% used vs 50% expected (14.3%/d linear) · under pace');
  });

  it('treats small deviations within ±2pp as on_pace and uses hourly linear rate for 5h windows', () => {
    // 2.5h left in 5h window => 50% elapsed, 49% used (51% left) => -1% (within ±2pp).
    const resetsAt = new Date(now + 2.5 * 3_600 * 1000).toISOString();
    const pace = computeQuotaPace({ remainingPercent: 51, resetsAt, windowSeconds: FIVE_HOURS, now });
    expect(pace?.status).toBe('on_pace');
    expect(pace?.linearRateUnit).toBe('hour');
    expect(pace?.linearRatePercent).toBe(20);
    expect(formatPaceCompact(pace!)).toBe('• -1%');
  });

  it('returns null for missing, overdue, or out-of-range windows', () => {
    expect(computeQuotaPace({ remainingPercent: null, resetsAt: '2026-09-24T00:00:00Z', windowSeconds: WEEK, now })).toBeNull();
    expect(computeQuotaPace({ remainingPercent: 50, resetsAt: null, windowSeconds: WEEK, now })).toBeNull();
    expect(computeQuotaPace({ remainingPercent: 50, resetsAt: '2026-09-24T00:00:00Z', windowSeconds: null, now })).toBeNull();
    // Overdue (reset in the past)
    expect(computeQuotaPace({ remainingPercent: 50, resetsAt: new Date(now - 60_000).toISOString(), windowSeconds: FIVE_HOURS, now })).toBeNull();
    // Reset further away than one full window
    expect(computeQuotaPace({ remainingPercent: 50, resetsAt: new Date(now + 6 * 3_600 * 1000).toISOString(), windowSeconds: FIVE_HOURS, now })).toBeNull();
  });
});
