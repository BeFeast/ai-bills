import type { Scope } from './storage';

// Routing state has no collector snapshot. Keep the last successful writer
// observation per tenant and upstream, with a short lifetime and bounded size.
const TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 32;
type StateObservation = { data: unknown; observedAt: string; at: number };
const observations = new Map<string, StateObservation>();
const keyFor = (scope: Scope | undefined, upstream: string) => JSON.stringify([scope?.id ?? null, upstream]);

export function cachedRoutingState(scope: Scope | undefined, upstream: string): StateObservation | undefined {
  const key = keyFor(scope, upstream);
  const value = observations.get(key);
  if (value && Date.now() - value.at < TTL_MS) return value;
  observations.delete(key);
}

export function rememberRoutingState(scope: Scope | undefined, upstream: string, data: unknown): StateObservation {
  const key = keyFor(scope, upstream);
  const at = Date.now();
  const value = { data, observedAt: new Date(at).toISOString(), at };
  observations.delete(key);
  observations.set(key, value);
  while (observations.size > MAX_ENTRIES) observations.delete(observations.keys().next().value!);
  return value;
}
