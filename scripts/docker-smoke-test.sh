#!/usr/bin/env bash
# Builds the Docker image and checks that the API, the worker and the MCP server run in it.
# Uses its own Compose project, so it doesn't touch containers or data you already have.
set -euo pipefail
cd "$(dirname "$0")/.."

export COMPOSE_PROJECT_NAME=sla-smoke-test
export PORT=13000 WORKER_PORT=13100
api_key=$(openssl rand -hex 32)
export API_KEYS="smoke:$api_key" API_AUTH=
WORKER_API_TOKEN=$(openssl rand -hex 32)
WEBHOOK_SECRET="whsec_$(openssl rand -base64 32)"
export WORKER_API_TOKEN WEBHOOK_SECRET
# Nothing listens here: the ticket below has no milestone due, so nothing is sent.
export WEBHOOK_URL=http://127.0.0.1:9/ SLACK_WEBHOOK_URL= WORKER_TARGETS_FILE= JIRA_CONFIG_FILE= JIRA_WEBHOOK_SECRET=

api=http://127.0.0.1:$PORT
worker=http://127.0.0.1:$WORKER_PORT
compose() { docker compose --profile worker --profile mcp "$@"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
step() { echo "--- $*"; }

# expect <status> <curl arguments...>
expect() {
  local want=$1 got
  shift
  got=$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$@")
  [ "$got" = "$want" ] || fail "expected HTTP $want but got $got: ${*: -1}"
}

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    compose logs --no-color --tail 50 || true
  fi
  compose down --volumes --timeout 5 >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

step 'Build the image'
compose build

step 'Start the API and the worker, and wait until both are healthy'
compose up --detach --no-build --wait --wait-timeout 90 api worker
for service in api worker; do
  [ "$(compose exec -T "$service" id -u)" != 0 ] || fail "$service runs as root"
done

step 'Use the API'
opened=$(date -u +%Y-%m-%dT%H:%M:%SZ)
events="[{\"eventKey\":\"evt-1\",\"type\":\"OPENED\",\"timestamp\":\"$opened\"}]"
ticket="{\"policyId\":\"standard-us-business\",\"ticket\":{\"ticketId\":\"SMOKE-1\",\"asOfUtc\":\"$opened\",\"events\":$events}}"
expect 401 -H 'content-type: application/json' -d "$ticket" "$api/api/v1/sla/evaluate"
expect 200 -H 'content-type: application/json' -H "authorization: Bearer $api_key" \
  -d "$ticket" "$api/api/v1/sla/evaluate"

step 'Store a ticket in the worker, and find it again in a new container'
auth="authorization: Bearer $WORKER_API_TOKEN"
expect 200 -H 'content-type: application/json' -H "$auth" \
  -d "{\"policyId\":\"standard-us-business\",\"events\":$events}" \
  "$worker/api/v1/tickets/SMOKE-1/events"
compose up --detach --no-build --wait --wait-timeout 90 --force-recreate worker
expect 200 -H "$auth" "$worker/api/v1/tickets/SMOKE-1"

step 'Ask the MCP server for its tools'
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke-test","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' |
  timeout 30 docker compose --profile mcp run --rm --no-deps -T mcp |
  grep '"id":2' | grep -q '"tools":\[{' || fail 'the MCP server did not list its tools'

step 'Stop, and check that both shut down by themselves'
compose stop api worker
for service in api worker; do
  code=$(docker inspect --format '{{.State.ExitCode}}' "$(compose ps --all --quiet "$service")")
  [ "$code" = 0 ] || fail "$service exited with code $code when stopped"
done

echo 'The Docker image works.'
