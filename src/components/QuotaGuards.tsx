'use client';

import type { Guard, GuardsReport } from '@/lib/guards';
import { fmtDate } from './format';
import { Card, Cell, Pill, Table, type Column } from './ui';

const guardNames: Record<keyof GuardsReport['guards'], string> = { stale: 'Quota freshness (5 h)', consistency: 'Proxy vs website cross-check', probe: 'Model probe (daily)', mapping: 'Configured quota links', credits: 'Codex credits spent while quota is free', vast_balance: 'Vast.ai prepaid credit', vast_instances: 'Vast.ai instance uptime' };
const checkColumns: Column<'account' | 'verdict' | 'proxy' | 'website' | 'at'>[] = [
  { key: 'account', label: 'Account' }, { key: 'verdict', label: 'Verdict' }, { key: 'proxy', label: 'Proxy' }, { key: 'website', label: 'Website' }, { key: 'at', label: 'Checked', mono: true }];
const probeColumns: Column<'model' | 'outcome'>[] = [{ key: 'model', label: 'Model', mono: true }, { key: 'outcome', label: 'Outcome' }];
const readingText = (reading: { state: string; used: Record<string, number> }) => `${reading.state}${Object.keys(reading.used).length ? ` · ${Object.entries(reading.used).map(([label, used]) => `${label} ${Number(used.toFixed(1))}%`).join(', ')}` : ''}`;

function GuardRow({ name, guard, tz }: { name: string; guard: Guard; tz: string }) {
  return <li className={`alert-row alert-row--${guard.status === 'up' ? 'ok' : 'bad'}`}>
    <Pill tone={guard.status === 'up' ? 'ok' : 'bad'} dot>{guard.status}</Pill>
    <div className="alert-row__text"><span className="alert-row__title">{name}</span><span className="t-small">{guard.message}</span></div>
    <span className="alert-row__meta mono-faint">last run {guard.lastRunAt ? fmtDate(guard.lastRunAt, tz) : 'never'}</span>
  </li>;
}

/** What the guards saw: the same up/down the push monitors relay, with the last cross-check and probe behind it. */
export function QuotaGuards({ report, tz }: { report: GuardsReport | null; tz: string }) {
  if (!report) return <Card title="Guards"><p className="t-small">Loading guards…</p></Card>;
  return <Card title="Guards" subtitle={`Evaluated ${fmtDate(report.generatedAt, tz)} · relayed to the push monitors by the collector`} aria-label="Guards">
    <div className="stack">
      <ul className="alert-list" aria-label="Guards">{(Object.keys(guardNames) as (keyof GuardsReport['guards'])[]).map((key) => {
        const guard = report.guards[key];
        return guard ? <GuardRow key={key} name={guardNames[key]} guard={guard} tz={tz} /> : null;
      })}</ul>
      {report.checks.length ? <Table columns={checkColumns} rows={report.checks} rowKey={(check) => check.accountKey} renderCell={(check, column) => {
        switch (column.key) {
          case 'account': return check.accountKey;
          case 'verdict': return <Cell main={<Pill tone={check.flagged ? 'bad' : check.verdict === 'mismatch' ? 'warn' : check.verdict === 'consistent' ? 'ok' : 'idle'}>{check.flagged ? 'flagged' : check.verdict}</Pill>} sub={check.reason} />;
          case 'proxy': return readingText(check.proxy);
          case 'website': return readingText(check.second);
          case 'at': return fmtDate(check.checkedAt, tz);
        }
      }} /> : null}
      {/* Out of quota is the accounts' state (shown on their cards), not a fault of each model: one line, no red rows. */}
      {report.probe.pool === 'exhausted' ? <p className="t-small">Model probe: every Claude account is out of quota{report.probe.exhaustedUntil ? ` until ${fmtDate(report.probe.exhaustedUntil, tz)}` : ''}, so model routing is not verified right now.</p>
        : report.probe.models.length ? <Table columns={probeColumns} rows={report.probe.models} rowKey={(model) => model.model} renderCell={(model, column) => column.key === 'model' ? model.model
        : <Cell main={<Pill tone={model.outcome === 'ok' ? 'ok' : model.outcome === 'rate_limited' ? 'idle' : model.outcome === 'skipped' ? 'warn' : 'bad'}>{model.outcome === 'rate_limited' ? 'account out of quota' : model.outcome}{model.http_status ? ` · HTTP ${model.http_status}` : ''}</Pill>} sub={model.retried ? `retried once${model.message ? ` · ${model.message}` : ''}` : model.message} />} /> : null}
      {report.probe.retired.length ? <p className="t-small">Retired upstream (still in the proxy catalogue, not probed): {report.probe.retired.map((entry) => entry.model).join(', ')}</p> : null}
    </div>
  </Card>;
}
