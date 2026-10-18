# One-week subagent seat pilot

The pilot tests whether otherwise implicit Claude subagents can use the requested
`gpt-6-astra` model through the existing subscription-backed provider. It runs on a
separate, newly created provider instance for seven days after its acceptance
canary. Creating that instance, installing hooks, and running inference require the
private operational package's approval. Source publication does not install it.

The provider sets `CLAUDE_CODE_SUBAGENT_MODEL=gpt-6-astra`. It does not set
`CLAUDE_CODE_SUBAGENT_MODEL_FORCE` or a workflow-wide model override. Explicit tool
and agent-frontmatter model selections retain their precedence. Workflow agents
requiring StructuredOutput stay on an existing Claude instance. The initial pilot
admits only ordinary general-purpose agents without a frontmatter model override;
named/workflow agents need an explicit suitable Claude selection outside that lane.

## Admission and model proof

Quota evidence, the provider catalog, callable inference, and the model actually
chosen by the client are separate facts. In particular, Claude Code may drop an
unavailable environment override and inherit the parent's model; the relevant
telemetry is `override_dropped`. A successful task or a listed model is insufficient
proof that the override worked.

After approval, run one small subagent without an explicit model, correlate its
session/request with the proxy usage ledger, and require `model=gpt-6-astra` with a
successful request. Inspect model-resolution telemetry and the subagent transcript
for `override_dropped`, `family_step_down`, or unexpected parent inheritance.
If the child used another model, stop the pilot, retain the evidence, and queue the
work. Do not turn that fallback into a successful acceptance result. The first
canary itself carries this residual client-fallback risk; preflight does not prevent
it. Broader pilot work starts only after this proof and explicit acceptance.

The pilot's local admission preflight requires a fresh successful Pro quota
observation with available allowance in every reported quota window and explicit
model-specific availability without credits. `model_usage` is an optional upstream
field; it is present in the target's observed snapshot but need not occur on every
installation. Missing/unknown model availability, stale data, or no eligible account
means **deny and queue** for this experimental lane. The proxy's PR #23 gate remains
authoritative; a local preflight can race a later upstream quota change.

When both Codex accounts are closed by that gate, wait for a fresh eligible account
and retry deliberately. Do not enable credits, use a paid API, change the requested
model, or fall back to the parent. An admitted Codex task does not pass through the
Claude runway brake. Explicit Claude tasks still do. The K1 override bypasses only
the Claude brake, never the pilot's Codex admission check.

## Session scope and rollback

K1's private installation appends a scoped `SessionStart` hook and an `Agent|Task`
`PreToolUse` hook to the settings used by the actual Claude provider. Enrollment is
limited to new T3 sessions with `source=startup`. Existing, resumed, compacted, and
cleared sessions do not become enrolled merely because settings changed. Non-T3
processes are excluded. The pilot uses a separate configuration home with these
hooks, preserving existing provider configuration and sessions.

Changing an existing T3 provider's config can rebuild that instance. The package
therefore keeps existing provider envelopes unchanged and uses the supported
settings-file watcher to add the new one. This avoids the settings RPC's migration
of existing inline secrets. A brief exclusive settings-writer window, backups,
hash checks, and readback checks are required; the server offers no compare-and-swap
settings API. No existing instance or proxy restart is part of the package.

To roll back, stop admitting pilot tasks, drain only pilot work, disable the new
instance, and remove only the installed hook entries. Restore the previous alert
files from their package backup if needed. Retain sessions, transcripts, usage
ledger, canary evidence, and pilot measurements. Disabling a provider alone must not
be treated as a safe way to drain active work.

## Measurements and decision

Record a private task identifier, task category, start/end time, actual child model,
completion/acceptance result, quota observations before/after, resets, retries,
failures, and gate denials. Separate the one-time canary from normal tasks.

- **Codex percentage points per task:** sum positive quota consumption across the
  participating accounts within reset-separated windows, divided by accepted
  completed pilot tasks. Report sample count, median, p90, task mix, and failed/retried
  work separately. Concurrent non-pilot traffic makes this an upper-bound estimate
  unless independently attributable; do not label it exact task consumption.
- **Claude subagent share:** report successful subagent usage divided by all
  successful Claude usage, with the same attribution and token weighting before
  and during the pilot. Also show Claude pool percentage-point consumption and
  accepted task count. Token share is not automatically quota share; use quota
  attribution only where independently supported.
- **Guardrails:** completion/quality acceptance, latency, retry rate, queued/denied
  tasks, model mismatches, and any credit/paid-use evidence. A model mismatch or
  fallback ends admission immediately; do not hide it in averages.

Use the preceding seven days as the baseline, matched by task category and time of
day where practical. Review after the first canary, after 24 hours, and at seven
days. At expiry, stop new pilot admission and drain work. Continuation is a new
operational decision supported by measured savings, quality, and available Codex
capacity; the environment override is not a permanent migration.
