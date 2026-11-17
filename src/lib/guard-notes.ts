import type { Guard, GuardsReport } from './guards';

// Client-safe helpers over a guards report; guards.ts itself reads config and storage.
const clock = (value: string | null) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString().slice(11, 16) + ' UTC' : 'never';

/** Guards that warrant the page-wide notice. A cross-check that only stopped running (the account browser was busy or
 * unreadable) says nothing about the number on the card, so it is a tooltip on that card instead. */
export function pageGuardsDown(report: GuardsReport): [string, Guard][] {
  const quietOnly = (report.silentChecks ?? []).length > 0 && !report.checks.some((check) => check.flagged);
  return (Object.entries(report.guards) as [string, Guard][]).filter(([name, guard]) => guard.status === 'down' && !(name === 'consistency' && quietOnly));
}

/** Per-account tooltip lines from the guards report, keyed by account key. */
export function accountGuardNotes(report: GuardsReport | null): Record<string, string[]> {
  const notes: Record<string, string[]> = {};
  for (const entry of report?.silentChecks ?? []) (notes[entry.accountKey] ??= []).push(`Cross-check stopped running (last ${clock(entry.checkedAt)})`);
  return notes;
}
