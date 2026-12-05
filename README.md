<p align="center"><img src="assets/banner.png" alt="yotsuburn" width="100%"></p>

<p align="center">
  <strong>Claude Code, Codex, and Antigravity quota + burn pace in the GNOME top bar — 100% local.</strong>
</p>

<p align="center">
  <a href="#install"><img src="https://img.shields.io/badge/GNOME%20Shell-45%E2%80%9350-4A86CF?logo=gnome&logoColor=white" alt="GNOME Shell 45–50"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-blue.svg" alt="License: GPL-3.0"></a>
</p>

<p align="center"><img src="assets/showcase.png" alt="yotsuburn in the GNOME Shell top bar and card popup menu" width="100%"></p>

- **Burn pace at a glance** — concentric 7d/5h rings & pace bars warn when you're burning faster than your window budget.
- **Multi-account profiles** — switch isolated personal/work profiles for Antigravity, Claude Code, and Codex from the popup.
- **Reset alerts** — desktop notification (with an optional custom picture) when a maxed-out account recovers.
- **100% local** — reads CLI caches and session files directly; no extra API keys or background polling.

## Burn pace

<p align="center"><img src="assets/pace-guide.png" alt="How to read the concentric 7d/5h rings, two-zone pace bars, and burn states" width="100%"></p>

## Install

Requires GNOME Shell 45–50 (`jq` for statusline scripts).

```bash
git clone https://github.com/sotsuba/yotsuburn.git ~/.local/share/gnome-shell/extensions/yotsuburn@sotsuba
gnome-extensions enable yotsuburn@sotsuba
```

Log out and back in on Wayland (or `Alt+F2` → `r` on X11), then enable your agents under `⚙`:

| Agent | Setup |
| --- | --- |
| **Codex** | Automatic (reads `~/.codex/sessions`) |
| **Antigravity** | Click **+ Add** or **Import current account** in the popup |
| **Claude Code** | Add to `~/.claude/statusline.sh`:<br>`rl=$(jq -c '.rate_limits // empty' <<<"$input")`<br>`[ -n "$rl" ] && printf '%s\n' "$rl" > ~/.cache/claude-quota.json` |

## Multiple accounts & alerts

Manage isolated accounts directly in the popup — no config files needed:

- **+ Add** — opens a terminal to sign in once and save a named profile (`agy`, `claude`, or `codex`).
- **Import current account** *(Antigravity)* — copies your existing `agy` login without signing in again.
- **Open** — picks a project folder and launches that account in a terminal.
- **Refresh quota** *(Antigravity)* — runs `agy -p /usage` on demand (no automatic polling).
- **Reset notifications** — fires when a hit limit resets; customize the icon via `⚙ → Notification picture…`.

Prefer the terminal? Use `./scripts/yotsu` directly:

```bash
./scripts/yotsu agy import-current personal   # or: ./scripts/yotsu agy add work
./scripts/yotsu agy use work                  # set default profile
./scripts/yotsu agy                           # launch default profile in current dir
./scripts/yotsu agy quota                     # refresh all saved agy profiles
```

<details>
<summary>Advanced: profile internals, requirements & manual JSON sources</summary>

### Requirements & isolation

- **Managed `agy` profiles** require `python3`, `agy`, `jq`, and a terminal (`xdg-terminal-exec`, GNOME Terminal, Console, or `xterm`) on `PATH`. Set `YOTSUBURN_AGY_BINARY` if `agy` is elsewhere.
- **Keyring import** (`Import current account`) reads the desktop keyring first and falls back to the token file. Debian/Ubuntu needs `python3-gi` and `gir1.2-secret-1`. Conversation history and MCP config from `~/.gemini` are not copied.
- **Profile storage**: profiles live under `$XDG_DATA_HOME/yotsuburn/` (`~/.local/share/yotsuburn/`), with isolated `CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `agy` home (with Linux Secret Service disabled for child `agy` launches so the desktop login never overrides a profile).
- **Shared AGY settings**: new and imported profiles link to `~/.gemini/antigravity-cli/settings.json` in your normal home. Edit this file once for all AGY accounts. Credentials, history and quota stay isolated. On launch or quota refresh, the manager repairs a missing/replaced link and preserves private settings as `settings.json.backup-<timestamp>`; it does not merge these backups automatically.
- **Safety & lifecycle**: running sessions keep their original account when you switch defaults. **Refresh quota** uses a 30s timeout per profile, skips busy profiles, and keeps the last known quota on failure. Removing a profile moves it to `removed/` without revoking the login.
- **Claude & Codex managed profiles**: quota updates while you use that profile (no refresh/import). Your normal `~/.claude` or `~/.codex` shows as `default` until you add a managed profile.

### Manual quota sources (`~/.config/yotsuburn/prefs.json`)

To track custom directories or cache files manually instead of managed profiles, define `accounts` per provider (which replaces that provider's default source):

```json
{
  "accounts": {
    "codex": [
      {"name": "Personal", "path": "~/.codex/sessions"},
      {"name": "Work", "path": "~/.codex-work/sessions"}
    ]
  }
}
```

Launch custom profiles with `CODEX_HOME="$HOME/.codex-work" codex`, separate statusline cache files for Claude Code, or `YOTSUBURN_AGY_CACHE="$HOME/.cache/agy-work.json" agy` for Antigravity.

</details>

## License

Licensed under the [GNU General Public License v3.0](LICENSE).
