#!/bin/sh
# Delete one of the AI spend bot's messages in #ai-spend from Stan's laptop.
# Usage: scripts/delete-message.sh <message ts or Slack permalink> [channel id]
# The admin token is read from ~/.config/fleet-garden-spend/admin_token (never printed).
set -eu
arg=${1:?message ts or permalink}
case $arg in
  *slack.com/archives/*) ts=$(printf %s "$arg" | sed -E 's#.*/p([0-9]{10})([0-9]{6}).*#\1.\2#') ;;
  *) ts=$arg ;;
esac
channel=${2:-}
token=$(cat ~/.config/fleet-garden-spend/admin_token)
body=$(printf '{"ts":"%s"%s}' "$ts" "${channel:+,\"channel\":\"$channel\"}")
curl -sS -X POST "${SPEND_WORKER_URL:-https://fleet-garden-spend.stan-936.workers.dev}/admin/delete" \
  -H "authorization: Bearer $token" -H 'content-type: application/json' --data "$body"
echo
