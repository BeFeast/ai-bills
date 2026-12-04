#!/usr/bin/env bash
# ai-bill-collect — gather AI billing/status data on the collector host, ship snapshot.json to the dashboard host.
# Sources: CLIProxy mgmt API, maestro.db (tokens×pricing), RunPod/Vast APIs (keys via Infisical),
#          vault provider frontmatter + payments.yml.
# Ships snapshot to ai-bills (Next.js); history.jsonl owned by the app.
set -euo pipefail

PROVIDER=''
if [ "$#" -ne 0 ]; then
  if [ "$#" -ne 2 ] || [ "$1" != --provider ]; then
    echo "Usage: ai-bill-collect.sh [--provider claude|codex|antigravity|cursor|meta|xai|opencode|ollama]" >&2
    exit 2
  fi
  case "$2" in
    claude|codex|antigravity|cursor|meta|xai|opencode|ollama) PROVIDER="$2" ;;
    *) echo "Unknown quota provider: $2" >&2; exit 2 ;;
  esac
  : "${AI_BILLS_QUOTAS_LIVE_PATH:?Set AI_BILLS_QUOTAS_LIVE_PATH for targeted refresh}"
fi

# Required deployment values stay in the operator environment, outside git.
if [ -z "$PROVIDER" ]; then
  : "${AI_BILLS_PROVIDERS_DIR:?Set AI_BILLS_PROVIDERS_DIR}"
  : "${AI_BILLS_PAYMENTS_FILE:?Set AI_BILLS_PAYMENTS_FILE}"
  : "${AI_BILLS_MAESTRO_DB:?Set AI_BILLS_MAESTRO_DB}"
  if [ -z "${AI_BILLS_SNAPSHOT_SSH_HOST:-}" ] && [ -z "${AI_BILLS_SNAPSHOT_URL:-}" ]; then
    : "${AI_BILLS_SNAPSHOT_TARGET:?Set AI_BILLS_SNAPSHOT_TARGET, AI_BILLS_SNAPSHOT_SSH_HOST or AI_BILLS_SNAPSHOT_URL}"
  fi
  : "${INFISICAL_PROJECT_ID:?Set INFISICAL_PROJECT_ID}"
  export AI_BILLS_MAESTRO_DB AI_BILLS_PAYMENTS_FILE
fi
CLIPROXY_KEYS_FILE="${AI_USAGE_KEYS_FILE:-/opt/cliproxyapi/.keys}"
CLIPROXY_AUTH_DIR="${AI_BILLS_CLIPROXY_AUTH_DIR:-/opt/cliproxyapi/auths}"
CLIPROXY_MGMT_URL="${AI_BILLS_CLIPROXY_MGMT_URL:-http://127.0.0.1:23020/v0/management}"
export AI_BILLS_CLIPROXY_AUTH_DIR="$CLIPROXY_AUTH_DIR"
COLLECTOR_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
OUT=$(mktemp -t ai-bill-snapshot.XXXXXX.json)
AUTH_FILES=$(mktemp -t ai-bill-auth-files.XXXXXX.json)
PROXY_QUOTA=$(mktemp -t ai-bill-proxy-quota.XXXXXX.json)
T3_STATE=$(mktemp -t ai-bill-t3-state.XXXXXX.json)
trap 'rm -f "$OUT" "$AUTH_FILES" "$PROXY_QUOTA" "$T3_STATE"' EXIT

if [ -z "$PROVIDER" ]; then
  source "${AI_BILLS_INFISICAL_ENV:-$HOME/.config/infisical/machine.env}"
fi

MGMT=$(sed -n 's/^MGMT=//p' "$CLIPROXY_KEYS_FILE" 2>/dev/null) || MGMT=''
CLIENT_KEY=$(sed -n '/^APIKEY=/{s/^APIKEY=//p;q;}' "$CLIPROXY_KEYS_FILE" 2>/dev/null) || CLIENT_KEY=''
export AI_BILLS_CLIPROXY_MGMT_URL="$CLIPROXY_MGMT_URL"
export AI_BILLS_CLIPROXY_MGMT_KEY="$MGMT" AI_BILLS_CLIPROXY_CLIENT_KEY="$CLIENT_KEY"
export AI_BILLS_AUTH_FILES_FILE="$AUTH_FILES"

