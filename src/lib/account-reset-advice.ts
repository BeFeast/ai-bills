import { codexUsedUp, spendingCredits } from './codex-credits';
import { accountWindows } from './limits-hero';
import { evaluateResetAdvice, isShortReset, type ResetCredit } from './reset-advisor';
import { type CodexUsagePayload, type ProviderUsage, codexWindowResetIso } from './usage';
import { usageEvidence } from './usage-evidence';

function identity(result: ProviderUsage): string {
  const data = result.data as CodexUsagePayload | undefined;
  if (result.account.provider === 'codex' && data?.account_id && data?.user_id) {
    return JSON.stringify([data.account_id, data.user_id]);
  }
  return result.account.email?.toLowerCase() || result.account.key;
}

export function accountResetAdvice(result: ProviderUsage, accounts: ProviderUsage[], now: number) {
  const provider = result.account.provider;
  const data = result.data as (Partial<CodexUsagePayload> & { reset_credits?: ResetCredit[] }) | undefined;
  const details = provider === 'codex' ? data?.rate_limit_reset_credits_detail : undefined;
  const genericCredits = Array.isArray(data?.reset_credits) ? data.reset_credits : undefined;
  const detailCredits = Array.isArray(details?.credits) ? details.credits : undefined;
  const credits = genericCredits ?? detailCredits ?? [];
  const available = credits.filter(credit => credit?.status === 'available' && !credit.redeemed_at
    && Date.parse(credit.expires_at ?? '') > now)
    .sort((a, b) => Date.parse(a.expires_at!) - Date.parse(b.expires_at!));
  const history = credits.filter(credit => Number.isFinite(Date.parse(credit?.redeemed_at ?? '')))
    .sort((a, b) => Date.parse(b.redeemed_at!) - Date.parse(a.redeemed_at!));
  const count = genericCredits ? available.length : details?.available_count ?? data?.rate_limit_reset_credits?.available_count ?? 0;
  if (!count && !history.length && !details && !genericCredits) return null;

  const fresh = (account: ProviderUsage) => usageEvidence(account, now).state === 'fresh';
  const pool = accounts.filter(account => account.account.provider === provider);
  const otherAccountHasRoom = pool.some(account => {
    if (identity(account) === identity(result) || !fresh(account)) return false;
    const { limiting, windows } = accountWindows(account, now);
    return windows.every(window => !window.exhausted) && (limiting?.remainingPercent ?? 0) >= 10;
  });
  const poolExhausted = provider === 'codex' && pool.length > 0 && pool.every(account =>
    fresh(account) && codexUsedUp(account.data as CodexUsagePayload | undefined));
  const { limiting, windows } = accountWindows(result, now);
  const codexWindows = [data?.rate_limit?.primary_window, data?.rate_limit?.secondary_window];
  const adviceFor = (credit?: ResetCredit) => {
    const short = credit && isShortReset(credit);
    const codexWindow = codexWindows.find(window => window && (short
      ? window.limit_window_seconds === 5 * 3600
      : window.limit_window_seconds === 7 * 86400));
    const genericWindow = windows.find(window => short ? /^(session|5h|5 hour)$/i.test(window.label) : /weekly/i.test(window.label));
    const autoResetAt = provider === 'codex' ? codexWindowResetIso(codexWindow ?? null) : genericWindow?.resetsAt ?? null;
    const remaining = (short ? genericWindow : limiting)?.remainingPercent;
    const usedPercent = !fresh(result) ? null : short && codexWindow ? codexWindow.used_percent
      : remaining == null ? null : 100 - remaining;
    return evaluateResetAdvice({ now, credit, availableCount: count, autoResetAt, usedPercent, otherAccountHasRoom,
      poolExhausted, spendingPerHour: spendingCredits(result.creditDrain) ? result.creditDrain!.perHour : null,
      activeSessions: fresh(result) && result.activeSessions === true });
  };
  const options = available.map(adviceFor);
  const advice = options.find(item => item.verdict === 'EXPIRING') ?? options.find(item => item.verdict === 'USE_NOW')
    ?? options[0] ?? adviceFor();
  return { advice, history, manageUrl: result.account.manageUrl ?? (provider === 'codex' ? 'https://chatgpt.com/#settings' : null),
    observed: fresh(result) && (detailCredits !== undefined || genericCredits !== undefined) && result.source !== 'retained' };
}
