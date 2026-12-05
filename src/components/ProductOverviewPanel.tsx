'use client';

import { useDashboardReadOnly } from './DashboardAccess';

import { accountResetAdvice } from '@/lib/account-reset-advice';
import { ResetAdvice } from './ResetAdvice';
import { useState, type FormEvent, type ReactNode } from 'react';
import type { DecisionSummary, OverviewUsageGroup, ProductOverview, ProductSubscription } from '@/lib/overview';
import { unreconciledSummary } from '@/lib/usage-reconciliation';
import type { ProviderUsage } from '@/lib/usage';
import { buildLimitsHero } from '@/lib/limits-hero';
import { LimitsHero } from './LimitsHero';
import { ZecoriMark } from './Brand';
import { fmtMoney, fmtTokens, fmtDate } from './format';
import { ProviderIcon } from './ProviderIcon';
import { AccountBrowserAccess } from './AccountBrowserAccess';
import { RenewalHistory } from './RenewalHistory';
import type { HistoryEntry } from '@/lib/decisions';
import type { RegistryAccount } from '@/lib/accounts';
import { planDrift } from '@/lib/plans';
import { Button, ButtonLink, Card, Cell, Dialog, Input, Notice, Panel, Pill, Progress, Select, StatTile, Table, TileGrid, type Column } from './ui';

