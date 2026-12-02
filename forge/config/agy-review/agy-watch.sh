#!/usr/bin/env bash
# Follow agy's transcript of an agy-review task on this runner, one readable block per step.
#   agy-watch            follow the newest task's transcript
#   agy-watch --next     wait for a task that starts after this command, then follow it
#   agy-watch --compact  thinking, tool calls, answers and errors only (no file contents agy read); agy-review runs
#                        `agy-watch --next --compact` next to the delegate so the Actions job log streams it
set -euo pipefail
if [ "$(id -un)" != runner ]; then exec su - runner -c "/usr/local/bin/agy-watch $*"; fi
next=no compact=no
for arg in "$@"; do
  case "$arg" in
    --next) next=yes ;;
    --compact) compact=yes ;;
    *) echo "usage: agy-watch [--next] [--compact]" >&2; exit 2 ;;
  esac
done
brain=$HOME/.local/state/spider-antigravity/gemini/antigravity-cli/brain
if [ "$next" = yes ]; then
  since=$(mktemp); trap 'rm -f "$since"' EXIT
  [ "$compact" = yes ] || echo "waiting for the next review to start (Ctrl-C to stop)..."
  dir=""
  while [ -z "$dir" ]; do
    dir=$(find "$brain" -mindepth 1 -maxdepth 1 -type d -newer "$since" 2>/dev/null | head -1)
    [ -n "$dir" ] || sleep 1
  done
  dir=$dir/
else
  dir=$(ls -td "$brain"/*/ 2>/dev/null | head -1)
fi
[ -n "$dir" ] || { echo "no agy transcript yet under $brain" >&2; exit 1; }
file=${dir}.system_generated/logs/transcript.jsonl
while [ ! -e "$file" ]; do sleep 1; done
[ "$compact" = yes ] || echo "following $file (Ctrl-C to stop)"
tail -n +1 -F "$file" 2>/dev/null | jq -r --unbuffered --arg compact "$compact" '
  def cut(n): tostring | if length > n then .[0:n] + " …" else . end;
  def short: gsub("/home/runner/.local/state/spider-antigravity/worktrees/[^/]+/"; "");
  if $compact == "yes" then
    if .type == "USER_INPUT" then empty
    else
      (.created_at // "" | .[11:19]) as $t
      | ([ (if .thinking then "💭 " + (.thinking | cut(500) | gsub("\\s*\n\\s*"; " ")) else empty end),
         (.tool_calls // [] | .[] | "→ " + (.name // .tool_name // "?") + " "
           + ((.args // .arguments // .input // "") | if type == "object" then [.[] | tostring | gsub("^\"|\"$"; "")] | join(" ") else tostring end | short | cut(160))),
         (if .type == "PLANNER_RESPONSE" and .content then "💬 " + (.content | cut(600) | gsub("\n"; "\n   ")) else empty end),
         (if .error then "⚠ " + (.error | cut(300)) else empty end)
       ] | select(length > 0) | map("[\($t)] " + .) | join("\n"))
    end
  else
    "[\(.created_at[11:19])] \(.source) \(.type) \(.status)"
    + (if .thinking then "\n  thinking: " + (.thinking | cut(600) | gsub("\n"; "\n    ")) else "" end)
    + (if .tool_calls then "\n  tools: " + ([.tool_calls[] | (.name // .tool_name // "?") + " " + ((.args // .arguments // .input // "") | cut(200))] | join("\n         ")) else "" end)
    + (if .content then "\n  " + (.content | cut(800) | gsub("\n"; "\n  ")) else "" end)
    + (if .error then "\n  error: " + (.error | cut(400)) else "" end)
  end'
