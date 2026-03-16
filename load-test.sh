#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-}"
DURATION_SECONDS="${DURATION_SECONDS:-30}"

if [ -z "$BASE_URL" ]; then
  if curl -s -o /dev/null -w "%{http_code}" http://localhost:8080/health | grep -q "200"; then
    BASE_URL="http://localhost:8080"
  else
    BASE_URL="http://api:8080"
  fi
fi

count_status() {
  local tier="$1"
  local iterations="$2"
  local sleep_seconds="$3"

  local ok=0
  local too_many=0
  local unavailable=0
  local other=0

  for _ in $(seq 1 "$iterations"); do
    status=$(curl -s -o /dev/null -w "%{http_code}" -H "X-Tenant-Tier: ${tier}" "${BASE_URL}/api/data")
    case "$status" in
      200) ok=$((ok+1)) ;;
      429) too_many=$((too_many+1)) ;;
      503) unavailable=$((unavailable+1)) ;;
      *) other=$((other+1)) ;;
    esac
    sleep "$sleep_seconds"
  done

  echo "${tier}: 200=${ok} 429=${too_many} 503=${unavailable} other=${other}"
}

run_free_burst() {
  local requests_per_second=40
  local total_requests=$((requests_per_second * DURATION_SECONDS))
  local ok=0
  local too_many=0
  local unavailable=0
  local other=0

  echo "Starting free-tier burst: ${total_requests} requests over ${DURATION_SECONDS}s"

  for _ in $(seq 1 "$total_requests"); do
    status=$(curl -s -o /dev/null -w "%{http_code}" -H "X-Tenant-Tier: free" "${BASE_URL}/api/data")
    case "$status" in
      200) ok=$((ok+1)) ;;
      429) too_many=$((too_many+1)) ;;
      503) unavailable=$((unavailable+1)) ;;
      *) other=$((other+1)) ;;
    esac
  done

  echo "free: 200=${ok} 429=${too_many} 503=${unavailable} other=${other}"
}

echo "Base URL: ${BASE_URL}"
echo "Running concurrent mixed-tier load test..."

run_free_burst &
FREE_PID=$!

count_status "pro" "$DURATION_SECONDS" 1 &
PRO_PID=$!

count_status "enterprise" "$DURATION_SECONDS" 1 &
ENT_PID=$!

wait "$FREE_PID"
wait "$PRO_PID"
wait "$ENT_PID"

echo "\nCurrent bulkhead metrics:"
curl -s "${BASE_URL}/metrics/bulkheads" | tr -d '\n'
echo
