'use client';

import type { ReactNode } from 'react';
import type { HeroActivity, HeroFallback, HeroWindow, LimitsHero as LimitsHeroData, LimitsHeroCard } from '@/lib/limits-hero';
import { computeQuotaPace, formatPaceCompact, formatPaceDetail } from '@/lib/quota-pace';
import { webQuotaHost, type ProxyAuthEvidence } from '@/lib/usage';
import type { ProductSubscription } from '@/lib/overview';
import { countdown, fmtDate, fmtMoney, refillLabel } from './format';
import { ProviderIcon } from './ProviderIcon';
import { AccountBrowserAccess } from './AccountBrowserAccess';
import { Button, ButtonLink, Card, Pill, Progress } from './ui';
import { creditDrainSentence, creditDrainSummary, spendingCredits } from '@/lib/codex-credits';

const TZ = 'Asia/Jerusalem';
const pct = (value: number | null) => value === null ? 'n/a' : `${Number(value.toFixed(1))}%`;
function remainingText(window: HeroWindow): string {
  if (window.exhausted) return 'Exhausted';
  if (window.unit === 'requests') return window.remaining === null ? 'n/a' : `${window.remaining.toLocaleString()} requests`;
  return pct(window.remainingPercent);
}
/** A window carried over from an earlier observation says when it was seen; the rest share the card's observation time. */
function asOf(window: HeroWindow): string {
  if (!window.observedAt || !Number.isFinite(Date.parse(window.observedAt))) return '';
  return ` · as of ${new Date(window.observedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: TZ })}`;
}
function ResetChip({ reset, now }: { reset: string | null; now: number }) {
  const text = refillLabel(reset, now);
  return text ? <span className="hero-chip" title={`Resets ${fmtDate(reset, TZ)}`}>↻ {text}</span> : <span className="hero-chip">refill time unknown</span>;
}
function PaceChip({ window, now }: { window: HeroWindow; now: number }) {
  const pace = computeQuotaPace({ remainingPercent: window.remainingPercent, resetsAt: window.resetsAt, windowSeconds: window.windowSeconds, now });
  if (!pace) return null;
  return <span className={`hero-chip hero-chip--pace-${pace.status}`} title={formatPaceDetail(pace)}>{formatPaceCompact(pace)} pace</span>;
}
function activityText(activity: HeroActivity | null, recencyKnown: boolean, now: number): string {
  if (!recencyKnown) return 'Traffic for the last 24h is not available yet';
  if (!activity || !activity.requests) return 'No proxy requests in the last 24h';
  const parts = [`${activity.ok.toLocaleString()} ok`];
  if (activity.rateLimited) parts.push(`${activity.rateLimited.toLocaleString()} rate-limited`);
  if (activity.failed) parts.push(`${activity.failed.toLocaleString()} failed`);
  const last = activity.lastRequestAt ? ` · last request ${countdown(activity.lastRequestAt, now)}` : '';
  return `${parts.join(' · ')} · 24h${last}`;
}
const stateLabel: Record<'error' | 'stale' | 'unknown', string> = { error: 'Source error', stale: 'Stale observation', unknown: 'Quota unknown' };
const fallbackSource = (kind: HeroFallback['kind'], provider: string): string => kind === 'web' ? `signed-in ${webQuotaHost(provider)} session`
  : kind === 'proxy_headers' ? "quota read by the proxy from the account's own traffic" : 'last successful observation';
/** Our own direct check failing does not change the number on the card (it comes from the fallback), so it is a tooltip, not a badge. */
function fallbackNote(fallback: HeroFallback, provider: string): string {
  return `${fallback.status === 429 ? 'Check rate-limited' : 'Check failed'}: ${fallback.error}. Showing the ${fallbackSource(fallback.kind, provider)}.`;
}
/** Only a proxy re-login fixes this; the account browser is a separate website login. */
function ProxyAuthPill({ proxyAuth }: { proxyAuth: ProxyAuthEvidence }) {
  return <Pill tone="bad" title={`${proxyAuth.message}. Re-login the proxy credential; opening the account browser does not fix it.`}>Proxy OAuth expired</Pill>;
}

