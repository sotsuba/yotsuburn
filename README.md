<p align="center"><img src="assets/banner.png" alt="yotsuburn" width="100%"></p>

<p align="center"><img src="assets/showcase.png" alt="yotsuburn in the GNOME Shell top bar and card popup menu" width="100%"></p>
<p align="center"><sub>Claude Code, Codex, and Antigravity quota + burn pace in the GNOME top bar</sub></p>

## Burn pace

<p align="center"><img src="assets/pace-guide.png" alt="How to read the concentric 7d/5h rings, two-zone pace bars, and burn states" width="100%"></p>

## Architecture

<p align="center"><img src="assets/architecture.png" alt="Local-only architecture: CLI caches, Codex session logs, and prefs.json watched by yotsuburn@sotsuba" width="100%"></p>

## Install

Requires GNOME Shell 45–50 (`jq` for statusline scripts).

```bash
git clone https://github.com/sotsuba/yotsuburn.git ~/.local/share/gnome-shell/extensions/yotsuburn@sotsuba
gnome-extensions enable yotsuburn@sotsuba
```

Log out and back in on Wayland (or `Alt+F2` → `r` on X11), then pick your agents via `⚙` in the popup (`~/.config/yotsuburn/prefs.json`):

- **Codex** — automatic (reads `~/.codex/sessions`).
- **Antigravity** — point `statusLine.command` in `~/.gemini/antigravity-cli/settings.json` to:
  ```
  ~/.local/share/gnome-shell/extensions/yotsuburn@sotsuba/antigravity-statusline.sh
  ```
- **Claude Code** — add to your statusline script (`~/.claude/statusline.sh`):
  ```bash
  rl=$(jq -c '.rate_limits // empty' <<<"$input")
  [ -n "$rl" ] && printf '%s\n' "$rl" > ~/.cache/claude-quota.json
  ```