type View = 'overview' | 'subscriptions' | 'accounts' | 'usage' | 'alerts' | 'routing' | 'details';
type SubscriptionDraft = { id: string; label: string; amount: string; currency: string; period: 'month' | 'year' | 'unknown'; renewsAt: string; endsAt: string; status: string; category: ProductSubscription['category']; kind: ProductSubscription['kind']; paymentMethod: string; billingAccount: string; cancelUrl: string; baseline: Record<BillingField, string | null> };
type BillingField = 'category' | 'kind' | 'paymentMethod' | 'billingAccount' | 'cancelUrl';
/** The editor's values for a subscription as saved. */
/** A decision in force that will not be executed any more (`decisionLapse`): said in the history and the renewal column. */
export function lapseNote(item: Pick<DecisionSummary, 'lapse'>): string {
  return item.lapse === 'missed' ? 'not carried out before the charge: the plan renewed' : item.lapse === 'superseded' ? 'replaced by the decision for a later charge' : '';
}
/** The latest decision about an earlier charge that was missed (a Cancel or Downgrade the plan renewed past). */
export function missedDecision(list: DecisionSummary[] = [], period: string | null): DecisionSummary | null {
  return period ? list.filter(item => item.lapse === 'missed' && item.period < period).at(-1) ?? null : null;
}
export function draftOf(s: ProductSubscription): SubscriptionDraft {
  return ({ id: s.id, label: s.label, amount: s.amount === null ? '' : String(s.amount), currency: s.currency, period: s.period, renewsAt: s.renewsAt?.slice(0,10) || '', endsAt: s.endsAt?.slice(0,10) || '',
    // A past_due derived from a failed payment is not a recorded status: editing the price must not save it.
    status: s.statusDerived ? 'active' : s.status,
    category: s.category ?? 'ai', kind: s.kind ?? 'subscription', paymentMethod: s.paymentMethod ?? '', billingAccount: s.billingAccount ?? '', cancelUrl: s.cancelUrl ?? '',
    baseline: { category: s.category ?? 'ai', kind: s.kind ?? 'subscription', paymentMethod: s.paymentMethod, billingAccount: s.billingAccount, cancelUrl: s.cancelUrl } });
}
/** Whether the editor holds values other than the saved ones (typed by the person, or saved elsewhere since it opened). */
export function formDiffers(form: SubscriptionDraft, s: ProductSubscription) {
  const fields = (value: SubscriptionDraft) => JSON.stringify({ ...value, label: undefined, baseline: undefined });
  return fields(form) !== fields(draftOf(s));
}
/** The date that matters next: a renewal confirmed by charges moves forward; an unconfirmed one stays on the recorded date. */
const nextDate = (s: ProductSubscription) => s.renewal?.nextRenewsAt ?? s.renewsAt;
const statusOptions = [{ value: 'active', label: 'Active' }, { value: 'past_due', label: 'Past due (payment failed)' }, { value: 'cancelled', label: 'Cancelled' }, { value: 'expired', label: 'Expired' }, { value: 'unknown', label: 'Unknown' }];
const moneyList = (rows: { currency: string; amount: number }[]) => rows.map(row => money(row.amount, row.currency)).join(' + ');
/** The stable address of a subscription's renewal history: the Subscriptions view with `sub` set. */
export const historyHref = (subscriptionId: string) => `?${new URLSearchParams({ view: 'subscriptions', sub: subscriptionId }).toString()}`;
const money = (amount: number | null, currency = 'USD') => amount === null ? 'Price not recorded' : new Intl.NumberFormat('en', { style: 'currency', currency }).format(amount);
function date(value: string | null) { return value && Number.isFinite(Date.parse(value)) ? new Date(value.length === 10 ? `${value}T12:00:00Z` : value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jerusalem' }) : null; }
/** Client ids are free-form; map the known CLIs onto a provider mark, a display name and a share-bar colour. */
function clientIdentity(name: string): { display: string; provider: string; color: string } {
  const id = name.toLowerCase();
  if (id.includes('codex')) return { display: 'Codex', provider: 'codex', color: 'var(--brand-a)' };
  if (id.includes('claude')) return { display: 'Claude Code', provider: 'claude', color: 'var(--warn)' };
  if (id.includes('opencode')) return { display: 'OpenCode', provider: 'opencode', color: 'var(--text-faint)' };
  if (id.includes('cursor')) return { display: 'Cursor', provider: 'cursor', color: 'var(--text-faint)' };
  if (id.includes('kimi')) return { display: 'Kimi', provider: 'kimi', color: 'var(--text-faint)' };
  if (id.includes('gemini')) return { display: 'Gemini', provider: 'gemini', color: 'var(--text-faint)' };
  return { display: name, provider: name, color: 'var(--text-faint)' };
}

/** Tooltip for an estimate: which earlier version supplied the price, per estimated model. */
function estimateSource(name: string, from: Record<string, string> | undefined): string {
  const pairs = Object.entries(from ?? {});
  if (!pairs.length) return 'Estimated from an earlier version price; not a verified price';
  if (pairs.length === 1 && pairs[0][0] === name) return `estimated from ${pairs[0][1]} price`;
  return pairs.map(([model, source]) => `${model}: estimated from ${source} price`).join('\n');
}
/** An estimate is never a verified amount: its own "~$" figure, a badge, and the source model on hover. */
function EstimateBadge({ amount, title }: { amount: number; title: string }) {
  return <Pill tone="warn" title={title}>~{fmtMoney(amount)} estimated</Pill>;
}
/** The verified part of an amount that sits beside an estimate. Always labelled "verified", a lower
 *  bound ("≥") while some requests have no price at all, and never a bare $0.00 for usage that only has an estimate. */
function verifiedAmount(verified: number | null | undefined, lowerBound: boolean, none = 'no verified price'): string {
  return verified ? `${lowerBound ? '≥ ' : ''}${fmtMoney(verified)} verified` : none;
}
/** One group's API-equivalent: verified amount first, any estimate beside it, never summed. */
function groupPrice(r: OverviewUsageGroup): ReactNode {
  if (r.tokens === 0) return r.tokenUsageUnknown ? 'token usage incomplete' : 'no billable tokens';
  if (r.apiEquivalentUsd !== null) return `${fmtMoney(r.apiEquivalentUsd)} at API prices`;
  const estimated = r.estimatedApiEquivalentUsd ?? null;
  if (estimated !== null) return <>{verifiedAmount(r.pricedApiEquivalentUsd, Boolean(r.unpricedRequests))} · <EstimateBadge amount={estimated} title={estimateSource(r.name, r.estimatedFrom)} />{r.unpricedRequests ? ` · ${r.unpricedRequests.toLocaleString()} requests unpriced` : ''}</>;
  // Nothing verified to bound: "≥ $0.00" would read like a price.
  return !r.pricedApiEquivalentUsd ? 'API price unknown' : `≥ ${fmtMoney(r.pricedApiEquivalentUsd)} at known API prices`;
}

/** A client's spend figure. With an estimate it is the labelled verified part (the estimate follows on its own
 *  line); otherwise the old reading, except that a lower bound of $0.00 says "API price unknown" instead. */
function spendAmount(c: OverviewUsageGroup, amount: number | null): string {
  if (amount === null) return 'Unpriced';
  if (c.estimatedApiEquivalentUsd != null) return verifiedAmount(amount, Boolean(c.unpricedRequests), 'No verified price');
  if (c.apiEquivalentUsd !== null) return fmtMoney(amount);
  return amount ? `≥ ${fmtMoney(amount)}` : 'API price unknown';
}

const unknownColumns: Column<'merchant' | 'date' | 'amount' | 'source'>[] = [
  { key: 'merchant', label: 'Merchant' }, { key: 'date', label: 'Date' }, { key: 'amount', label: 'Amount' }, { key: 'source', label: 'Seen in' },
];
const meteredColumns: Column<'sub' | 'kind' | 'spend' | 'access'>[] = [
  { key: 'sub', label: 'Account' }, { key: 'kind', label: 'Billing' }, { key: 'spend', label: 'Charged this month' }, { key: 'access', label: 'Access' },
];
const subscriptionColumns: Column<'sub' | 'plan' | 'cost' | 'renew' | 'access'>[] = [
  { key: 'sub', label: 'Subscription / account' }, { key: 'plan', label: 'Plan' }, { key: 'cost', label: 'Cost' }, { key: 'renew', label: 'Renewal or expiry' }, { key: 'access', label: 'Access' },
];

export function ProductOverviewPanel({ data, accounts, registry = [], view, onView, onUpdated, error, now = Date.now(), guardNotes, historyFor = null, onHistory, initialHistory }: { data: ProductOverview | null; accounts: ProviderUsage[]; registry?: RegistryAccount[]; view: View; onView: (view: View) => void; onUpdated?: () => void | Promise<void>; error?: string; now?: number; guardNotes?: Record<string, string[]>;
  /** The subscription whose renewal history is open (`?sub=<id>` on the Subscriptions view), and how to open or close it. */
  historyFor?: string | null; onHistory?: (subscriptionId: string | null) => void; initialHistory?: HistoryEntry[] }) {
  const readOnly = useDashboardReadOnly();
  const [draft, setDraft] = useState<SubscriptionDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  async function saveSubscription(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    setSaving(true); setSaveError('');
    try {
      const { label: _label, category, kind, paymentMethod, billingAccount, cancelUrl, baseline, ...values } = draft;
      // Billing fields are sent only when edited in this dialog (compared with what it opened with, not with a
      // refreshed copy), so a later inventory update is never overwritten by a stale value.
      const billing = Object.fromEntries(Object.entries({ category, kind, paymentMethod: paymentMethod.trim() || null, billingAccount: billingAccount.trim() || null, cancelUrl: cancelUrl.trim() || null })
        .filter(([field, value]) => baseline[field as BillingField] !== value));
      const response = await fetch('/api/overview', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...values, ...billing, amount: draft.amount === '' ? null : Number(draft.amount), renewsAt: draft.renewsAt || null, endsAt: draft.endsAt || null }) });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : 'Unable to save subscription.');
      await onUpdated?.(); setDraft(null);
    } catch (cause) { setSaveError(cause instanceof Error ? cause.message : 'Unable to save subscription.'); }
    finally { setSaving(false); }
  }
  /** `anchor`: the schedule version this page shows; the server refuses the decision when the subscription changed since. */
  async function decide(subscriptionId: string, period: string, anchor: string, choice: 'keep' | 'downgrade' | 'cancel' | 'move') {
    setSaving(true); setSaveError('');
    try {
      const response = await fetch('/api/renewals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscriptionId, period, anchor, choice }) });
      const result = await response.json();
      // Changed elsewhere (another tab, a new snapshot): show the current schedule, keep the dialog open to decide again.
      if (response.status === 409) await onUpdated?.();
      if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : 'Unable to record the decision.');
      await onUpdated?.(); setDraft(null);
    } catch (cause) { setSaveError(cause instanceof Error ? cause.message : 'Unable to record the decision.'); }
    finally { setSaving(false); }
  }
  if (!data) return <Card title="Your subscriptions and usage" aria-label="Zecori is loading"><div className="intro"><ZecoriMark size={56} /><div className="intro__text"><p className="intro__lead">Zecori, your AI treasurer, is opening the books.</p><p className="t-small">{error || 'Loading subscription prices, remaining quota and usage…'}</p></div></div></Card>;
  // Metered (PAYG) and prepaid rows have no fixed price or renewal: they get their own section below the plans.
  const subscriptions = data.subscriptions.filter(s => s.status !== 'cancelled' && s.status !== 'expired' && (s.kind ?? 'subscription') === 'subscription');
  // Like the full plan list, ended metered rows stay listed so a mistaken status can be edited back.
  const metered = data.subscriptions.filter(s => (s.kind ?? 'subscription') !== 'subscription');
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jerusalem' });
  const upcoming = subscriptions.filter(s => (nextDate(s) || s.endsAt || '').slice(0,10) >= today).sort((a,b) => (nextDate(a) || a.endsAt || '').localeCompare(nextDate(b) || b.endsAt || ''));
  const costs = data.summary.knownMonthlyCosts.map(c => money(c.amount,c.currency)).join(' + ') || 'Not recorded';
  const api = data.usage.apiEquivalentUsd ?? data.usage.pricedApiEquivalentUsd;
  const partialApi = data.usage.apiEquivalentUsd === null && api !== null;
  // Models without a verified price split into those an earlier version could cost (estimated) and the rest.
  const estimatedApi = data.usage.estimatedApiEquivalentUsd;
  const estimatedModels = Object.entries(data.usage.estimated);
  const estimatedNames = new Set(estimatedModels.map(([name]) => name));
  const noPriceModels = Object.entries(data.usage.unpriced).filter(([name]) => !estimatedNames.has(name));
  const estimateTitle = estimatedModels.map(([name, value]) => `${name}: estimated from ${value.from} price`).join('\n') || 'Estimated from earlier version prices';
  // Verified and estimated amounts are shown side by side; a combined figure would pass a guess off as a bound.
  const apiValue = estimatedApi !== null && api !== null ? `${noPriceModels.length ? '≥ ' : ''}${fmtMoney(api)} + ~${fmtMoney(estimatedApi)}` : `${partialApi ? '≥ ' : ''}${fmtMoney(api)}`;
  // Partial reconciliation withholds a combined total; the confirmed subset is still a real lower bound, not "unavailable".
  const confirmedTokens = data.usage.reconciliation?.confirmedTokens ?? null;
  const confirmedSubset = data.usage.tokens === null && confirmedTokens !== null;
  const month = new Date(`${data.month}-15T12:00:00Z`).toLocaleDateString('en-GB',{month:'long',year:'numeric'});
  const otherAccounts = registry.filter(account => !accounts.some(row => row.account.provider === account.provider));
  // A card needs evidence: an automatic observation or a CLIProxyAPI credential. Declared-only rows get one compact line instead.
  const liveAccounts = otherAccounts.filter(account => account.funds || account.proxyCredential || account.quota.status !== 'unknown');
  const declaredOnly = otherAccounts.filter(account => !liveAccounts.includes(account));
  const shownAccounts = liveAccounts;
  const usageSubtitle = data.usage.tokens === null ? (confirmedSubset ? `≥ ${fmtTokens(confirmedTokens ?? 0)} tokens · ≥ ${data.usage.reconciliation?.confirmedRequests?.toLocaleString() ?? 'Unknown'} requests · confirmed subset` : 'Monthly usage unavailable') : `${fmtTokens(data.usage.tokens)} tokens · ${data.usage.requests?.toLocaleString() ?? 'Unknown'} requests`;
  const shownSubscriptions = view === 'overview' ? subscriptions.slice(0, 4) : data.subscriptions.filter(s => (s.kind ?? 'subscription') === 'subscription');

  const endedButActive = (s: ProductSubscription) => s.status === 'active' && !s.renewsAt && Boolean(s.endsAt) && s.endsAt!.slice(0, 10) < today;

  function subscriptionCell(s: ProductSubscription, column: Column<typeof subscriptionColumns[number]['key']>): ReactNode {
    switch (column.key) {
      // A recorded service period that is over contradicts an `active` status: say so instead of counting the plan as current.
      case 'sub': return <div className="identity"><ProviderIcon provider={s.provider} /><Cell main={<>{s.label}{conditionPills(s)}</>} sub={`${s.provider}${s.category === 'infrastructure' ? ' · infrastructure' : ''}${s.status === 'cancelled' || s.status === 'expired' ? ` · ${s.status}` : s.status === 'past_due' ? (s.statusDerived ? ' · payment failed, past due' : ' · payment past due') : s.status !== 'active' ? ' · status unverified' : endedButActive(s) ? ' · ended, still marked active' : ''}${s.billingAccount && s.billingAccount !== s.label ? ` · billed to ${s.billingAccount}` : ''}`} /></div>;
      // The provider's own usage endpoint outranks the inventory text: show what it reports and what was recorded.
      case 'plan': { const drift = planDrift(s, accounts); return drift ? <Cell main={drift.plan} sub={`reported by the provider · recorded as ${drift.declared}`} /> : s.plan || 'Plan not recorded'; }
      case 'cost': {
        const change = s.conditions?.find(condition => condition.kind === 'price_change');
        const sub = [s.amount !== null ? `per ${s.period === 'year' ? 'year' : s.period === 'month' ? 'month' : 'billing period'}${s.costEvidence === 'estimated' ? ' · estimate' : ''}` : null, s.paymentMethod, s.lastCharge ? `last charged ${date(s.lastCharge.at)}${s.lastCharge.amount !== null && s.lastCharge.currency ? ` · ${money(s.lastCharge.amount, s.lastCharge.currency)}` : ''}` : null].filter(Boolean).join(' · ');
        return <Cell main={<span className="tabular">{money(s.amount, s.currency)}{change ? <> <Pill tone="warn" title={`Charged ${money(change.chargeAmount, change.currency)} on ${date(change.chargeDate)}; recorded price ${money(change.expectedAmount, change.currency)}`}>price {change.changePercent > 0 ? '+' : ''}{change.changePercent}%</Pill></> : null}</span>} sub={sub || null} />;
      }
      case 'renew': return renewalCell(s);
      case 'access': return <AccountBrowserAccess subscription={s}>{s.cancelUrl && !readOnly && view === 'subscriptions' ? <ButtonLink variant="ghost" size="sm" href={s.cancelUrl} target="_blank" rel="noreferrer" aria-label={`Cancel page for ${s.label}`}>Cancel page ↗</ButtonLink> : null}{!readOnly && view === 'subscriptions' ? <Button variant="ghost" size="sm" aria-label={`Edit ${s.label} subscription`} onClick={() => editSubscription(s)}>Edit</Button> : null}{view === 'subscriptions' && onHistory ? <ButtonLink variant="ghost" size="sm" href={historyHref(s.id)} aria-label={`Renewal history of ${s.label} · ${s.plan}`} onClick={event => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return; event.preventDefault(); onHistory(s.id); }}>History</ButtonLink> : null}</AccountBrowserAccess>;
    }
  }

  /** Dunning and charges after cancellation, next to the plan name. Price changes stay in the cost column. */
  function conditionPills(s: ProductSubscription): ReactNode {
    return (s.conditions ?? []).map(condition => condition.kind === 'payment_failed'
      ? <span key="failed"> <Pill tone="bad" title={`Last failed attempt ${date(condition.lastFailureAt)}`}>payment failed {date(condition.since)}</Pill></span>
      : condition.kind === 'charged_while_cancelled'
        ? <span key="cancelled"> <Pill tone="bad" title={`${money(condition.chargeAmount, condition.currency)} on ${date(condition.chargeDate)}`}>charged after cancellation</Pill></span>
        : null);
  }

  function editSubscription(s: ProductSubscription) {
    setSaveError('');
    setDraft(draftOf(s));
  }

  /** Renewal column: a past date is shown as confirmed only when a charge matched it; otherwise it says so. */
  /** The decision in force for the next charge, if one was recorded (Telegram, dashboard or the default Keep). */
  function decisionFor(s: ProductSubscription) {
    const period = s.renewal?.nextRenewsAt ?? s.renewsAt?.slice(0, 10);
    return period ? (data?.decisions?.[s.id] ?? []).filter(decision => decision.period === period && !decision.stale).at(-1) ?? null : null;
  }
  const choiceLabel: Record<string, string> = { keep: 'Keep', downgrade: 'Downgrade', cancel: 'Cancel', move: 'Move workload' };
  const sourceLabel: Record<string, string> = { link: 'from Telegram', dashboard: 'in Zecori', default: 'by default' };
  function renewalCell(s: ProductSubscription): ReactNode {
    const decided = decisionFor(s);
    const cell = renewalDate(s);
    if (!decided) {
      // A Cancel or Downgrade for the previous charge that the plan renewed past: decide again for this one.
      const missed = missedDecision(data?.decisions?.[s.id], s.renewal?.nextRenewsAt ?? s.renewsAt?.slice(0, 10) ?? null);
      return missed ? <>{cell}<span className="t-small"><Pill tone="warn">{choiceLabel[missed.choice]} {date(missed.period)} missed</Pill> {lapseNote(missed)}</span></> : cell;
    }
    return <>{cell}<span className="t-small"><Pill tone={decided.choice === 'keep' ? 'ok' : 'warn'}>{choiceLabel[decided.choice]}</Pill> {sourceLabel[decided.source] ?? ''}{decided.executed ? ` · ${decided.executed.replace(/_/g, ' ')}` : ''}</span></>;
  }
  function renewalDate(s: ProductSubscription): ReactNode {
    const renewal = s.renewal;
    if (renewal?.state === 'scheduled' && renewal.derived) return <Cell main={date(renewal.nextRenewsAt)} sub={`Derived from ${renewal.confirmedBy.length} confirmed charge${renewal.confirmedBy.length === 1 ? '' : 's'}`} />;
    if (renewal?.state === 'not_confirmed') return <Cell main={date(renewal.unconfirmedSince ?? s.renewsAt)} sub={<span className="date-missing">Renewal not confirmed: no matching charge</span>} />;
    if (s.renewsAt) return <Cell main={date(s.renewsAt)} sub={s.renewsAt.slice(0,10) < today ? 'Past renewal; check billing' : 'Renews'} />;
    return s.endsAt ? <Cell main={date(s.endsAt)} sub={s.endsAt.slice(0,10) < today ? 'Recorded end date' : 'Ends'} /> : <Cell main={<span className="date-missing">Date not recorded</span>} sub="Check account billing" />;
  }

  function rankColumn(label: string, groups: OverviewUsageGroup[]) {
    const ranked = [...groups].sort((a,b) => b.tokens-a.tokens); const max = ranked[0]?.tokens || 1;
    const rows = view === 'overview' ? ranked.slice(0,5) : ranked;
    return <div className="rank-col" key={label}>
      <h3 className="t-h3">{label}</h3>
      {rows.map((r,i) => <div className="rank-row" key={r.name}>
        <div className="rank-row__top"><span className="rank-row__name"><span className="rank-row__pos">{String(i+1).padStart(2,'0')}</span>{r.name}</span><strong className="rank-row__tokens">{r.tokenUsageUnknown ? `≥ ${fmtTokens(r.tokens)} (known)` : fmtTokens(r.tokens)}</strong></div>
        <Progress value={r.tokens/max*100} label={`${r.name} share of the largest ${label.toLowerCase()} entry`} />
        <span className="t-small">{r.requests.toLocaleString()} requests · {groupPrice(r)}</span>
      </div>)}
      {!ranked.length ? <p className="t-small">No monthly usage data available yet.</p> : null}
    </div>;
  }

  const hero = view === 'overview' ? buildLimitsHero({ usage: accounts, registry, last24h: data.usage.last24h, now }) : null;
  return <>
    {hero ? <LimitsHero hero={hero} now={now} subscriptions={subscriptions} onView={onView} notes={guardNotes} /> : null}
    {view === 'overview' ? accounts.map(account => {
      const reset = accountResetAdvice(account, accounts, now);
      return reset ? <ResetAdvice key={account.account.key} reset={reset} label={account.account.label} /> : null;
    }) : null}

    {view === 'details' ? <TileGrid>
      <StatTile label="Active subscriptions" value={<>{data.summary.activeSubscriptionCount}{data.summary.subscriptionCountComplete === false ? '+' : ''}</>} note={data.summary.subscriptionCountComplete ? 'Plans and accounts' : 'Some plan statuses need checking'} onClick={() => onView('subscriptions')} />
      <StatTile label="Subscription cost / month" value={`${data.summary.unknownPriceCount && data.summary.knownMonthlyCosts.length ? '≥ ' : ''}${costs}${data.summary.monthlyCostEvidence === 'estimated' ? ' est.' : ''}`} note={data.summary.unknownPriceCount ? `${data.summary.unknownPriceCount} prices still need checking` : data.summary.monthlyCostEvidence === 'estimated' ? 'Includes estimated plan prices' : 'Recurring plan prices'} onClick={() => onView('subscriptions')} />
      <StatTile label={`If paid by API · ${month}`} value={data.usage.tokens === null ? (confirmedSubset && api !== null ? `≥ ${fmtMoney(api)}` : 'Usage unavailable') : api === null ? 'Pricing incomplete' : apiValue} note={confirmedSubset ? `Confirmed subset · ≥ ${fmtTokens(confirmedTokens ?? 0)} tokens; ${data.usage.reconciliation?.status === 'incomplete_usage' ? 'some attempts have incomplete token evidence' : 'unreconciled observations may overlap'}` : data.usage.reconciliation?.status === 'partial' ? 'Unreconciled observations may overlap; see confirmed subtotal' : data.usage.tokens === null ? 'Monthly usage has not been imported' : estimatedApi !== null ? `Verified prices + ~estimated from earlier versions${noPriceModels.length ? `; ${noPriceModels.length} models unpriced` : ''}` : partialApi ? 'Known prices; some models unpriced' : `${fmtTokens(data.usage.tokens)} tokens measured`} onClick={() => onView('usage')} />
      <StatTile label="Next renewal / expiry" value={upcoming[0] ? date(nextDate(upcoming[0]) || upcoming[0].endsAt) : 'Dates need checking'} note={upcoming[0] ? `${upcoming[0].provider} · ${upcoming[0].label}` : 'Open billing beside each plan'} onClick={() => onView('subscriptions')} />
    </TileGrid> : null}

    {view === 'subscriptions' && historyFor && onHistory ? <RenewalHistory subscriptionId={historyFor} subscription={data.subscriptions.find(s => s.id === historyFor)} onClose={() => onHistory(null)} initial={initialHistory} /> : null}
    {view === 'overview' || view === 'subscriptions' ? <Card id="subscriptions" title="Subscriptions" subtitle="What you pay, when it renews, and where to manage it." actions={view === 'overview' ? <Button variant="secondary" size="sm" onClick={() => onView('subscriptions')}>All plans →</Button> : null}>
      <Table className="subs-table" columns={subscriptionColumns} rows={shownSubscriptions} rowKey={s => s.id} renderCell={subscriptionCell} empty="No subscriptions recorded yet." />
      {view === 'overview' && subscriptions.length > 4 ? <p style={{ marginTop: 12 }}><button type="button" className="text-link" onClick={() => onView('subscriptions')}>Show all {subscriptions.length} plan entries →</button></p> : null}
    </Card> : null}

    {view === 'subscriptions' && data.billingEvidenceIncomplete ? <Notice tone="warn" role="status">Billing evidence is incomplete: a card statement or the receipts file could not be read. A failed payment or a charge may be missing below, so “payments in order” is not confirmed until the next complete read.</Notice> : null}
    {view === 'subscriptions' && data.unknownCharges?.length ? <Card id="unknown-charges" title="Unmatched recurring charges" subtitle="Seen in card statements but not linked to any subscription. Not counted anywhere until a merchant rule maps them.">
      <Table className="subs-table" columns={unknownColumns} rows={data.unknownCharges} rowKey={row => `${row.merchant}-${row.date}-${row.amount}`} renderCell={(row, column) =>
        column.key === 'merchant' ? row.merchant : column.key === 'date' ? date(row.date) : column.key === 'amount' ? <span className="tabular">{money(row.amount, row.currency)}</span> : 'Card statement'} />
    </Card> : null}

    {view === 'subscriptions' && metered.length ? <Card id="metered" title="Pay-as-you-go and prepaid" subtitle="No fixed price: not included in the monthly subscription cost. Charges this month come from recorded charges.">
      <Table className="subs-table" columns={meteredColumns} rows={metered} rowKey={s => s.id} renderCell={(s, column) => {
        switch (column.key) {
          case 'sub': return subscriptionCell(s, { key: 'sub', label: '' });
          case 'kind': return s.kind === 'prepaid' ? 'Prepaid balance' : 'Pay as you go';
          case 'spend': return <Cell main={<span className="tabular">{s.monthToDate?.length ? moneyList(s.monthToDate) : 'No charges recorded'}</span>} sub={[s.paymentMethod, s.lastCharge ? `last charged ${date(s.lastCharge.at)}` : null].filter(Boolean).join(' · ') || null} />;
          case 'access': return subscriptionCell(s, { key: 'access', label: '' });
        }
      }} />
    </Card> : null}

    {view === 'usage' ? (() => {
      const clients = [...data.usage.byClient].sort((a, b) => (b.pricedApiEquivalentUsd ?? b.apiEquivalentUsd ?? 0) - (a.pricedApiEquivalentUsd ?? a.apiEquivalentUsd ?? 0));
      const priced = clients.reduce((total, c) => total + (c.apiEquivalentUsd ?? c.pricedApiEquivalentUsd ?? 0), 0);
      const unpricedTokens = noPriceModels.reduce((total, [, tokens]) => total + tokens, 0);
      const estimatedTokens = estimatedModels.reduce((total, [, value]) => total + value.tokens, 0);
      const total = data.usage.tokens === null ? (confirmedSubset && api !== null ? `≥ ${fmtMoney(api)}` : 'Usage unavailable') : api === null ? 'Pricing incomplete' : estimatedApi !== null ? verifiedAmount(api, noPriceModels.length > 0, 'No verified price') : `${partialApi ? '≥ ' : ''}${fmtMoney(api)}`;
      return <Card title="Spending" subtitle={`${month} · API-equivalent at list prices · derived from by-client usage`} actions={<Pill tone="info">new layout</Pill>}>
        <div className="spend">
          <div className="stack stack--tight" style={{ gap: 4 }}>
            <span className="spend__total tabular">{total}</span>
            {estimatedApi !== null ? <span className="t-small"><EstimateBadge amount={estimatedApi} title={estimateTitle} /> for {fmtTokens(estimatedTokens)} tokens at earlier-version prices · not in the verified total</span> : null}
            <span className="t-small">{usageSubtitle}{unpricedTokens ? ` · excludes ${fmtTokens(unpricedTokens)} unpriced tokens` : ''}</span>
          </div>
          {priced > 0 ? <div className="spend__bar" role="img" aria-label="Share of API-equivalent cost by client">{clients.map(c => { const amount = c.apiEquivalentUsd ?? c.pricedApiEquivalentUsd; if (amount === null || amount <= 0) return null; return <div key={c.name} className="spend__seg" style={{ width: `${amount / priced * 100}%`, background: clientIdentity(c.name).color, minWidth: 2 }} />; })}</div> : null}
          <div className="panel-grid panel-grid--wide">{clients.map(c => {
            const identity = clientIdentity(c.name); const amount = c.apiEquivalentUsd ?? c.pricedApiEquivalentUsd;
            return <Panel className="spend-row" key={c.name}>
              <div className="spend-row__top">
                <span className="spend-row__dot" style={{ background: identity.color }} aria-hidden="true" />
                <ProviderIcon provider={identity.provider} size={20} />
                <span className="spend-row__name">{identity.display}</span>
                <span className="mono-faint">{c.requests.toLocaleString()} requests</span>
                <strong className="spend-row__amount">{spendAmount(c, amount)}</strong>
              </div>
              <span className="t-small">{amount === null ? 'excluded from subtotal' : `${priced > 0 ? (amount / priced * 100).toFixed(1) : '0.0'}% of verified cost`} · {c.tokenUsageUnknown ? `≥ ${fmtTokens(c.tokens)} known` : fmtTokens(c.tokens)} tokens · {c.name}</span>
              {c.estimatedApiEquivalentUsd != null ? <span className="t-small"><EstimateBadge amount={c.estimatedApiEquivalentUsd} title={estimateSource(c.name, c.estimatedFrom)} /> not in the verified amount{c.unpricedRequests ? ` · ${c.unpricedRequests.toLocaleString()} requests unpriced` : ''}</span> : null}
            </Panel>;
          })}</div>
          {!clients.length ? <p className="t-small">No monthly usage data available yet.</p> : null}
        </div>
      </Card>;
    })() : null}

    {view === 'overview' || view === 'usage' ? <Card title="Who uses the most?" subtitle={`${month} · ${usageSubtitle}`} actions={view === 'overview' ? <Button variant="secondary" size="sm" onClick={() => onView('usage')}>Usage details →</Button> : null}>
      <div className="stack stack--loose">
        {data.usage.reconciliation?.status === 'incomplete_usage' ? <Notice tone="info" role="status">Token usage is incomplete: some attempts have incomplete token evidence. Rankings show known subtotals; complete token and cost totals remain unknown.</Notice> : null}
        {data.usage.reconciliation?.status === 'partial' ? <Notice tone="info" role="status">Combined usage is unknown: {unreconciledSummary(data.usage.reconciliation)} may overlap with proxy traffic. Rankings below show the confirmed subtotal of {fmtTokens(data.usage.reconciliation.confirmedTokens ?? 0)} tokens and {data.usage.reconciliation.confirmedRequests?.toLocaleString()} requests. No repeated observations are added to that subtotal.</Notice> : null}
        <div className="rank-grid">
          {data.usage.byProject?.length ? rankColumn('By project', data.usage.byProject) : null}
          {rankColumn('By client', data.usage.byClient)}
          {rankColumn('By model', data.usage.byModel)}
          {data.usage.byAccount?.length ? rankColumn('By account', data.usage.byAccount) : null}
        </div>
        {view === 'usage' ? <p className="t-small">Export this month as CSV: {(['project', 'client', 'model', 'account'] as const).map((by, index) => <span key={by}>{index ? ' · ' : ''}<a className="text-link" href={`/api/usage/export?period=month&by=${by}`} download>by {by}</a></span>)} · <a className="text-link" href="/api/usage/export?period=last_24h&by=upstream" download>last 24h by upstream</a>. Rows carry the period and its reconciliation state; models without a verified price leave the API-equivalent column empty, and estimates from earlier-version prices sit in their own estimated_api_equivalent_usd and estimated_from columns.</p> : null}
        {view === 'usage' && (estimatedModels.length || noPriceModels.length) ? <details className="details-panel">
          <summary><span>{estimatedModels.length + noPriceModels.length} models have no verified API price</span>{estimatedModels.length ? <Pill tone="warn">{estimatedModels.length} estimated</Pill> : null}<span className="details-hint">expand</span></summary>
          <p className="t-small">Tokens are included in usage. Their cost is excluded from the {estimatedModels.length ? 'verified' : 'known'} API subtotal.{estimatedModels.length ? ' An estimate uses the list price of an earlier version of the same model family and tier; it is shown separately and is never added to the verified figure.' : ''}</p>
          {estimatedModels.length ? <div className="stack stack--tight"><h3 className="t-small"><strong>Estimated from a previous version · {estimatedModels.length}</strong></h3>
            <div className="unpriced-list">{estimatedModels.map(([name, value]) => <div key={name} title={`estimated from ${value.from} price`}>{name}: {fmtTokens(value.tokens)} tokens · ~{fmtMoney(value.usd)} · estimated from {value.from} price</div>)}</div></div> : null}
          {noPriceModels.length ? <div className="stack stack--tight"><h3 className="t-small"><strong>No API price · {noPriceModels.length}</strong></h3>
            <div className="unpriced-list">{noPriceModels.map(([name, tokens]) => <div key={name}>{name}: {fmtTokens(tokens)} tokens</div>)}</div></div> : null}
        </details> : null}
        {data.usage.observedAt ? <p className="t-small">Usage updated {fmtDate(data.usage.observedAt,'Asia/Jerusalem')}</p> : null}
      </div>
    </Card> : null}

    {view === 'accounts' ? <Card title="Other subscriptions & accounts" subtitle="Live CLIProxyAPI credentials and API observations. Declared accounts without an automatic source are listed below.">
      <div className="stack">
        <div className="panel-grid">
          {shownAccounts.map(account => {
            const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
            const subscription = data.subscriptions.find(plan => normalize(plan.provider) === normalize(account.provider));
            const website = account.websiteUrl || subscription?.manageUrl || subscription?.loginUrl;
            const observed = account.quota.observedAt ? Date.parse(account.quota.observedAt) : NaN;
            const fresh = account.quota.status === 'fresh' && Number.isFinite(observed) && Date.now() - observed <= 600_000;
            return <Panel className="other-account" key={account.id}>
              <div className="identity"><ProviderIcon provider={account.provider} /><Cell main={account.label} sub={account.provider} /></div>
              {account.funds ? <>
                <strong className="other-account__value">{account.funds.accountBalance.usd === null ? 'Account balance unknown' : `${fmtMoney(account.funds.accountBalance.usd)} account balance`}</strong>
                <small>Account usage: {account.funds.accountSpentUsd === null ? 'unknown' : `$${account.funds.accountSpentUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`}</small>
                <small>This key usage: {account.funds.keyUsage.usd === null ? 'unknown' : `$${account.funds.keyUsage.usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`} · {account.funds.keyLimitKnown ? account.funds.keyLimitUsd === null ? 'No key cap' : `Key cap ${fmtMoney(account.funds.keyLimitUsd)}` : 'Key cap unknown'}</small>
                <small>Credits source: {account.funds.accountBalance.freshness.status} · Key source: {account.funds.keyUsage.freshness.status}</small>
                {account.funds.accountBalance.freshness.observedAt ? <small>Observed {fmtDate(account.funds.accountBalance.freshness.observedAt, 'Asia/Jerusalem')}</small> : null}
                <small>API observations · no browser sign-in needed. Model availability is not tested.</small>
              </> : account.proxyCredential && account.quota.status === 'unknown' ? <>
                <strong className="other-account__value">CLIProxyAPI · {account.proxyCredential.status}</strong>
                <small>{account.proxyCredential.successToday} ok · {account.proxyCredential.failedToday} failed today{account.proxyCredential.email ? ` · ${account.proxyCredential.email}` : ''}</small>
                <small>No quota API for this provider; the proxy's request outcomes are the availability evidence.</small>
                {account.proxyCredential.observedAt ? <small>Observed {fmtDate(account.proxyCredential.observedAt, 'Asia/Jerusalem')}</small> : null}
              </> : <><strong className="other-account__value">{fresh && account.quota.remaining !== null ? account.quota.remaining === 0 ? 'Exhausted' : `${account.quota.remaining}${account.quota.unit === 'percent' ? '%' : ''} left` : 'Quota unknown'}</strong><small>{account.quota.status === 'error' ? 'Automatic source failed; other sources continue' : account.quota.status === 'stale' ? 'Source observation is stale' : fresh ? 'Recent provider observation' : 'No current automatic quota observation'}</small></>}
              <small>{account.funds ? account.proxyConfigured ? 'CLIProxyAPI account linked' : 'CLIProxyAPI account association not observed' : account.proxyCredential ? account.proxyCredential.kind === 'oauth' ? 'CLIProxyAPI OAuth credential' : 'CLIProxyAPI upstream API key' : 'Direct account · not a CLIProxyAPI credential'}</small>
              {Number.isFinite(observed) ? <small>Observed {fmtDate(account.quota.observedAt!,'Asia/Jerusalem')}</small> : null}
              {account.operatorNote ? <small>Operator note: {account.operatorNote}</small> : null}
              {website ? <div><ButtonLink variant="ghost" size="sm" href={website} target="_blank" rel="noreferrer" title="Provider website in your current browser; verify the signed-in account">Provider website ↗</ButtonLink></div> : null}
            </Panel>;
          })}
        </div>
        {!shownAccounts.length ? <p className="t-small">Account inventory has not supplied additional accounts yet.</p> : null}
        {view === 'accounts' && declaredOnly.length ? <div className="stack stack--tight"><h3 className="t-h3">Declared, no automatic source · {declaredOnly.length}</h3><ul className="declared">{declaredOnly.map(account => <li key={account.id}><ProviderIcon provider={account.provider} /><Cell main={account.label} sub={`${account.provider}${account.billingMode !== 'unknown' ? ` · ${account.billingMode}` : ''}${account.operatorNote ? ` · ${account.operatorNote}` : ''}`} />{account.websiteUrl ? <ButtonLink variant="ghost" size="sm" href={account.websiteUrl} target="_blank" rel="noreferrer">Website ↗</ButtonLink> : null}</li>)}</ul></div> : null}
      </div>
    </Card> : null}

    <Dialog open={!readOnly && !!draft} title={draft ? `Edit ${draft.label}` : ''} titleId="subscription-editor-title" description="Record the price and dates shown in your billing settings. This does not change the provider subscription." onClose={() => setDraft(null)} busy={saving}>
      {!readOnly && draft ? <form onSubmit={saveSubscription}>
        <div className="dialog-grid">
          <Input label="Price" type="number" min="0" step="any" value={draft.amount} placeholder="Unknown" onChange={event => setDraft({ ...draft, amount: event.target.value })} />
          <Input label="Currency" required pattern="[A-Z]{3}" maxLength={3} value={draft.currency} onChange={event => setDraft({ ...draft, currency: event.target.value.toUpperCase() })} />
          <Select label="Billing period" value={draft.period} onChange={event => setDraft({ ...draft, period: event.target.value as SubscriptionDraft['period'] })} options={[{ value: 'month', label: 'Monthly' }, { value: 'year', label: 'Yearly' }, { value: 'unknown', label: 'Unknown' }]} />
          <Select label="Status" value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value })} options={statusOptions} />
          <Select label="Category" value={draft.category} onChange={event => setDraft({ ...draft, category: event.target.value as SubscriptionDraft['category'] })} options={[{ value: 'ai', label: 'AI' }, { value: 'infrastructure', label: 'Infrastructure' }]} />
          <Select label="Billing kind" value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value as SubscriptionDraft['kind'] })} options={[{ value: 'subscription', label: 'Fixed subscription' }, { value: 'payg', label: 'Pay as you go' }, { value: 'prepaid', label: 'Prepaid balance' }]} />
          <Input label="Payment method" maxLength={80} value={draft.paymentMethod} placeholder="e.g. Visa 1234 (last four digits only)" onChange={event => setDraft({ ...draft, paymentMethod: event.target.value })} />
          <Input label="Billing account" maxLength={200} value={draft.billingAccount} placeholder="Login the provider bills" onChange={event => setDraft({ ...draft, billingAccount: event.target.value })} />
          <Input label="Cancel page" type="url" maxLength={500} value={draft.cancelUrl} placeholder="https://" onChange={event => setDraft({ ...draft, cancelUrl: event.target.value })} />
          <Input label="Renewal date" type="date" value={draft.renewsAt} onChange={event => setDraft({ ...draft, renewsAt: event.target.value })} />
          <Input label="End date" type="date" value={draft.endsAt} onChange={event => setDraft({ ...draft, endsAt: event.target.value })} />
        </div>
        {(() => {
          const current = data?.subscriptions.find(value => value.id === draft.id);
          // Only the charge ahead can be decided (the API refuses any other date).
          const period = current?.renewal?.state === 'scheduled' ? current.renewal.nextRenewsAt : null;
          const anchor = current?.anchor;
          if (!current?.stableId || current.kind !== 'subscription' || !period || !anchor) return null;
          // Any unsaved change (price, period, status, account, dates), or a form left behind by a change saved elsewhere:
          // a decision is recorded against the saved subscription, so it would not be about what the form shows.
          if (formDiffers(draft, current)) return <div className="stack stack--tight" style={{ marginTop: 12 }}><p className="t-small">The form differs from the saved subscription. Save it, or reset the form to the saved values, then decide for the next charge.</p>
            <div><Button variant="secondary" size="sm" disabled={saving} onClick={() => setDraft(draftOf(current))}>Reset form</Button></div></div>;
          return <div className="stack stack--tight" style={{ marginTop: 12 }}><p className="t-small">Decision for the charge on {date(period)}{decisionFor(current) ? ` · now ${choiceLabel[decisionFor(current)!.choice]}` : ''}:</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>{(['keep', 'downgrade', 'cancel', 'move'] as const).map(choice =>
              <Button key={choice} variant="secondary" size="sm" disabled={saving} onClick={() => decide(current.id, period, anchor, choice)}>{choiceLabel[choice]}</Button>)}</div></div>;
        })()}
        {(() => {
          // Decision history, kept whole (append-only): a decision about an earlier date stays listed after the date moved.
          const history = (data?.decisions?.[draft.id] ?? []).slice(-6).reverse();
          return history.length ? <div className="stack stack--tight" style={{ marginTop: 12 }}><p className="t-small">Decision history</p><ul className="t-small">{history.map(item =>
            <li key={`${item.period}-${item.at}`}>{date(item.period)}: {choiceLabel[item.choice]} {sourceLabel[item.source] ?? ''}{item.executed ? ` · ${item.executed.replace(/_/g, ' ')}` : ''}{item.stale ? ' · outdated (the subscription was edited since)' : ''}{item.lapse ? ` · ${lapseNote(item)}` : ''}</li>)}</ul>
            {onHistory ? <div><button type="button" className="text-link" onClick={() => { const id = draft.id; setDraft(null); onHistory(id); }}>Full renewal history →</button></div> : null}</div> : null;
        })()}
        {saveError ? <p role="alert" className="bf-hint bf-hint--error" style={{ marginTop: 10 }}>{saveError}</p> : null}
        <div className="bf-dialog__footer"><Button variant="secondary" disabled={saving} onClick={() => setDraft(null)}>Cancel</Button><Button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save subscription'}</Button></div>
      </form> : null}
    </Dialog>
  </>;
}
