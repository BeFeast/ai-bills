'use client';

import { useDashboardReadOnly } from './DashboardAccess';

import { useCallback, useEffect, useState } from 'react';
import { failoverModes, normalizeT3State, type T3Selection, type T3State, type T3Thread, type T3Summary } from '@/lib/t3-state';
import { Button, Notice, Pill, Select } from './ui';
import styles from './SessionsSection.module.css';

const modeLabels = { live: 'On', dry: 'Dry run', pause_auto: 'Paused' };
const selectionLabel = (selection?: T3Selection | null) =>
  selection ? [selection.instanceId, selection.model].filter(Boolean).join(' / ') : '—';

function SessionCard({ thread, state, disabled, mutate }: {
  thread: T3Thread;
  state: T3State;
  disabled: boolean;
  mutate: (path: string, body: object) => Promise<void>;
}) {
  const [selected, setSelected] = useState('');
  const [force, setForce] = useState(false);
  const candidates = (thread.candidates ?? state.candidates ?? []).map(candidate => {
    const quota = candidate.quota ?? state.quotas?.[candidate.provider ?? candidate.instanceId];
    const fraction = quota?.remaining_fraction;
    const stale = quota?.observed_at && quota.max_age_seconds !== undefined
      && Date.now() - Date.parse(quota.observed_at) > quota.max_age_seconds * 1000;
    const resetPassed = quota?.reset_at && Date.parse(quota.reset_at) <= Date.now();
    const blocked = candidate.available === false || (!stale && !resetPassed && (
      quota?.status === 'exhausted' || quota?.status === 'cooldown' || fraction === 0
      || (thread.role === 'worker_pool' && typeof fraction === 'number' && fraction < 0.05)
    ));
    const percent = typeof fraction === 'number' ? `${(fraction * 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}%` : 'Unknown quota';
    const quotaLabel = [percent, stale || resetPassed ? 'stale' : quota?.status, blocked ? 'unavailable' : null].filter(Boolean).join(' · ');
    return { candidate, reset: quota?.reset_at, value: JSON.stringify([candidate.instanceId, candidate.model]), blocked, label: `${selectionLabel(candidate)} · ${quotaLabel}` };
  });
  const choice = candidates.find(candidate => candidate.value === selected && !candidate.blocked);

  return <article className={`bf-card ${styles.card}`}>
    <div className={styles.row}>
      <strong>{thread.title || thread.threadId}</strong>
      <div className={styles.row}>
        {thread.busy ? <Pill tone="warn">running</Pill> : null}
        <Pill tone={thread.status === 'ok' ? 'ok' : thread.status === 'held' || thread.status === 'usage_limit' ? 'bad' : 'warn'}>
          {thread.status || 'unknown'}
        </Pill>
      </div>
    </div>
    <span className="t-small">{thread.project || 'No project'}</span>
    <dl className={styles.selections}>
      <div><dt>Original</dt><dd>{selectionLabel(thread.orig_sel)}</dd></div>
      <div><dt>Current</dt><dd>{selectionLabel(thread.current)}</dd></div>
    </dl>
    {candidates.length > 0 ? <>
      <Select label="Candidate" value={choice ? selected : ''} disabled={disabled} onChange={event => setSelected(event.target.value)}>
        <option value="">Select a candidate</option>
        {candidates.map(candidate => <option key={candidate.value} value={candidate.value} disabled={candidate.blocked}>{candidate.label}</option>)}
      </Select>
      {choice?.reset ? <span className="t-small">Quota resets {choice.reset}</span> : null}
    </> : <span className="t-small">No candidates reported.</span>}
    <div className={styles.row}>
      <Button disabled={disabled || !choice || (thread.busy === true && !force)} onClick={() => {
        if (!choice) return;
        const { instanceId, model, options } = choice.candidate;
        void mutate('t3/switch', { threadId: thread.threadId, instanceId, model, options, force });
        setForce(false);
      }}>Switch</Button>
      <label><input type="checkbox" checked={force} disabled={disabled} onChange={event => setForce(event.target.checked)} /> {thread.busy ? 'Force (stop run)' : 'Force'}</label>
      <Button variant="secondary" disabled={disabled || !thread.orig_sel || (thread.busy === true && !force)} onClick={() => {
        void mutate('t3/restore', { threadId: thread.threadId, force });
        setForce(false);
      }}>Restore</Button>
    </div>
  </article>;
}

