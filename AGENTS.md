# AGENTS.md — ai-bills (Zecori)

Code facts for agents. Process, hosts, roles and delivery live in the vault area `Dev/Areas/ai-bills` (Management Home); when the two disagree on process, the area wins.

## Purpose and layout

Zecori is an AI usage, quota and billing dashboard: a Next.js 15 app plus Python collectors.

| Path | Contents |
|---|---|
| `src/` | Next.js app: pages, API routes, components, `src/db` |
| `drizzle/`, `drizzle.config.ts` | Postgres schema and migrations |
| `collector/` | Python collectors, quota probes, alerts and guards (uv project); entrypoint `ai-bill-collect.sh` |
| `routing/`, `ops/` | budget/routing code and seat-policy helpers (Python) |
| `config/` | example configuration only |
| `integrations/` | clients: `macos` (ZecoriBar), `omarchy`, `codexbar`, `opencode` |
| `tests/` | Vitest suites and Python collector/seat tests |
| `deploy/`, `Dockerfile`, `DEPLOYMENT.md` | image and stack contract |

## Commands

Use bun for Node.js work and uv for Python. The Docker image and CI keep the npm lockfile contract (`package-lock.json`) until a separately scoped migration.

| Step | Command | Where | Time |
|---|---|---|---|
| Setup | `npm ci --no-audit --no-fund` | checkout | not measured |
| Typecheck | `npm run typecheck` | checkout | not measured |
| Unit tests | `npx vitest run --maxWorkers=1 --no-file-parallelism` | checkout | not measured |
| Build | `npm run build` | checkout | not measured |
| Collector tests | `uv run --project collector --frozen python tests/<file>.py` (the list is in `.forgejo/workflows/ci.yml`) | checkout | not measured |
| Seat policy tests | `uv run --project collector --frozen python -m unittest discover -s tests -p 'test_seat_*.py'` | checkout | not measured |
| All of the above | CI job `ci / checks` | Forgejo runners `docker`+`heavy` | 2–3 min (Forgejo runs, 01–17.11.2026) |
| Dev server | `npm run dev` (port 18088) | checkout | — |
| Deploy | `deploy.yml`, on every push to `main` | runner `heavy` | 2.5 min (Forgejo runs, 12 and 17.11.2026) |

Never run a collector against production as a test; tests use fixtures only.

## Merge gate

- Required check: `ci / checks`. `macos-bar` runs on a laptop runner and is never required.
- A push to `main` builds and rolls production (`deploy.yml`), except pushes that touch only `integrations/**`, `tests/**`, `ci.yml`, `macos-bar.yml`, Markdown files, `docs/**` or `LICENSE`. A merge is therefore a production deploy. Agents merge on this gate: the operator gave a standing OK for merge-triggered deploys on 2026-11-21 (recorded in the vault area).
- One async review by another model family for changes that risk data loss (ledger, migrations), install or deploy behaviour, credentials or security.

## Hard rules

- The usage ledger is append-only.
- Payments, accrued costs, prepaid balances and API-equivalent estimates stay separate figures; quotas that are not comparable are never added up; a reset window is not a renewal.
- Model catalog, callable inference and actual client availability are separate evidence. Never silently substitute a model or move a consumer to a paid API.
- Dependency updates are their own issue. Keep incidental accounting and freshness defects in separate issues.
- No manual deploys from a source commit: production changes come from `deploy.yml`; live installs, restarts, auth, permission and config changes need an approved operational package.

## Public-repo hygiene

No credentials, account IDs, private host paths, internal endpoints, ledger, snapshot or payment records, or operator config. Internal endpoints come from the secret manager at run time. Use explicit configuration and generic examples.
