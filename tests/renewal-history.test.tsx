import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProductOverviewPanel, historyHref } from '../src/components/ProductOverviewPanel';
import { DashboardReadOnly } from '../src/components/DashboardAccess';
import { historyEvent, historyFromLocation } from '../src/components/RenewalHistory';
import { buildProductOverview } from '../src/lib/overview';
import type { HistoryEntry } from '../src/lib/decisions';
import type { AppConfig } from '../src/lib/config';

const config = { server: { timezone: 'UTC' }, subscriptions: [] } as unknown as AppConfig;
const data = buildProductOverview(config, { subscriptions: [
  { id: 'pro-a', provider: 'Fixture AI', plan: 'Pro', status: 'active', amount: 200, currency: 'USD', period: 'month', renews_at: '2026-12-07' },
  { id: 'pro-b', provider: 'Fixture Code', plan: 'Plus', status: 'active', amount: 20, currency: 'USD', period: 'month', renews_at: '2026-12-09' },
] }, '2026-12', {}, { routing: false }, { today: '2026-12-02' });
const entry = (value: Partial<HistoryEntry>): HistoryEntry => ({ id: `id-${Math.random()}`, at: '2026-12-02T08:00:00Z', period: '2026-12-07', kind: 'card_sent', choice: null,
  source: 'collector', actor: 'collector', targetPlan: null, targetPools: [], state: null, result: null, pool: null, attempt: null, deliveryUnknown: false, reason: null, decisionChoice: null, ...value });
const history: HistoryEntry[] = [
  entry({ kind: 'execution', source: 'executor', state: 'done', result: 'cancelled', decisionChoice: 'cancel', at: '2026-12-04T09:00:00Z' }),
  entry({ kind: 'decision', choice: 'cancel', source: 'dashboard', actor: 'owner@example.test', at: '2026-12-03T09:00:00Z' }),
  entry({ kind: 'card_delivered', at: '2026-12-02T08:01:00Z' }),
  entry({ kind: 'card_sent' }),
  entry({ period: '2026-11-07', kind: 'decision', choice: 'keep', source: 'default', actor: 'zecori', reason: 'No answer by the charge date', at: '2026-11-08T00:00:00Z' }),
];
const render = (readOnly: boolean, historyFor: string | null) => renderToStaticMarkup(<DashboardReadOnly.Provider value={readOnly}>
  <ProductOverviewPanel data={data} accounts={[]} view="subscriptions" onView={() => {}} historyFor={historyFor} onHistory={() => {}} initialHistory={history} />
</DashboardReadOnly.Provider>);

