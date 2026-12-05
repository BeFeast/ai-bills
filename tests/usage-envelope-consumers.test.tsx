import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import period from './fixtures/usage-envelope-incomplete.json';
import { buildProductOverview } from '../src/lib/overview';
import { normalizeMaestroSnapshot } from '../src/lib/billing';
import { usageCsv } from '../src/lib/usage-export';
import { ProductOverviewPanel } from '../src/components/ProductOverviewPanel';
import { BillingSection } from '../src/components/BillingSection';
import type { AppConfig } from '../src/lib/config';

// Python tests compare this fixture to the real tap -> report output. The same
// payload must survive the TypeScript projections and rendered accounting view.
const config = { server: { timezone: 'UTC' }, subscriptions: [], accounts: [] } as unknown as AppConfig;
const snapshot = { generated: '2026-09-30T10:00:00Z', usage_ledger: { month: period, today: { ...period, date: '2026-09-30', period: 'day' } } };

test('incomplete attempt usage remains unknown while the dashboard labels known subtotals', () => {
  const data = buildProductOverview(config, snapshot, '2026-09');
  expect(data.usage.tokens).toBeNull();
  expect(data.usage.requests).toBe(2);
  expect(data.usage.apiEquivalentUsd).toBeNull();
  expect(data.usage.byClient[0]).toMatchObject({ tokens: 17, tokenUsageUnknown: 1 });
  const html = renderToStaticMarkup(<ProductOverviewPanel data={data} accounts={[]} view="usage" onView={() => {}} now={Date.parse(snapshot.generated)} />);
  expect(html).toContain('≥ 17 (known)');
  expect(html).toContain('some attempts have incomplete token evidence');
});

test('billing and CSV do not turn unknown totals into complete zero usage', () => {
  const billing = normalizeMaestroSnapshot(snapshot);
  expect(billing.ledger?.tokensTotal).toBeNull();
  expect(billing.ledger?.tokenUsageUnknown).toBe(1);
  expect(billing.ledger?.byClient[0]).toMatchObject({ tokens: 17, tokenUsageUnknown: 1 });
  const html = renderToStaticMarkup(<BillingSection data={billing} tz="UTC" />);
  expect(html).toContain('≥ 17 known');
  expect(html).toContain('Known token subtotal today — usage incomplete');
  const csv = usageCsv(period, 'client').csv;
  expect(csv).toContain('incomplete token usage: known subtotals only');
  expect(csv).toContain('incomplete usage');
  expect(csv.split('\r\n')[1].split(',')[4]).toBe('');
});
