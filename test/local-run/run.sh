#!/bin/sh
# Runs the local agent, asks it one question whose run is killed once, and prints what was left behind.
# Usage: ./run.sh [question]   ("always" in the question makes every delivery die, to see the give-up)
cd "$(dirname "$0")" || exit 1
PORT=${PORT:-8795}
URL=http://localhost:$PORT
rm -rf .wrangler
WRANGLER_HIDE_BANNER=true ../../node_modules/.bin/wrangler dev --local --port "$PORT" > dev.log 2>&1 &
WRANGLER=$!
# Wrangler stops its runtime processes itself when asked to end.
stop() { kill "$WRANGLER" 2>/dev/null; wait "$WRANGLER" 2>/dev/null; }
trap stop EXIT
for _ in $(seq 1 30); do curl -s -m 2 -o /dev/null "$URL/test/state" && break; sleep 1; done
curl -s -m 5 "$URL/test/ask?text=${1:-go}"; echo
sleep "${WAIT:-12}"
echo "--- consumer log"; grep -E 'delivery|simulated kill|skipped|waits|job failed' dev.log
echo "--- state"; curl -s -m 5 "$URL/test/state"; echo
