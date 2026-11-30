<p align="center"><img src="assets/banner.png" alt="yotsuburn" width="100%"></p>

<p align="center"><img src="assets/showcase.png" alt="yotsuburn in the GNOME Shell top bar and card popup menu" width="100%"></p>
<p align="center"><sub>Claude Code, Codex, and Antigravity quota + burn pace in the GNOME top bar</sub></p>

## Burn pace

<p align="center"><img src="assets/pace-guide.png" alt="How to read the concentric 7d/5h rings, two-zone pace bars, and burn states" width="100%"></p>

## Architecture

<p align="center"><img src="assets/architecture.png" alt="Local-only architecture: CLI caches, Codex session logs, and prefs.json watched by yotsuburn@sotsuba" width="100%"></p>

## Install

GNOME Shell 45–50 (`jq` for statusline scripts).

```bash
ln -s "$PWD" ~/.local/share/gnome-shell/extensions/yotsuburn@sotsuba
gnome-extensions enable yotsuburn@sotsuba
```

- **Providers** — toggle Claude Code / Codex / Antigravity via `⚙` in the popup (or edit `~/.config/yotsuburn/prefs.json`)
- **Codex** — automatic (`~/.codex/sessions`)
- **Antigravity** — set statusline command to `~/.local/share/gnome-shell/extensions/yotsuburn@sotsuba/antigravity-statusline.sh`
- **Claude Code** — cache `.rate_limits` to `~/.cache/claude-quota.json` from your statusline script
