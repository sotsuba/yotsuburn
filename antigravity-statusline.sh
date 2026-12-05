#!/usr/bin/env bash
# Antigravity CLI statusline script: writes quota telemetry to $YOTSUBURN_AGY_CACHE (each
# managed profile's quota.json, set by scripts/yotsu) for the GNOME extension, and prints
# a compact status line for the TUI. Falls back to ~/.cache/antigravity-quota.json.
set -u

input=$(cat)
cache_file="${YOTSUBURN_AGY_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/antigravity-quota.json}"
cache_dir=$(dirname -- "$cache_file")

mapfile -t fields < <(jq -r '
  def quota_obj:
    if (.quota | type) == "object" and (.quota | length) > 0 then
      {
        quota: .quota,
        plan_tier: (.plan_tier // null),
        email: (.email // null),
        model: (.model.display_name // .model.id // null),
        updated_at: (now | floor)
      }
    else
      null
    end;
  def bucket_tag(k):
    if k == "gemini-5h" then "Gem5h"
    elif k == "gemini-weekly" then "Gem7d"
    elif k == "3p-5h" then "3P5h"
    elif k == "3p-weekly" then "3P7d"
    else k
    end;
  def quota_str:
    if (.quota | type) == "object" then
      [ .quota | to_entries[]
        | select(.value.disabled != true)
        | select((.value.remaining_fraction // null) != null)
        | "\(bucket_tag(.key)):\((.value.remaining_fraction * 100) | floor)%"
      ] | join(" ")
    else
      ""
    end;
  (quota_obj | if . == null then "" else tojson end),
  (.model.display_name // .model.id // "" | gsub("[\r\n]+"; " ")),
  (.context_window.used_percentage // "" | tostring),
  quota_str
' <<<"$input" 2>/dev/null || true)

payload="${fields[0]:-}"
model="${fields[1]:-}"
ctx_pct="${fields[2]:-}"
quota_summary="${fields[3]:-}"

if [ -n "${payload:-}" ]; then
  mkdir -p "$cache_dir"
  tmp=$(mktemp "$cache_dir/antigravity-quota.XXXXXX" 2>/dev/null || true)
  if [ -n "$tmp" ]; then
    if printf '%s\n' "$payload" >"$tmp" && mv -f "$tmp" "$cache_file"; then
      :
    else
      rm -f "$tmp"
    fi
  fi
fi

if [ "${AGY_STATUSLINE_QUIET:-0}" = "1" ]; then
  exit 0
fi

parts=()
[ -n "${model:-}" ] && parts+=("$model")
if [ -n "${ctx_pct:-}" ] && [ "$ctx_pct" != "null" ]; then
  ctx_int=${ctx_pct%.*}
  parts+=("ctx ${ctx_int:-0}%")
fi
[ -n "${quota_summary:-}" ] && parts+=("$quota_summary left")

if [ "${#parts[@]}" -gt 0 ]; then
  printf '\033[0;36m%s\033[0m' "${parts[0]}"
  for ((i = 1; i < ${#parts[@]}; i++)); do
    printf ' \033[0;90m·\033[0m %s' "${parts[$i]}"
  done
fi
exit 0
