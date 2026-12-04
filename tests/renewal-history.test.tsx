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
    expect(historyHref('a b/c')).toBe('?view=subscriptions&sub=a+b%2Fc');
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
  it('reads the history address only on the Subscriptions view', () => {
    expect(historyFromLocation('?view=subscriptions&sub=pro-a')).toBe('pro-a');
    expect(historyFromLocation('?view=usage&sub=pro-a')).toBeNull();
    expect(historyFromLocation('?view=subscriptions')).toBeNull();
    expect(historyFromLocation(`?view=subscriptions&sub=${'x'.repeat(201)}`)).toBeNull();
  });
  it('describes every event kind', () => {
    expect(historyEvent(entry({ kind: 'reminder_delivered', deliveryUnknown: true })).main).toBe('Reminder delivery unknown');
    expect(historyEvent(entry({ kind: 'resend', attempt: 2 }))).toEqual({ main: 'Message sent again', sub: 'Attempt 2' });
    expect(historyEvent(entry({ kind: 'execution', state: 'pool_disabled', pool: 'pool-a', decisionChoice: 'move' }))).toEqual({ main: 'Pool pool-a disabled', sub: 'For Move workload' });
    expect(historyEvent(entry({ kind: 'decision', choice: 'downgrade', source: 'link', targetPlan: 'Plus' })).sub).toBe('From the Telegram card · target plan Plus');
    expect(historyEvent(entry({ kind: 'acknowledged', decisionChoice: 'keep' })).sub).toBe('Shows the decision (Keep)');
  });
});