function HeroCard({ card, now, recencyKnown, subscriptions, notes = [] }: { card: LimitsHeroCard; now: number; recencyKnown: boolean; subscriptions: ProductSubscription[]; notes?: string[] }) {
  if (card.kind === 'outcomes') {
    const { activity } = card;
    return <article className={`bf-card hero-card hero-card--muted${card.tone ? ` hero-card--${card.tone}` : ''}`} aria-label={`${card.label} · request outcomes`}>
      <div className="hero-card__head"><ProviderIcon provider={card.provider} size={24} /><div className="hero-card__id"><span className="hero-card__label">{card.label}</span><span className="hero-card__email">{card.email || card.provider}</span></div><Pill tone={card.tone === 'warn' ? 'warn' : 'idle'} title="This provider has no quota API; the proxy's request outcomes are the only availability evidence.">{card.tone === 'warn' ? 'Rate limited' : 'No quota API'}</Pill></div>
      <div className="hero-outcomes" role="group" aria-label="Request outcomes in the last 24h">
        <span><strong>{activity.ok.toLocaleString()}</strong>ok</span>
        <span className={activity.rateLimited ? 'hero-outcomes__warn' : undefined}><strong>{activity.rateLimited.toLocaleString()}</strong>rate-limited</span>
        <span><strong>{activity.failed.toLocaleString()}</strong>failed</span>
      </div>
      <div className="hero-card__foot">
        <span className="t-small">{card.balanceUsd !== null ? `${fmtMoney(card.balanceUsd)} account balance · ` : ''}{activity.lastRequestAt ? `last request ${countdown(activity.lastRequestAt, now)}` : 'last request time unknown'}{card.credentialStatus ? ` · CLIProxyAPI ${card.credentialStatus}` : ''}</span>
        {card.websiteUrl ? <ButtonLink variant="ghost" size="sm" href={card.websiteUrl} target="_blank" rel="noreferrer">Provider website ↗</ButtonLink> : null}
      </div>
    </article>;
  }
  const subscription = subscriptions.find((plan) => plan.accountKeys.includes(card.account.key));
  const access = subscription ? <AccountBrowserAccess subscription={subscription} showEntranceLink={false} /> : <AccountBrowserAccess account={card.account} showEntranceLink={false} />;
  const head = (badge: ReactNode) => <div className="hero-card__head"><ProviderIcon provider={card.account.provider} size={24} /><div className="hero-card__id"><span className="hero-card__label">{card.account.label}</span><span className="hero-card__email">{card.account.email || 'Email not recorded'}</span></div>{badge}</div>;
  if (card.kind === 'error') {
    return <article className={`bf-card hero-card hero-card--${card.state === 'error' ? 'bad' : 'warn'}`} aria-label={`${card.account.label} · ${stateLabel[card.state]}`}>
      {head(<>{card.proxyAuth ? <ProxyAuthPill proxyAuth={card.proxyAuth} /> : null}<Pill tone={card.state === 'error' ? 'bad' : 'warn'}>{stateLabel[card.state]}</Pill></>)}
      <div className="hero-card__body"><div className="hero-card__main"><span className="hero-card__window">{card.lastKnown ? card.lastKnown.label : 'Remaining allowance'}</span>
        <div className="hero-card__value">{card.lastKnown ? <><span className="hero-card__num tabular">{remainingText(card.lastKnown)}</span><span className="t-small">last known</span></> : <span className="hero-card__num">Unknown</span>}</div>
        <span className="t-small">{card.proxyAuth ? 'Proxy OAuth expired — re-login proxy. ' : ''}{card.message}{card.status ? ` HTTP ${card.status}.` : ''}</span></div></div>
      <div className="hero-card__foot"><span className="t-small">{activityText(card.activity, recencyKnown, now)}{Number.isFinite(Date.parse(card.observedAt)) ? ` · observed ${fmtDate(card.observedAt, TZ)}` : ''}</span>{access}</div>
    </article>;
  }
  const others = card.windows.filter((window) => window !== card.limiting);
  const tooltip = [...(card.fallback ? [fallbackNote(card.fallback, card.account.provider)] : []), ...notes].join('\n') || undefined;
  const drain = card.creditDrain;
  const badge = drain ? <Pill tone={spendingCredits(drain) ? 'bad' : 'warn'} title={creditDrainSentence(drain)}>Paying from credits</Pill>
    : card.limiting.exhausted ? <Pill tone="bad">Limit reached</Pill> : card.tone === 'warn' ? <Pill tone="warn">Running low</Pill> : null;
  return <article className={`bf-card hero-card${card.tone ? ` hero-card--${card.tone}` : ''}`} aria-label={`${card.account.label} · ${remainingText(card.limiting)} left · ${card.limiting.label}`}>
    {head(<>{badge}{card.proxyAuth ? <ProxyAuthPill proxyAuth={card.proxyAuth} /> : null}{card.lastKnown ? <Pill tone="warn" title={`Observed ${fmtDate(card.observedAt, TZ)}; no newer observation from any source.`}>Last known</Pill> : null}</>)}
    <div className="hero-card__body">
      <div className="hero-card__main">
        <span className="hero-card__window" title="The window currently constraining this account">{card.limiting.label}{asOf(card.limiting)}</span>
        <div className="hero-card__value" title={tooltip}><span className="hero-card__num tabular">{remainingText(card.limiting)}</span>{card.limiting.exhausted ? null : <span className="t-small">left</span>}</div>
        <div className="hero-chips">
          <ResetChip reset={card.limiting.resetsAt} now={now} />
          <PaceChip window={card.limiting} now={now} />
        </div>
      </div>
      {others.length ? <ul className="hero-windows" aria-label="Other limit windows">{others.map((window) => {
        const pace = computeQuotaPace({ remainingPercent: window.remainingPercent, resetsAt: window.resetsAt, windowSeconds: window.windowSeconds, now });
        return <li className={`hero-window${window.tone ? ` hero-window--${window.tone}` : ''}`} key={window.label}>
          <span className="hero-window__label">{window.label}</span>
          <span className="hero-window__value">{remainingText(window)}{window.exhausted || window.unit === 'requests' ? '' : ' left'}</span>
          <Progress value={window.remainingPercent ?? 0} tone={window.tone} label={`${window.label} remaining`} />
          <span className="hero-window__reset" title={pace ? formatPaceDetail(pace) : undefined}>{refillLabel(window.resetsAt, now) ? `↻ ${refillLabel(window.resetsAt, now)}` : 'refill time unknown'}{pace ? ` · ${formatPaceCompact(pace)}` : ''}{asOf(window)}</span>
        </li>;
      })}</ul> : null}
      {drain ? <span className="t-small hero-card__note">{creditDrainSummary(drain)}</span> : null}
    </div>
    <div className="hero-card__foot"><span className="t-small">{activityText(card.activity, recencyKnown, now)}{card.fallback ? ` · ${fallbackSource(card.fallback.kind, card.account.provider)}` : ''}{card.fallback || card.lastKnown ? ` · observed ${fmtDate(card.observedAt, TZ)}` : ''}{card.proxyAuth ? ' · Proxy OAuth expired — re-login proxy' : ''}</span>{access}</div>
  </article>;
}