export function SessionsSection() {
  return useDashboardReadOnly() ? <StoredSessionsSection /> : <LiveSessionsSection />;
}

function StoredSessionsSection() {
  const [summary, setSummary] = useState<T3Summary>();
  const [status, setStatus] = useState('Loading session summary…');
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/widget', { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Session summary unavailable');
      const { t3Summary } = await response.json();
      if (!controller.signal.aborted) {
        setSummary(t3Summary);
        setStatus(t3Summary ? '' : 'No session summary in the collector snapshot.');
      }
    }).catch(() => {
      if (!controller.signal.aborted) setStatus('Session summary unavailable.');
    });
    return () => controller.abort();
  }, []);
  return <section className={styles.section} aria-label="Sessions & Failover">
    {status ? <p role="status">{status}</p> : null}
    {summary ? <dl className={styles.selections}>
      <div><dt>Tracked sessions</dt><dd>{summary.totalThreads}</dd></div>
      <div><dt>Active failovers</dt><dd>{summary.activeFailovers}</dd></div>
      <div><dt>Held sessions</dt><dd>{summary.heldCount}</dd></div>
      <div><dt>Usage limit failures</dt><dd>{summary.failedLimitCount}</dd></div>
      <div><dt>Automatic failover</dt><dd>{summary.autoFailoverMode || 'Unknown'}</dd></div>
    </dl> : null}
  </section>;
}

function LiveSessionsSection() {
  const [state, setState] = useState<T3State | null>(null);
  const [project, setProject] = useState('');
  const [snapshot, setSnapshot] = useState(false);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState('');

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch('/api/devctl/t3/state', { cache: 'no-store', signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data?.error || 'Session state unavailable.');
    const state = normalizeT3State(data);
    if (!state) throw new Error('The control service returned an invalid session list.');
    if (state.error) throw new Error(state.error);
    setState(state);
    setSnapshot(response.headers.get('x-zecori-state-source') === 'snapshot');
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal).catch((failure: Error) => {
      if (!controller.signal.aborted) setError(failure.message);
    }).finally(() => {
      if (!controller.signal.aborted) setPending(false);
    });
    return () => controller.abort();
  }, [refresh]);

  async function run(action?: { path: string; body: object }) {
    setPending(true);
    setError('');
    try {
      if (action) {
        const response = await fetch(`/api/devctl/${action.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(action.body),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => null);
          setError(data?.error || 'Session change failed.');
          return;
        }
      }
      try {
        await refresh();
      } catch (failure) {
        setSnapshot(true);
        setError(failure instanceof Error ? failure.message : 'Session state unavailable.');
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Session change failed.');
    } finally {
      setPending(false);
    }
  }

  const threads = state?.threads ?? [];
  const projects = [...new Set(threads.map(thread => thread.project).filter((name): name is string => !!name))].sort();
  const visible = state?.threads.filter(thread => !project || thread.project === project);
  const mode = state?.autoFailoverMode;
  const disabled = pending || snapshot;
  return <section className={styles.section} aria-label="Sessions & Failover">
    <div className={styles.row}>
      <Select label="Project" value={project} onChange={event => setProject(event.target.value)}>
        <option value="">All projects</option>
        {projects.map(name => <option key={name} value={name}>{name}</option>)}
      </Select>
      <Select label="Auto-failover" value={mode ?? ''} disabled={disabled || !state} onChange={event => void run({
        path: 'failover/mode', body: { mode: event.target.value },
      })}>
        <option value="" disabled>Unknown</option>
        {failoverModes.map(value => <option key={value} value={value}>{modeLabels[value]}</option>)}
      </Select>
      <Button variant="secondary" disabled={pending} onClick={() => void run()}>Refresh</Button>
    </div>
    {error ? <Notice tone="bad" role="alert">{error}</Notice> : null}
    {snapshot && state && !error ? <Notice tone="warn" role="status">Showing the last collector snapshot. Live controls are unavailable.</Notice> : null}
    {pending ? <span role="status" className="t-small">Updating sessions…</span> : null}
    {state && !visible?.length ? <p className="t-small">No sessions in this view.</p> : null}
    {state && visible?.map(thread => <SessionCard key={thread.threadId} thread={thread} state={state} disabled={disabled}
      mutate={(path, body) => run({ path, body })} />)}
  </section>;
}
