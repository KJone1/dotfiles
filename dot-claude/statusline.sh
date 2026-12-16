#!/usr/bin/env bash

USAGE_DIR="$HOME/.claude/usage"
IFS=$'\t' read -r MODEL COST_USD DIR USAGE < <(jq -r '[
  .model.display_name // "Unknown",
  (.cost.total_cost_usd // 0 | tostring),
  .workspace.current_dir // "~",
  (if .rate_limits then {fetchedAt: (now * 1000 | floor), five_hour: .rate_limits.five_hour, seven_day: .rate_limits.seven_day} | tojson else "" end)
] | join("\t")')
if [ -n "$USAGE" ] && mkdir -p "$USAGE_DIR" && TMP=$(mktemp "$USAGE_DIR/.claude.XXXXXX"); then
  { echo "$USAGE" > "$TMP" && mv "$TMP" "$USAGE_DIR/claude.json"; } || rm -f "$TMP"
fi

BRANCH=$(git -c gc.autodetach=false -c advice.detachedHead=false rev-parse --abbrev-ref HEAD 2>/dev/null || echo "no-git")
COST=$(printf "\$%.2f" "$COST_USD")
DIR="${DIR/#$HOME/~}"
echo "🤖 $MODEL | 🌿 $BRANCH | 💰 $COST | 📁 $DIR"
