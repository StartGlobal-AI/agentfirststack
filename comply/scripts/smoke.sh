#!/usr/bin/env bash
# End-to-end smoke test against a running `wrangler dev` (pnpm db:migrate:local && pnpm dev).
#   bash scripts/smoke.sh [BASE]        BASE defaults to $BASE, else http://localhost:8791
# Needs: curl and jq. Signs up, starts a workspace, sets the scope, runs the readiness check and
# verifies the ledger, over REST and MCP. Comply deletes nothing, so what it makes stays in the
# local database (.wrangler/state).
set -euo pipefail

BASE="${1:-${BASE:-http://localhost:8791}}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

PASS=0
pass() { PASS=$((PASS + 1)); printf '  \033[32mok\033[0m  %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2" | head -c 2000; echo; exit 1; }
check() { local name="$1" cond="$2" ctx="${3:-}"; if eval "$cond"; then pass "$name"; else fail "$name" "$ctx"; fi; }

req() { # req <method> <path> [json] -> $CODE, $BODY
  local args=(-s -o "$TMP/body" -w '%{http_code}' -X "$1" "$BASE$2" -H "authorization: Bearer ${KEY:-}")
  [ -n "${3:-}" ] && args+=(-H 'content-type: application/json' --data "$3")
  CODE=$(curl "${args[@]}")
  BODY=$(cat "$TMP/body")
}
mcp() { # mcp <json-rpc body> -> $BODY
  BODY=$(curl -s "$BASE/mcp" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' --data "$1")
}

echo "comply smoke against $BASE"
curl -sf "$BASE/" > /dev/null || fail "server reachable" "Start it: pnpm db:migrate:local && pnpm dev (or set BASE)"

req POST /v1/signup '{}'
KEY=$(echo "$BODY" | jq -r .api_key)
check "signup returns a key" '[ "$CODE" = 201 ] && [ -n "$KEY" ] && [ "$KEY" != null ]' "$BODY"

req POST /v1/workspace '{"framework":"soc2","report":"type1"}'
check "create workspace (201)" '[ "$CODE" = 201 ] && [ "$(echo "$BODY" | jq -r .workspace.id | cut -c1-4)" = cws_ ]' "$BODY"
req POST /v1/workspace '{}'
check "again: the same one (200, existing)" '[ "$CODE" = 200 ] && [ "$(echo "$BODY" | jq -r .existing)" = true ]' "$BODY"

req GET /v1/readiness
check "readiness: GitHub controls missing until the scope names an org" '[ "$(echo "$BODY" | jq -r .counts.missing)" = 3 ]' "$BODY"

req PUT /v1/scope '{"github":{"org":"acme","repos":["acme/api"]},"company":{"domains":["acme.com"]}}'
check "set scope (version 1, in the ledger)" '[ "$(echo "$BODY" | jq -r .version)" = 1 ] && [ "$(echo "$BODY" | jq -r .ledger.seq)" = 2 ]' "$BODY"
req PUT /v1/scope '{"github":{"org":"acme","repos":["acme/api"]}}'
check "same scope again changes nothing" '[ "$(echo "$BODY" | jq -c .changed)" = "[]" ]' "$BODY"

req GET /v1/readiness
check "readiness: GitHub controls now wait on evidence" '[ "$(echo "$BODY" | jq -r .counts.unavailable)" = 3 ] && [ "$(echo "$BODY" | jq -r .ready)" = false ]' "$BODY"
check "readiness: report_markdown and agents_md" 'echo "$BODY" | jq -e ".report_markdown and .agents_md" > /dev/null' "$BODY"

req GET /v1/ledger/verify
check "ledger verifies (2 entries)" '[ "$(echo "$BODY" | jq -r .ok)" = true ] && [ "$(echo "$BODY" | jq -r .verified_entries)" = 2 ]' "$BODY"

mcp '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
check "MCP lists the tools" '[ "$(echo "$BODY" | jq "[.result.tools[].name] | index(\"get_readiness\") != null")" = true ]' "$BODY"
mcp '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"verify_ledger","arguments":{}}}'
check "MCP verify_ledger" '[ "$(echo "$BODY" | jq -r ".result.content[0].text" | jq -r .ok)" = true ]' "$BODY"

curl -sf "$BASE/llms.txt" | grep -q "GET /v1/readiness" && pass "llms.txt" || fail "llms.txt"
echo "all $PASS checks passed"
