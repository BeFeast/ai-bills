export type QuotaPaceStatus = 'above' | 'below' | 'on_pace';

export type QuotaPace = {
  /** Status relative to linear pace: 'above' (> +2pp), 'below' (< -2pp), or 'on_pace' (within ±2pp). */
  status: QuotaPaceStatus;
  /** Actual used % minus expected linear used % (positive = burning faster than sustainable pace). */
  deltaPercent: number;
  /** Actual used % (0..100). */
  actualUsedPercent: number;
  /** Expected linear used % at this point in the window (0..100). */
  expectedUsedPercent: number;
  /** Sustainable linear burn rate per day (when window >= 1d) or per hour (when window < 1d), in percent. */
  linearRatePercent: number;
  /** Unit for linearRatePercent: 'day' or 'hour'. */
  linearRateUnit: 'day' | 'hour';
  /** Window duration in seconds. */
  windowSeconds: number;
  /** Elapsed fraction of the window (0..1). */
  elapsedFraction: number;
};

export const PACE_DEADBAND_PERCENT = 2;

export function computeQuotaPace({
  remainingPercent,
  resetsAt,
  windowSeconds,
  now,
}: {
  remainingPercent: number | null | undefined;
  resetsAt: string | null | undefined;
  windowSeconds: number | null | undefined;
  now: number;
}): QuotaPace | null {
  if (typeof remainingPercent !== 'number' || !Number.isFinite(remainingPercent)) return null;
  if (typeof windowSeconds !== 'number' || !Number.isFinite(windowSeconds) || windowSeconds <= 0) return null;
  if (!resetsAt) return null;

  const resetMs = Date.parse(resetsAt);
  if (!Number.isFinite(resetMs)) return null;

  const remainingMs = resetMs - now;
  const windowMs = windowSeconds * 1000;
  if (remainingMs <= 0 || remainingMs >= windowMs) return null;

  const elapsedFraction = (windowMs - remainingMs) / windowMs;
  const actualUsedPercent = Math.max(0, Math.min(100, 100 - remainingPercent));
  const expectedUsedPercent = elapsedFraction * 100;
  const deltaPercent = Math.round((actualUsedPercent - expectedUsedPercent) * 10) / 10;
  const status: QuotaPaceStatus =
    deltaPercent > PACE_DEADBAND_PERCENT ? 'above' : deltaPercent < -PACE_DEADBAND_PERCENT ? 'below' : 'on_pace';

  const linearRateUnit: 'day' | 'hour' = windowSeconds >= 86_400 ? 'day' : 'hour';
  const periods = linearRateUnit === 'day' ? windowSeconds / 86_400 : windowSeconds / 3_600;
  const linearRatePercent = Math.round((100 / periods) * 10) / 10;

  return {
    status,
    deltaPercent,
    actualUsedPercent: Math.round(actualUsedPercent * 10) / 10,
    expectedUsedPercent: Math.round(expectedUsedPercent * 10) / 10,
    linearRatePercent,
    linearRateUnit,
    windowSeconds,
    elapsedFraction: Math.round(elapsedFraction * 1000) / 1000,
  };
}

export function formatPaceCompact(pace: QuotaPace): string {
  const rounded = Math.round(pace.deltaPercent);
  const sign = rounded > 0 ? '+' : '';
  if (pace.status === 'above') return `▲ ${sign}${rounded}%`;
  if (pace.status === 'below') return `▼ ${rounded}%`;
  return `• ${sign}${rounded}%`;
}

export function formatPaceDetail(pace: QuotaPace): string {
  const unit = pace.linearRateUnit === 'day' ? 'd' : 'h';
  const state = pace.status === 'above' ? 'above pace' : pace.status === 'below' ? 'under pace' : 'on pace';
  return `${Math.round(pace.actualUsedPercent)}% used vs ${Math.round(pace.expectedUsedPercent)}% expected (${pace.linearRatePercent.toFixed(1)}%/${unit} linear) · ${state}`;
}