describe('renewal history on the Subscriptions view', () => {
  it('links every subscription row to its history at a stable address, for owners and viewers', () => {
    for (const readOnly of [false, true]) {
      const html = render(readOnly, null);
      expect(html).toContain(`href="?view=subscriptions&amp;sub=pro-a"`);
      expect(html).toContain(`href="?view=subscriptions&amp;sub=pro-b"`);
      expect(html).toContain('aria-label="Renewal history of Fixture AI · Pro"');
      expect(html).not.toContain('Renewal history · ');
      // Viewers read the history but never get the editor that records decisions.
      expect(html.includes('aria-label="Edit ')).toBe(!readOnly);
    }
  });
  it('shows the opened history newest first, read-only, with who decided and what was done', () => {
    for (const readOnly of [false, true]) {
      const html = render(readOnly, 'pro-a');
      expect(html).toContain('id="renewal-history"');
      expect(html).toContain('Renewal history · Fixture AI · Pro');
      const order = ['Done: cancelled', 'Decision: Cancel', 'Card delivered', 'Decision card sent', 'Decision: Keep'].map(text => html.indexOf(text));
      expect(order.every(index => index >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(html).toContain('In Zecori by owner@example.test');
      expect(html).toContain('By default: no answer by the charge date');
      const card = html.slice(html.indexOf('id="renewal-history"'), html.indexOf('id="subscriptions"'));
      // The history card itself offers no decision buttons.
      for (const choice of ['>Keep<', '>Downgrade<', '>Cancel<', '>Move workload<']) expect(card).not.toContain(choice);
    }
  });
});

describe('renewal history deep links', () => {
  it('builds Subscriptions deep links with fixed param order and encoding', () => {
    expect(historyHref('pro-a')).toBe('?view=subscriptions&sub=pro-a');
    expect(historyHref('a b/c')).toBe('?view=subscriptions&sub=a+b%2Fc');
    expect(historyHref('')).toBe('?view=subscriptions&sub=');
  });

  it('round-trips subscription id from href through location parsing', () => {
    for (const id of ['pro-a', 'annual-plan', 'a b/c', 'tool+api']) {
      const href = historyHref(id);
      expect(historyFromLocation(href)).toBe(id);
      expect(historyFromLocation(href.slice(1))).toBe(id);
    }
  });

  it('parses sub only on the Subscriptions view and rejects oversize ids', () => {
    expect(historyFromLocation('?view=subscriptions&sub=pro-a')).toBe('pro-a');
    expect(historyFromLocation('?view=usage&sub=pro-a')).toBeNull();
    expect(historyFromLocation('?view=subscriptions')).toBeNull();
    expect(historyFromLocation('?view=subscriptions&sub=')).toBeNull();
    expect(historyFromLocation(`?view=subscriptions&sub=${'x'.repeat(200)}`)).toBe('x'.repeat(200));
    expect(historyFromLocation(`?view=subscriptions&sub=${'x'.repeat(201)}`)).toBeNull();
  });
});

describe('historyEvent labels', () => {
  it('describes card and reminder delivery rows', () => {
    expect(historyEvent(entry({ kind: 'card_sent' }))).toEqual({ main: 'Decision card sent', sub: 'Telegram' });
    expect(historyEvent(entry({ kind: 'card_delivered' }))).toEqual({ main: 'Card delivered', sub: 'Telegram' });
    expect(historyEvent(entry({ kind: 'card_delivered', deliveryUnknown: true }))).toEqual({
      main: 'Card delivery unknown',
      sub: 'The send timed out; it may not have arrived',
    });
    expect(historyEvent(entry({ kind: 'reminder_sent' }))).toEqual({ main: 'Reminder sent', sub: 'Telegram, one day before the charge' });
    expect(historyEvent(entry({ kind: 'reminder_delivered' }))).toEqual({ main: 'Reminder delivered', sub: 'Telegram' });
    expect(historyEvent(entry({ kind: 'reminder_delivered', deliveryUnknown: true })).main).toBe('Reminder delivery unknown');
  });

  it('describes resends, acknowledgements and execution reports', () => {
    expect(historyEvent(entry({ kind: 'resend', attempt: 2 }))).toEqual({ main: 'Message sent again', sub: 'Attempt 2' });
    expect(historyEvent(entry({ kind: 'resend' }))).toEqual({ main: 'Message sent again', sub: null });
    expect(historyEvent(entry({ kind: 'acknowledged', decisionChoice: 'keep' }))).toEqual({
      main: 'Telegram message updated',
      sub: 'Shows the decision (Keep)',
    });
    expect(historyEvent(entry({ kind: 'execution', state: 'started', decisionChoice: 'cancel' }))).toEqual({
      main: 'Execution started',
      sub: 'For Cancel',
    });
    expect(historyEvent(entry({ kind: 'execution', state: 'task_created' }))).toEqual({ main: 'Task created for an agent', sub: null });
    expect(historyEvent(entry({ kind: 'execution', state: 'pool_disabled', pool: 'pool-a', decisionChoice: 'move' }))).toEqual({
      main: 'Pool pool-a disabled',
      sub: 'For Move workload',
    });
    expect(historyEvent(entry({ kind: 'execution', state: 'done', result: 'cancelled', decisionChoice: 'cancel' }))).toEqual({
      main: 'Done: cancelled',
      sub: 'For Cancel',
    });
    expect(historyEvent(entry({ kind: 'execution', state: 'other' }))).toEqual({ main: 'Execution report', sub: null });
  });

  it('describes decisions with source, actor and targets', () => {
    expect(historyEvent(entry({ kind: 'decision', choice: 'keep', source: 'dashboard', actor: 'owner@example.test' }))).toEqual({
      main: 'Decision: Keep',
      sub: 'In Zecori by owner@example.test',
    });
    expect(historyEvent(entry({ kind: 'decision', choice: 'downgrade', source: 'link', targetPlan: 'Plus' }))).toEqual({
      main: 'Decision: Downgrade',
      sub: 'From the Telegram card · target plan Plus',
    });
    expect(historyEvent(entry({
      kind: 'decision',
      choice: 'move',
      source: 'default',
      actor: 'zecori',
      reason: 'No answer by the charge date',
    }))).toEqual({
      main: 'Decision: Move workload',
      sub: 'By default: no answer by the charge date',
    });
    expect(historyEvent(entry({ kind: 'decision', choice: 'keep', source: 'link' }))).toEqual({
      main: 'Decision: Keep',
      sub: 'From the Telegram card',
    });
    expect(historyEvent(entry({ kind: 'decision', choice: 'cancel', source: 'collector', targetPools: ['a', 'b'] }))).toEqual({
      main: 'Decision: Cancel',
      sub: 'collector · target pools a, b',
    });
  });
});
