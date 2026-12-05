'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { HistoryEntry } from '@/lib/decisions';
import type { ProductSubscription } from '@/lib/overview';
import { fmtDate } from './format';
import { Button, Card, Cell, Notice, Table, type Column } from './ui';

/** The subscription whose renewal history is open (`?view=subscriptions&sub=<id>`): a stable address for one history. */
export const historyFromLocation = (search: string): string | null => {
  const params = new URLSearchParams(search);
  const sub = params.get('sub');
  return params.get('view') === 'subscriptions' && sub && sub.length <= 200 ? sub : null;
};

const choiceLabel: Record<string, string> = { keep: 'Keep', downgrade: 'Downgrade', cancel: 'Cancel', move: 'Move workload' };
const day = (value: string) => Number.isFinite(Date.parse(value))
  ? new Date(`${value}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : value;

/** What happened, in words: one line per `renewal_events` row. */
export function historyEvent(entry: HistoryEntry): { main: string; sub: string | null } {
  const decided = entry.decisionChoice ? ` (${choiceLabel[entry.decisionChoice]})` : '';
  switch (entry.kind) {
    case 'card_sent': return { main: 'Decision card sent', sub: 'Telegram' };
    case 'card_delivered': return { main: entry.deliveryUnknown ? 'Card delivery unknown' : 'Card delivered', sub: entry.deliveryUnknown ? 'The send timed out; it may not have arrived' : 'Telegram' };
    case 'reminder_sent': return { main: 'Reminder sent', sub: 'Telegram, one day before the charge' };
    case 'reminder_delivered': return { main: entry.deliveryUnknown ? 'Reminder delivery unknown' : 'Reminder delivered', sub: entry.deliveryUnknown ? 'The send timed out; it may not have arrived' : 'Telegram' };
    case 'resend': return { main: 'Message sent again', sub: entry.attempt ? `Attempt ${entry.attempt}` : null };
    case 'acknowledged': return { main: 'Telegram message updated', sub: `Shows the decision${decided}` };
    case 'execution': {
      const sub = entry.decisionChoice ? `For ${choiceLabel[entry.decisionChoice]}` : null;
      if (entry.state === 'started') return { main: 'Execution started', sub };
      if (entry.state === 'task_created') return { main: 'Task created for an agent', sub };
      if (entry.state === 'pool_disabled') return { main: `Pool ${entry.pool ?? 'unknown'} disabled`, sub };
      if (entry.state === 'done') return { main: `Done${entry.result ? `: ${entry.result.replace(/_/g, ' ')}` : ''}`, sub };
      return { main: 'Execution report', sub };
    }
    case 'decision': {
      const choice = entry.choice ? choiceLabel[entry.choice] : 'Decision';
      const who = entry.source === 'default' ? `By default${entry.reason ? `: ${entry.reason.toLowerCase()}` : ''}`
        : entry.source === 'link' ? 'From the Telegram card' : entry.source === 'dashboard' ? `In Zecori${entry.actor ? ` by ${entry.actor}` : ''}` : entry.source;
      const targets = [entry.targetPlan ? `target plan ${entry.targetPlan}` : null, entry.targetPools.length ? `target pool${entry.targetPools.length === 1 ? '' : 's'} ${entry.targetPools.join(', ')}` : null].filter(Boolean).join(' · ');
      return { main: `Decision: ${choice}`, sub: [who, targets].filter(Boolean).join(' · ') };
    }
  }
}

const columns: Column<'at' | 'period' | 'event'>[] = [{ key: 'at', label: 'When' }, { key: 'period', label: 'Charge date' }, { key: 'event', label: 'Event' }];

/**
 * Read-only renewal history of one subscription, newest first: the Telegram cards and reminders, their deliveries, every
 * decision (a person's or the default Keep) and what the executor reported. Opened from the Subscriptions list at
 * `?view=subscriptions&sub=<id>`; owners and viewers read the same list. Nothing here records a decision.
 */
export function RenewalHistory({ subscriptionId, subscription, onClose, initial }: { subscriptionId: string; subscription?: ProductSubscription; onClose: () => void; initial?: HistoryEntry[] }) {
  const [state, setState] = useState<{ id: string; entries: HistoryEntry[] | null; error: string; available: boolean }>({ id: subscriptionId, entries: initial ?? null, error: '', available: true });
  useEffect(() => {
    if (initial) return;
    let live = true;
    setState({ id: subscriptionId, entries: null, error: '', available: true });
    fetch(`/api/renewals?${new URLSearchParams({ subscription: subscriptionId }).toString()}`, { cache: 'no-store' })
      .then(async response => {
        const body = await response.json().catch(() => ({})) as { history?: HistoryEntry[]; available?: boolean; error?: string };
        if (!response.ok || !Array.isArray(body.history)) throw new Error(body.error || 'Renewal history is unavailable.');
        if (live) setState({ id: subscriptionId, entries: body.history, error: '', available: body.available !== false });
      })
      .catch((cause: unknown) => { if (live) setState({ id: subscriptionId, entries: null, error: cause instanceof Error ? cause.message : 'Renewal history is unavailable.', available: true }); });
    return () => { live = false; };
  }, [subscriptionId, initial]);

  const label = subscription ? `${subscription.label} · ${subscription.plan}` : subscriptionId;
  const entries = state.id === subscriptionId ? state.entries : null;
  const cell = (entry: HistoryEntry, column: Column<'at' | 'period' | 'event'>): ReactNode => {
    if (column.key === 'at') return <span className="tabular">{fmtDate(entry.at)}</span>;
    if (column.key === 'period') return <span className="tabular">{day(entry.period)}</span>;
    const text = historyEvent(entry);
    return <Cell main={text.main} sub={text.sub} />;
  };
  return <Card id="renewal-history" title={`Renewal history · ${label}`}
    subtitle={`${subscription ? `${subscription.provider} · ` : ''}Cards, decisions and what was done about them, newest first. Read-only.`}
    actions={<Button variant="secondary" size="sm" onClick={onClose}>Close history</Button>}>
    {!subscription ? <Notice tone="info" role="status">This subscription is not in the current list. Its recorded history is shown as stored.</Notice> : null}
    {state.error ? <Notice tone="warn" role="alert">{state.error}</Notice>
      : !state.available ? <p className="t-small">Renewal history needs the database; none is configured.</p>
      : entries === null ? <p className="t-small">Loading renewal history…</p>
      : <Table className="history-table" columns={columns} rows={entries} rowKey={entry => entry.id} renderCell={cell} caption={`Renewal history of ${label}`}
        empty="No renewal cards or decisions recorded for this subscription yet." />}
  </Card>;
}
