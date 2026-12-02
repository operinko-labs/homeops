#!/usr/bin/env bash
# Follow agy's transcript of the newest agy-review task on this runner, one readable block per step.
# `agy-watch` follows the newest task; `agy-watch --next` waits for the next one to start (request a review after).
set -euo pipefail
if [ "$(id -un)" != runner ]; then exec su - runner -c "/usr/local/bin/agy-watch $*"; fi
brain=$HOME/.local/state/spider-antigravity/gemini/antigravity-cli/brain
newest() { ls -td "$brain"/*/ 2>/dev/null | head -1; }
dir=$(newest)
if [ "${1:-}" = --next ]; then
  echo "waiting for the next review to start (Ctrl-C to stop)..."
  while [ "$(newest)" = "$dir" ]; do sleep 2; done
  dir=$(newest)
fi
[ -n "$dir" ] || { echo "no agy transcript yet under $brain" >&2; exit 1; }
file=${dir}.system_generated/logs/transcript.jsonl
while [ ! -e "$file" ]; do sleep 1; done
echo "following $file (Ctrl-C to stop)"
tail -n +1 -F "$file" 2>/dev/null | jq -r --unbuffered '
  def cut(n): tostring | if length > n then .[0:n] + " …" else . end;
  "[\(.created_at[11:19])] \(.source) \(.type) \(.status)"
  + (if .thinking then "\n  thinking: " + (.thinking | cut(600) | gsub("\n"; "\n    ")) else "" end)
  + (if .tool_calls then "\n  tools: " + ([.tool_calls[] | (.name // .tool_name // "?") + " " + ((.args // .arguments // .input // "") | cut(200))] | join("\n         ")) else "" end)
  + (if .content then "\n  " + (.content | cut(800) | gsub("\n"; "\n  ")) else "" end)
  + (if .error then "\n  error: " + (.error | cut(400)) else "" end)'
