import type { accountResetAdvice } from '@/lib/account-reset-advice';
import { useDashboardReadOnly } from './DashboardAccess';
import { fmtDate } from './format';
import { ButtonLink, Card, Pill } from './ui';

export function ResetAdvice({ reset, label, tz }: {
  reset: NonNullable<ReturnType<typeof accountResetAdvice>>;
  label?: string;
  tz?: string;
}) {
  const readOnly = useDashboardReadOnly();
  const { advice, history, manageUrl } = reset;
  if (!advice.availableCount && !history.length) return null;
  const manage = !readOnly && manageUrl && advice.availableCount > 0
    ? <ButtonLink href={manageUrl} target="_blank" rel="noreferrer" size="sm">Manage resets</ButtonLink>
    : null;
  return <Card title={<>{label ? `${label} · ` : ''}{advice.title ?? 'Usage limit resets'}{' '}
      <Pill tone={advice.verdict === 'HOLD' ? 'idle' : 'warn'}>{advice.verdict.replace('_', ' ')}</Pill>
    </>} actions={manage}>
    <p className="t-small">{advice.availableCount} available · {advice.reason}
      {advice.expiresAt ? <> · Expires <time dateTime={advice.expiresAt}>{fmtDate(advice.expiresAt, tz)}</time></> : null}
    </p>
    {history.length ? <details>
      <summary>Reset history</summary>
      <ul>{history.map(credit => <li key={credit.id}>{credit.title ?? 'Usage limit reset'} · Used{' '}
        <time dateTime={credit.redeemed_at!}>{fmtDate(credit.redeemed_at, tz)}</time>
      </li>)}</ul>
    </details> : null}
  </Card>;
}