export function LimitsHero({ hero, now, subscriptions, onView, notes = {} }: { hero: LimitsHeroData; now: number; subscriptions: ProductSubscription[]; onView: (view: 'accounts') => void; notes?: Record<string, string[]> }) {
  const refreshed = hero.refreshedAt && Number.isFinite(Date.parse(hero.refreshedAt)) ? new Date(hero.refreshedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: TZ }) : null;
  return <Card id="limits-now" title="Limits now" subtitle={`Accounts used in the last ${hero.windowHours}h${refreshed ? ` · refreshed ${refreshed}` : ''}`} actions={<Button variant="secondary" size="sm" onClick={() => onView('accounts')}>Accounts &amp; sign-in →</Button>} aria-label="Limits now">
    {hero.loading ? <p className="hero-empty">Loading account quotas…</p>
      : hero.cards.length ? <div className="hero-grid">{hero.cards.map((card) => <HeroCard key={card.id} card={card} now={now} recencyKnown={hero.recencyKnown} subscriptions={subscriptions} notes={card.kind === 'outcomes' ? [] : notes[card.account.key] ?? []} />)}</div>
      : <p className="hero-empty">{hero.pending ? `Waiting for the first quota observation of ${hero.pending} account${hero.pending === 1 ? '' : 's'}…` : hero.recencyKnown ? 'No account with a quota source was used in the last 24h and none is running low.' : 'No quota observations yet.'}</p>}
  </Card>;
}
