#!/usr/bin/env bash

INPUT=$(cat)
USAGE_DIR="$HOME/.claude/usage"
USAGE=$(echo "$INPUT" | jq -c 'select(.rate_limits) | {fetchedAt: (now * 1000 | floor), five_hour: .rate_limits.five_hour, seven_day: .rate_limits.seven_day}')
if [ -n "$USAGE" ] && mkdir -p "$USAGE_DIR" && TMP=$(mktemp "$USAGE_DIR/.claude.XXXXXX"); then
  { echo "$USAGE" > "$TMP" && mv "$TMP" "$USAGE_DIR/claude.json"; } || rm -f "$TMP"
fi

MODEL=$(echo "$INPUT" | jq -r '.model.display_name // "Unknown"')
BRANCH=$(git -c gc.autodetach=false -c advice.detachedHead=false rev-parse --abbrev-ref HEAD 2>/dev/null || echo "no-git")
COST_USD=$(echo "$INPUT" | jq -r '.cost.total_cost_usd // 0')
COST=$(printf "\$%.2f" "$COST_USD")
DIR=$(echo "$INPUT" | jq -r '.workspace.current_dir // "~"')
DIR="${DIR/#$HOME/~}"
echo "🤖 $MODEL | 🌿 $BRANCH | 💰 $COST | 📁 $DIR"
