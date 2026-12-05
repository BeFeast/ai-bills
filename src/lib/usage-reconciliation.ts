/** What a partial month withholds: unreconciled native observations and legacy proxy records, named
 * and counted separately (a legacy proxy record is never a native observation). */
export function unreconciledSummary(reconciliation: { nativeObservations: number | null; legacyObservations?: number }): string {
  const native = reconciliation.nativeObservations; const legacy = reconciliation.legacyObservations ?? 0;
  const parts: string[] = [];
  if (native || !legacy) parts.push(native === null ? 'native observations' : `${native.toLocaleString()} native observation${native === 1 ? '' : 's'}`);
  if (legacy) parts.push(`${legacy.toLocaleString()} legacy proxy record${legacy === 1 ? '' : 's'}`);
  return parts.join(' and ');
}
