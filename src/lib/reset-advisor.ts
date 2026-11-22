export type ResetCredit = {
  id: string;
  reset_type: string | null;
  status: string | null;
  title: string | null;
  granted_at: string | null;
  expires_at: string | null;
  redeemed_at: string | null;
};

type Verdict = 'HOLD' | 'USE_NOW' | 'EXPIRING';

export type ResetAdvice = {
  verdict: Verdict;
  reason: string;
  expiresAt: string | null;
  autoResetAt: string | null;
  availableCount: number;
  title: string | null;
};

type Input = {
  now: number;
  credit?: ResetCredit;
  availableCount: number;
  autoResetAt: string | null;
  usedPercent: number | null;
  otherAccountHasRoom: boolean;
  poolExhausted: boolean;
  spendingPerHour: number | null;
  activeSessions: boolean;
};

const hour = 3_600_000;
export const isShortReset = (credit: ResetCredit) =>
  credit.reset_type === 'five_hour' || /\b5\s*(?:hr|hour)\s+only\b/i.test(credit.title ?? '');

export function evaluateResetAdvice(input: Input): ResetAdvice {
  const { now, credit, autoResetAt, availableCount, usedPercent } = input;
  const advise = (verdict: Verdict, reason: string): ResetAdvice => ({
    verdict, reason, autoResetAt, availableCount, expiresAt: credit?.expires_at ?? null, title: credit?.title ?? null,
  });
  const untilExpiry = Date.parse(credit?.expires_at ?? '') - now;
  if (!credit || credit.status !== 'available' || credit.redeemed_at || availableCount <= 0 || !(untilExpiry > 0)) {
    return advise('HOLD', availableCount > 0 ? 'Reset credit details are unavailable' : 'No reset credit available');
  }

  if (usedPercent !== null && ((untilExpiry <= 24 * hour && usedPercent >= 20)
    || (untilExpiry <= 72 * hour && usedPercent >= 50))) {
    return advise('EXPIRING', 'The credit expires soon and would restore used quota');
  }
  if (input.otherAccountHasRoom) return advise('HOLD', 'Another account has at least 10% quota left');

  const hoursToReset = (Date.parse(autoResetAt ?? '') - now) / hour;
  const short = isShortReset(credit);
  const minimumHours = short ? 2 : 48;
  if (!Number.isFinite(hoursToReset)) return advise('HOLD', 'The scheduled reset time is unavailable');
  if (hoursToReset < minimumHours) return advise('HOLD', `The scheduled reset is less than ${minimumHours} hours away`);

  if (!short && input.poolExhausted && (input.spendingPerHour ?? 0) > 0) {
    return advise('USE_NOW', 'The pool is exhausted and paid credits are being spent');
  }
  if (input.activeSessions && usedPercent !== null && usedPercent > 0) {
    return advise('USE_NOW', 'Active sessions need quota and the scheduled reset is still far away');
  }
  return advise('HOLD', 'Save the credit until active sessions need quota');
}
