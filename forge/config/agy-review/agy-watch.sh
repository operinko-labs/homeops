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
if [ "$compact" = yes ]; then
  # A planner step lists its tool calls; the steps after it are their results, in the same order. Track the calls so
  # an error names the call it belongs to ("read_file AGENTS.md: file does not exist").
  tail -n +1 -F "$file" 2>/dev/null | jq -rn --unbuffered '
    def short: gsub("/home/runner/.local/state/spider-antigravity/worktrees/[^/]+/"; "");
    def call: (.name // .tool_name // "?") + " "
      + ((.args // .arguments // .input // "") | if type == "object" then [.[] | tostring | gsub("^\"|\"$"; "")] | join(" ") else tostring end | short);
    def indent: tostring | sub("[ \t\n]+$"; "") | gsub("[ \t]*\n[ \t]*"; "\n   ");
    foreach inputs as $s ({queue: [], call: null};
      if ($s.tool_calls // [] | length) > 0 then {queue: $s.tool_calls, call: null}
      elif $s.type == "USER_INPUT" or $s.type == "PLANNER_RESPONSE" then .call = null
      else {queue: .queue[1:], call: .queue[0]}
      end;
      ($s.created_at // "" | .[11:19]) as $t
      | [ ($s.thinking // empty | "💭 " + indent),
          ($s.tool_calls // [] | .[] | "→ " + call),
          (if $s.type == "PLANNER_RESPONSE" and $s.content then "💬 " + ($s.content | tostring | indent) else empty end),
          (if $s.error then "⚠ " + (if .call then (.call | call) + ": " else "" end) + ($s.error | tostring) else empty end)
        ]
      | select(length > 0 and $s.type != "USER_INPUT") | map("[\($t)] " + .) | join("\n"))'
else
  tail -n +1 -F "$file" 2>/dev/null | jq -r --unbuffered '
    def cut(n): tostring | if length > n then .[0:n] + " …" else . end;
    "[\(.created_at[11:19])] \(.source) \(.type) \(.status)"
    + (if .thinking then "\n  thinking: " + (.thinking | gsub("\n"; "\n    ")) else "" end)
    + (if .tool_calls then "\n  tools: " + ([.tool_calls[] | (.name // .tool_name // "?") + " " + ((.args // .arguments // .input // "") | cut(200))] | join("\n         ")) else "" end)
    + (if .content then "\n  " + (.content | cut(800) | gsub("\n"; "\n  ")) else "" end)
    + (if .error then "\n  error: " + (.error | cut(400)) else "" end)'
fi
