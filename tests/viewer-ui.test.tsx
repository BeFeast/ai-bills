import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { AccountBrowserAccess } from '../src/components/AccountBrowserAccess';
import { AccountOverview } from '../src/components/AccountOverview';
import { DashboardReadOnly } from '../src/components/DashboardAccess';
import { DesktopBarSettings } from '../src/components/DesktopBarSettings';
import { SessionsSection } from '../src/components/SessionsSection';

it('keeps the dashboard views visible while omitting viewer write controls', () => {
  const components = <>
    <AccountBrowserAccess account={{ key: 'fixture', provider: 'claude', email: 'fixture@example.test' }} />
    <AccountOverview tz="UTC" />
    <DesktopBarSettings providers={['claude']} />
    <SessionsSection />
  </>;
  const viewer = renderToStaticMarkup(<DashboardReadOnly.Provider value={true}>{components}</DashboardReadOnly.Provider>);
  const member = renderToStaticMarkup(components);
  for (const read of ['Financial records', 'Bar layout preview', 'Sessions &amp; Failover']) expect(viewer).toContain(read);
  for (const control of ['Add a manual financial record', 'Import a statement', 'Use automatic selection', 'Check account status again', 'All projects']) {
    expect(viewer).not.toContain(control);
    expect(member).toContain(control);
  }
});