# --- proxy: auth-file (subscription) health + upstream request counters ---
# today_success/today_failed sum the proxy's recent_requests: 20 buckets of 10 minutes, i.e. the last 200 minutes,
# not the calendar day (sdk/cliproxy/auth/types.go recentRequestBucketSeconds/Count). Field names kept for consumers.
if [ "$PROVIDER" = cursor ] || [ -z "$MGMT" ] || ! curl -sf -m 10 "$CLIPROXY_MGMT_URL/auth-files" -H "Authorization: Bearer $MGMT" > "$AUTH_FILES"; then
  echo '{"files":[]}' > "$AUTH_FILES"
fi
AUTHS=$(jq '[.files[] | {provider, email, status,
        status_message: ((.status_message // "") | tostring | .[0:300]), unavailable,
        today_success: ([.recent_requests[]?.success] | add // 0),
        today_failed:  ([.recent_requests[]?.failed]  | add // 0)}]' "$AUTH_FILES") || AUTHS='[]'
# Quota the proxy read from response headers of each credential's own traffic: the quota
# collectors fall back to it when the provider rejects the direct request, with no extra call.
# The status fields carry the proxy's verdict on the OAuth credential (e.g. a dead refresh token).
# model_quotas holds per-model watermarks; the Claude Fable weekly (7d_oi) appears only there.
jq '[.files[] | {type, email, quota, model_quotas: (.model_quotas // {}), status, status_message: ((.status_message // "") | tostring | .[0:300]), unavailable}]' \
  "$AUTH_FILES" > "$PROXY_QUOTA" 2>/dev/null || echo '[]' > "$PROXY_QUOTA"
export AI_BILLS_PROXY_QUOTA_FILE="$PROXY_QUOTA"
# The previous snapshot lets a failed request keep the last successful observation instead of forgetting it.
PREVIOUS_SNAPSHOT="${AI_BILLS_PREVIOUS_SNAPSHOT:-${AI_BILLS_SNAPSHOT_TARGET:-}}"
if [ -n "$PREVIOUS_SNAPSHOT" ] && [ -r "$PREVIOUS_SNAPSHOT" ]; then export AI_BILLS_PREVIOUS_SNAPSHOT="$PREVIOUS_SNAPSHOT"; fi
collect_quota() {
  local result
  result=$(uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-$1-quotas") || result='{}'
  printf '%s' "$result" | jq -ce 'select(type == "object")' || printf '{}'
}

# Cooldown metadata comes from the local proxy feed, without including it in the uploaded snapshot.
LIVE_AUTHS=$(jq -c '[.files[]? | {provider, type, name, email, disabled, status, unavailable, cooldowns}]' "$AUTH_FILES") || LIVE_AUTHS='[]'
if [ -n "$PROVIDER" ]; then
  QUOTA='{}'
  case "$PROVIDER" in
    claude|codex|antigravity|meta|xai) QUOTA=$(collect_quota "$PROVIDER") ;;
  esac
  jq -n --arg key "${PROVIDER}_usage" --argjson quota "$QUOTA" --argjson auths "$LIVE_AUTHS" \
    '{($key): $quota, proxy_auths: $auths}' |
    uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-quotas-live" "$AI_BILLS_QUOTAS_LIVE_PATH" --provider "$PROVIDER"
  exit
fi

CLAUDE_USAGE=$(collect_quota claude)
CODEX_USAGE=$(collect_quota codex)
ANTIGRAVITY_USAGE=$(collect_quota antigravity)
META_USAGE=$(collect_quota meta)
XAI_USAGE=$(collect_quota xai)
unset AI_BILLS_CLIPROXY_CLIENT_KEY AI_BILLS_CLIPROXY_MGMT_KEY CLIENT_KEY
if [ -n "${AI_BILLS_QUOTAS_LIVE_PATH:-}" ]; then
  if ! jq -n --argjson claude "$CLAUDE_USAGE" --argjson codex "$CODEX_USAGE" \
    --argjson antigravity "$ANTIGRAVITY_USAGE" --argjson meta "$META_USAGE" --argjson xai "$XAI_USAGE" \
    --argjson auths "$LIVE_AUTHS" \
    '{claude_usage:$claude,codex_usage:$codex,antigravity_usage:$antigravity,meta_usage:$meta,xai_usage:$xai,proxy_auths:$auths}' |
    uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-quotas-live" "$AI_BILLS_QUOTAS_LIVE_PATH"; then
    echo 'Unable to publish local quota feed' >&2
  fi
fi

TOKEN=$(infisical login --method=universal-auth \
  --client-id="$INFISICAL_CLIENT_ID" --client-secret="$INFISICAL_CLIENT_SECRET" \
  --domain="$INFISICAL_API_URL" --plain 2>/dev/null | tail -1)
EXT_PROJECT="$INFISICAL_PROJECT_ID"
secret() {
  curl -sf -G "${INFISICAL_API_URL}/v3/secrets/raw/$2" -H "Authorization: Bearer $TOKEN" \
    --data-urlencode "workspaceId=$EXT_PROJECT" --data-urlencode "environment=prod" \
    --data-urlencode "secretPath=$1" | jq -r '.secret.secretValue'
}

# --- balances ---
RUNPOD=$(curl -sf -m 15 https://api.runpod.io/graphql \
  -H "Authorization: Bearer $(secret /ai/gpu-providers RUNPOD_API_KEY)" \
  -H 'Content-Type: application/json' \
  -d '{"query":"query { myself { clientBalance currentSpendPerHr } }"}' \
  | jq '.data.myself // {}') || RUNPOD='{}'
VAST=$(
  { secret /ai/gpu-providers VAST_API_KEY || true; } |
    uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-vast-balance"
) || VAST='{"credits":{"ok":false},"instances":{"ok":false}}'

# Optional OpenRouter source: only sanitized account/key observations leave this process.
OPENROUTER='{}'
if [ -n "${AI_BILLS_OPENROUTER_SECRET_NAME:-}" ]; then
  OPENROUTER=$(secret /ai/providers "$AI_BILLS_OPENROUTER_SECRET_NAME" | uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-openrouter-balance") || OPENROUTER='{"credits":{"ok":false,"error":"Credential source unavailable"},"key":{"ok":false,"error":"Credential source unavailable"}}'
fi

USAGE=$(curl -sf -m 10 "$CLIPROXY_MGMT_URL/api-key-usage" -H "Authorization: Bearer $MGMT" \
  | jq 'to_entries | map({upstream: .key,
        success: ([.value[]?.success] | add // 0),
        failed:  ([.value[]?.failed]  | add // 0),
        last_hour: ([.value[]?.recent_requests[-6:][]?.success] | add // 0)})') || USAGE='[]'

# --- daily synthetic probe: every Claude model the proxy catalogues answers a 1-token request ---
# The probe gates itself on the previous snapshot's model_probe.checked_at; between runs it
# repeats that result. The client key goes to the probe through its environment only.
MODEL_PROBE='{}'
PROBE_KEY=$(sed -n '/^APIKEY=/{s/^APIKEY=//p;q;}' "$CLIPROXY_KEYS_FILE") || PROBE_KEY=''
if [ "${AI_BILLS_MODEL_PROBE:-1}" != 0 ] && [ -n "$PROBE_KEY" ]; then
  PROBE_BASE="${CLIPROXY_MGMT_URL%/}"
  MODEL_PROBE=$(AI_BILLS_PROBE_URL="${AI_BILLS_PROBE_URL:-${PROBE_BASE%/v0/management}}" AI_BILLS_PROBE_API_KEY="$PROBE_KEY" \
    uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-model-probe") || MODEL_PROBE='{}'
fi
unset PROBE_KEY
printf '%s' "$MODEL_PROBE" | jq -e 'type == "object"' >/dev/null 2>&1 || MODEL_PROBE='{}'

ACCOUNT_QUOTAS=$(jq -n --argjson claude "$CLAUDE_USAGE" --argjson codex "$CODEX_USAGE" \
  --argjson antigravity "$ANTIGRAVITY_USAGE" --argjson meta "$META_USAGE" --argjson xai "$XAI_USAGE" \
  '{claude_usage:$claude,codex_usage:$codex,antigravity_usage:$antigravity,meta_usage:$meta,xai_usage:$xai}' \
  | uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-quota-projection") || ACCOUNT_QUOTAS='{}'

# --- maestro cost-obs: today tokens × per-backend pricing ---
COST=$(uv run --project "$COLLECTOR_DIR" --frozen python - <<'PYEOF'
import sqlite3, json, datetime, re, os
db = sqlite3.connect('file:' + os.environ['AI_BILLS_MAESTRO_DB'] + '?mode=ro', uri=True)
today = datetime.date.today().isoformat()
pricing = {}
for name, y in db.execute("SELECT name, definition_yaml FROM backends"):
    m_in = re.search(r'input_usd_per_mtok:\s*([\d.]+)', y)
    m_out = re.search(r'output_usd_per_mtok:\s*([\d.]+)', y)
    # ollama-provider backends ride the flat Ollama Cloud Pro sub — $0 marginal
    # regardless of the legacy pricing block in maestro.db (see llm-subscriptions-catalog)
    if re.search(r'provider:\s*ollama', y):
        pricing[name] = (0.0, 0.0)
    else:
        pricing[name] = (float(m_in.group(1)) if m_in else None,
                         float(m_out.group(1)) if m_out else None)
tok = {}
for b, sj in db.execute("SELECT backend, session_json FROM sessions WHERE updated_at >= ?", (today,)):
    try: t = json.loads(sj).get('tokens_used_total', 0) or 0
    except Exception: t = 0
    tok[b] = tok.get(b, 0) + t
out = []
for b, t in sorted(tok.items(), key=lambda x: -x[1]):
    pin, pout = pricing.get(b, (None, None))
    # blended 70/30 in/out estimate, same convention as llm-subscriptions-catalog
    est = t / 1e6 * (0.7 * pin + 0.3 * pout) if pin is not None and pout is not None else None
    out.append({'backend': b, 'tokens_today': t, 'est_usd_today': round(est, 2) if est is not None else None,
                'flat': pin == 0 and pout == 0})
print(json.dumps(out))
PYEOF
) || COST='[]'

# --- vault: provider cards frontmatter + payments ---
PROVIDERS_STATUS=fresh
PROVIDERS=$(uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-subscription-inventory" "$AI_BILLS_PROVIDERS_DIR") || { PROVIDERS='[]'; PROVIDERS_STATUS=error; }
SUBSCRIPTIONS='[]'
if [ -n "${AI_BILLS_SUBSCRIPTIONS_FILE:-}" ]; then
  SUBSCRIPTIONS=$(jq -ce 'if type == "array" then . else error("Expected subscriptions array") end' "$AI_BILLS_SUBSCRIPTIONS_FILE") || { SUBSCRIPTIONS='[]'; PROVIDERS_STATUS=error; }
fi
# Renewals: billing evidence from receipt emails (file written by ai-gmail-receipts-refresh on its own schedule)
# and card statements. Operator config outside the repo maps merchants to subscriptions; unset = no evidence.
# Passed to jq as a file: a year of evidence is far larger than one command-line argument may be.
BILLING_EVIDENCE_FILE=$(mktemp); trap 'rm -f "$OUT" "$AUTH_FILES" "$PROXY_QUOTA" "$T3_STATE" "$BILLING_EVIDENCE_FILE"' EXIT
echo null > "$BILLING_EVIDENCE_FILE"
if [ -n "${AI_BILLS_RENEWALS_CONFIG:-}" ]; then
  # Failures are kept between runs by default: a receipts file or a mailbox search that misses them never erases one.
  AI_BILLS_EVIDENCE_STATE=${AI_BILLS_EVIDENCE_STATE:-$HOME/.local/state/ai-bills/billing-evidence-state.json}
  # A state directory that cannot be made never stops the collector: the evidence step then fails into its fallback below.
  mkdir -p "$(dirname "$AI_BILLS_EVIDENCE_STATE")" 2>/dev/null || true
  BILLING_EVIDENCE_LAST="$AI_BILLS_EVIDENCE_STATE.last-output.json"
  uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-billing-evidence" --config "$AI_BILLS_RENEWALS_CONFIG" ${AI_BILLS_RECEIPTS_FILE:+--receipts "$AI_BILLS_RECEIPTS_FILE"} ${AI_BILLS_EVIDENCE_STATE:+--state "$AI_BILLS_EVIDENCE_STATE"} > "$BILLING_EVIDENCE_FILE" \
    && jq -e 'type == "object"' "$BILLING_EVIDENCE_FILE" >/dev/null 2>&1 \
    && { cp "$BILLING_EVIDENCE_FILE" "$BILLING_EVIDENCE_LAST" 2>/dev/null || true; } \
    || {
      # A failed run shows the last good output, marked incomplete, so a known open failure or payment never vanishes;
      # without one, the empty `unavailable` marker.
      jq -e 'if type == "object" then .complete = false | .error = "unavailable" | .stale = true else error("no last output") end' "$BILLING_EVIDENCE_LAST" > "$BILLING_EVIDENCE_FILE" 2>/dev/null \
        || echo '{"error":"unavailable","evidence":[],"unknown":[]}' > "$BILLING_EVIDENCE_FILE"
    }
fi
PAYMENTS_STATUS=fresh
PAYMENTS=$(uv run --project "$COLLECTOR_DIR" --frozen python -c "
import yaml, json, sys, os
d = yaml.safe_load(open(os.environ['AI_BILLS_PAYMENTS_FILE']))
print(json.dumps(d.get('payments', []), default=str))
" 2>/dev/null) || { PAYMENTS='[]'; PAYMENTS_STATUS=error; }

# --- token ledger rollup (see [[ai-usage-ledger]]) — real per-request accounting,
# --- unlike maestro_cost_today, which only ever saw the Maestro orchestrator.
# With AI_USAGE_ROLLUP_CACHE set, the rollup is computed outside this 5-minute path
# (ai-usage-rollup-cache, its own schedule) and only read here: parsing the whole
# ledger takes minutes once it grows past a gigabyte, which made runs overrun their slot.
# A cache older than AI_USAGE_ROLLUP_MAX_AGE seconds is a failed source, not usage.
LEDGER_STATUS=fresh
if [ -n "${AI_USAGE_ROLLUP_CACHE:-}" ]; then
  LEDGER_AGE=$(( $(date +%s) - $(stat -c %Y "$AI_USAGE_ROLLUP_CACHE" 2>/dev/null || echo 0) ))
  if [ "$LEDGER_AGE" -le "${AI_USAGE_ROLLUP_MAX_AGE:-1800}" ]; then
    LEDGER=$(jq -ce 'select(type == "object")' "$AI_USAGE_ROLLUP_CACHE" 2>/dev/null) || { LEDGER='{}'; LEDGER_STATUS=error; }
  else
    LEDGER='{}'; LEDGER_STATUS=error
  fi
else
  LEDGER=$(uv run --project "$COLLECTOR_DIR" --frozen python "${AI_USAGE_REPORT_BIN:-$HOME/.local/bin/ai-usage-report}" --rollup 2>/dev/null) || { LEDGER='{}'; LEDGER_STATUS=error; }
fi
[ -n "$LEDGER" ] || LEDGER='{}'
REGISTRY=$(uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-account-inventory") || REGISTRY='{"accounts":[],"sources":[{"id":"inventory","status":"error"}]}'

# Current alert state written by ai-bills-alerts on this host; absent or invalid -> {}.
ALERTS=$(cat "${AI_BILLS_ALERTS_FILE:-$HOME/.local/state/ai-bills-alerts/alerts.json}" 2>/dev/null) || ALERTS='{}'
printf '%s' "$ALERTS" | jq -e 'type == "object"' >/dev/null 2>&1 || ALERTS='{}'

if [ -n "${AI_BILLS_T3_STATE_FILE:-}" ] && [ -f "$AI_BILLS_T3_STATE_FILE" ]; then
  jq -ces 'select(length == 1) | .[0] | select(type == "object")' < "$AI_BILLS_T3_STATE_FILE" > "$T3_STATE" || : > "$T3_STATE"
elif [ -n "${AI_BILLS_T3_STATE_CMD:-}" ]; then
  timeout 8s bash -c "$AI_BILLS_T3_STATE_CMD" | jq -ces 'select(length == 1) | .[0] | select(type == "object")' > "$T3_STATE" || : > "$T3_STATE"
fi

jq -n \
  --arg providers_status "$PROVIDERS_STATUS" --arg payments_status "$PAYMENTS_STATUS" --arg ledger_status "$LEDGER_STATUS" \
  --argjson runpod "$RUNPOD" --argjson vast "$VAST" --argjson openrouter "$OPENROUTER" \
  --argjson auths "$AUTHS" --argjson usage "$USAGE" \
  --argjson cost "$COST" --argjson providers "$PROVIDERS" \
  --argjson payments "$PAYMENTS" \
  --argjson subscriptions "$SUBSCRIPTIONS" \
  --slurpfile billing_evidence "$BILLING_EVIDENCE_FILE" \
  --argjson ledger "$LEDGER" \
  --argjson registry "$REGISTRY" \
  --argjson claude_usage "$CLAUDE_USAGE" \
  --argjson codex_usage "$CODEX_USAGE" \
  --argjson antigravity_usage "$ANTIGRAVITY_USAGE" \
  --argjson meta_usage "$META_USAGE" \
  --argjson xai_usage "$XAI_USAGE" \
  --argjson account_quotas "$ACCOUNT_QUOTAS" \
  --argjson alerts "$ALERTS" \
  --slurpfile t3 "$T3_STATE" \
  --argjson model_probe "$MODEL_PROBE" \
  '{generated: (now | todate), source_receipts: [{id: "provider-subscriptions", status: $providers_status, observedAt: (now|todate)}, {id: "payments", status: $payments_status, observedAt: (now|todate)}, {id: "token-ledger", status: $ledger_status, observedAt: (now|todate)}], runpod: $runpod, vast: $vast, openrouter: $openrouter,
    proxy_auths: $auths, proxy_usage: $usage,
    maestro_cost_today: $cost, providers: $providers, subscriptions: $subscriptions, payments: $payments,
    usage_ledger: $ledger, claude_usage: $claude_usage, codex_usage: $codex_usage,
    antigravity_usage: $antigravity_usage, meta_usage: $meta_usage, xai_usage: $xai_usage,
    account_quotas:$account_quotas, account_registry: $registry, alerts: $alerts,
    model_probe: $model_probe} + (if $t3[0] == null then {} else {t3_orchestration: $t3[0]} end) + (if $billing_evidence[0] == null then {} else {billing_evidence: $billing_evidence[0]} end)' > "$OUT"

# Hosted instance: PUT the snapshot over HTTPS with a bearer token read from the secret
# manager at run time. Additive to the SSH/SCP path so both targets can be fed.
if [ -n "${AI_BILLS_SNAPSHOT_URL:-}" ]; then
  : "${AI_BILLS_SNAPSHOT_TOKEN_SECRET:?Set the secret-manager key that holds the ingest token}"
  [[ "$AI_BILLS_SNAPSHOT_URL" =~ ^https://[a-zA-Z0-9./_-]+$ ]] || exit 2
  INGEST_TOKEN=$(curl -fsS -G "${INFISICAL_API_URL}/v3/secrets/raw/${AI_BILLS_SNAPSHOT_TOKEN_SECRET}" -H "Authorization: Bearer $TOKEN" \
    --data-urlencode "workspaceId=${AI_BILLS_SNAPSHOT_TOKEN_WORKSPACE:-$INFISICAL_PROJECT_ID}" --data-urlencode "environment=prod" --data-urlencode "secretPath=${AI_BILLS_SNAPSHOT_TOKEN_PATH:-/ai-bills}" | jq -r '.secret.secretValue') || INGEST_TOKEN=''
  if [ -n "$INGEST_TOKEN" ]; then
    DELIVERED=0
    # Delivered means a 2xx answer: curl -f lets a redirect through, which is not a stored snapshot.
    STATUS=$(curl -sS -m 60 -o /dev/null -w '%{http_code}' -X PUT "$AI_BILLS_SNAPSHOT_URL" -H "Authorization: Bearer $INGEST_TOKEN" -H 'Content-Type: application/json' --data-binary "@$OUT") || STATUS=000
    case "$STATUS" in 2??) DELIVERED=1 ;; *) echo "hosted snapshot delivery failed: $AI_BILLS_SNAPSHOT_URL ($STATUS)" >&2 ;; esac
    # Renewal decision loop on the same tenant token, only right after fresh data arrived: on stale data a corrected
    # renewal date may not be visible yet.
    if [ -n "${AI_BILLS_RENEWAL_LOOP:-}" ] && [ "$DELIVERED" = 1 ]; then
      AI_BILLS_RENEWAL_URL="${AI_BILLS_SNAPSHOT_URL%/api/snapshot}" AI_BILLS_RENEWAL_TOKEN="$INGEST_TOKEN" \
        timeout 300 uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-renewal-loop" >/dev/null || echo "renewal loop failed" >&2
    fi
  else
    echo "hosted snapshot delivery skipped: ingest token unavailable" >&2
  fi
  unset INGEST_TOKEN
fi

if [ -n "${AI_BILLS_SNAPSHOT_SSH_HOST:-}" ]; then
  : "${AI_BILLS_SNAPSHOT_RECEIVER:?Set fixed receiver executable path}"
  : "${AI_BILLS_SNAPSHOT_DESTINATION:?Set fixed snapshot destination}"
  # Strict path alphabet prevents interpretation by the remote login shell.
  [[ "$AI_BILLS_SNAPSHOT_RECEIVER" =~ ^/[a-zA-Z0-9_./-]+$ ]] || exit 2
  [[ "$AI_BILLS_SNAPSHOT_DESTINATION" =~ ^/[a-zA-Z0-9_./-]+$ ]] || exit 2
  ssh -- "$AI_BILLS_SNAPSHOT_SSH_HOST" "sudo -- $AI_BILLS_SNAPSHOT_RECEIVER $AI_BILLS_SNAPSHOT_DESTINATION" < "$OUT"
elif [ -n "${AI_BILLS_SNAPSHOT_TARGET:-}" ]; then
  scp -q "$OUT" "$AI_BILLS_SNAPSHOT_TARGET"
fi

# Reuse this schedule for browser-only quotas. Snapshot delivery succeeds before
# browser work begins; failure cannot hide API quotas or replace their evidence.
if [ -n "${AI_BILLS_BROWSER_REFRESH_URL:-}" ]; then
  uv run --project "$COLLECTOR_DIR" --frozen python "$COLLECTOR_DIR/ai-browser-refresh"
fi
