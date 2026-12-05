#!/usr/bin/env bash
# Claude Code statusline script for yotsuburn profiles: writes .rate_limits to
# $YOTSUBURN_CLAUDE_CACHE (each profile's quota.json, set by scripts/yotsu) and
# prints a compact status line. Falls back to ~/.cache/claude-quota.json.
set -u

input=$(cat)
cache_file="${YOTSUBURN_CLAUDE_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/claude-quota.json}"
cache_dir=$(dirname -- "$cache_file")

rl=$(jq -c '.rate_limits // empty' <<<"$input" 2>/dev/null || true)
if [ -n "$rl" ]; then
  mkdir -p "$cache_dir"
  tmp=$(mktemp "$cache_dir/claude-quota.XXXXXX" 2>/dev/null || true)
  if [ -n "$tmp" ]; then
    if printf '%s\n' "$rl" >"$tmp" && mv -f "$tmp" "$cache_file"; then
      :
    else
      rm -f "$tmp"
    fi
  fi
fi

model=$(jq -r '.model.display_name // .model.id // empty' <<<"$input" 2>/dev/null || true)
[ -n "$model" ] && printf '\033[0;36m%s\033[0m' "$model"
exit 0
