<p align="center"><img src="assets/banner.png" alt="yotsuburn" width="100%"></p>

<p align="center"><img src="assets/showcase.png" alt="yotsuburn in the GNOME Shell top bar and card popup menu" width="100%"></p>
<p align="center"><sub>Claude Code, Codex, and Antigravity quota + burn pace in the GNOME top bar</sub></p>

## Burn pace

<p align="center"><img src="assets/pace-guide.png" alt="How to read the concentric 7d/5h rings, two-zone pace bars, and burn states" width="100%"></p>

## Install

Requires GNOME Shell 45–50 (`jq` for statusline scripts).

```bash
git clone https://github.com/sotsuba/yotsuburn.git ~/.local/share/gnome-shell/extensions/yotsuburn@sotsuba
gnome-extensions enable yotsuburn@sotsuba
```

Log out and back in on Wayland (or `Alt+F2` → `r` on X11), then pick your agents via `⚙` in the popup (`~/.config/yotsuburn/prefs.json`):

- **Codex** — automatic (reads `~/.codex/sessions`).
- **Antigravity** — add accounts with **+ Add** in the popup (see [Managed Antigravity profiles](#managed-antigravity-profiles)).
- **Claude Code** — add to your statusline script (`~/.claude/statusline.sh`):
  ```bash
  rl=$(jq -c '.rate_limits // empty' <<<"$input")
  [ -n "$rl" ] && printf '%s\n' "$rl" > ~/.cache/claude-quota.json
  ```

## Multiple accounts

### Managed Antigravity profiles

The popup includes **Antigravity accounts** with **+ Add**, **Refresh quota**,
and an account selector. Add opens a terminal: choose a short profile name,
complete the normal Antigravity login, then exit `agy` to save the account.
Sign in once per profile. Python 3, `agy`, `jq`, and a supported terminal
(`xdg-terminal-exec`, GNOME Terminal, Console, or xterm) must be on PATH.
If automatic browser opening fails, open the login URL in your usual browser.

Already signed in to `agy`? Click **Import current account** to save that login
as `imported` (or `imported-2`, etc.) without signing in again. The manager reads
the existing desktop keyring credential first, then falls back to the token file
if no keyring item exists. Keyring import requires `python3-gi` and
`gir1.2-secret-1` on Debian/Ubuntu; your desktop may ask you to unlock the keyring.
It copies the credential into a private managed profile, links the shared CLI
settings and sets up its quota writer. Your current session and settings stay intact.
Conversation history and MCP configuration files are not imported.

Click an account name to make it the default for new managed launches. **Open**
asks for a folder (starting at that account's last choice) and launches the
account in a terminal there. Running sessions keep their original
account; selecting a different default does not interrupt them. **Remove…**
opens a terminal and requires typing the profile name to confirm.

The same manager is available from the repository (or installed extension):

```bash
./scripts/yotsu agy add personal
./scripts/yotsu agy import-current personal  # alternative: reuse your existing login
./scripts/yotsu agy add work
./scripts/yotsu agy list
./scripts/yotsu agy use work
./scripts/yotsu agy                 # default profile, current project directory
./scripts/yotsu agy run personal -- --continue
./scripts/yotsu agy quota           # refresh all saved profiles
./scripts/yotsu agy remove work     # interactive confirmation
```

Profiles live under `$XDG_DATA_HOME/yotsuburn/agy` (normally
`~/.local/share/yotsuburn/agy`). Each has an isolated home, history, credential
and quota report. New and imported profiles share your normal
`~/.gemini/antigravity-cli/settings.json` through symlinks. Edit that file once
for all AGY accounts. On launch or quota refresh, the manager repairs missing
or replaced links, saving private files as `settings.json.backup-<timestamp>`
without merging them automatically. MCP configuration is still per profile.
The manager disables the shared Linux Secret Service connection for its `agy`
children so the desktop account does not override the selected profile. These
isolated profiles apply to managed launches; invoking `agy` directly continues
to use your existing setup. Existing accounts and quota sources are preserved.

Managed quota cards are discovered automatically, alongside manually configured
sources. Quota updates from each session's statusline, or from **Refresh quota**;
there is no automatic network polling. Refresh uses `agy -p /usage` with a
30-second timeout per account. A busy profile is skipped with an error rather
than launching a second process against its credential. Failed refreshes retain
the previous quota and its timestamp.

Removal moves a profile into the manager's private `removed/` directory. It
retains credentials for recovery and does not revoke the Google login. Profile
directories and files are private to your user. Set `YOTSUBURN_AGY_BINARY` to an
absolute executable path if `agy` is not available on the desktop's PATH.

### Managed Claude Code and Codex profiles

**Claude accounts** and **Codex accounts** work the same way: **+ Add** opens a
terminal (Claude: run `/login`, then exit; Codex: finish `codex login`), **Open**
starts the CLI in that profile, **×** removes it. Each profile is its own
`CLAUDE_CONFIG_DIR` or `CODEX_HOME` under `~/.local/share/yotsuburn/`, and its
quota updates only while you use it (there is no refresh or import). Your normal
`~/.claude` / `~/.codex` account still shows as `default`.

### Manually configured quota sources

Give each account a short display name and a separate local quota source in
`~/.config/yotsuburn/prefs.json`. For example, to compare two Codex accounts:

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

Launch the Work profile with `CODEX_HOME="$HOME/.codex-work" codex` and sign in
to that account there. Each profile needs a session with a quota report.

Use the same list format under `claude` or `antigravity`. For Claude Code,
point each profile's statusline writer (shown above) at its own JSON file and
set the account's `path` to that file. For Antigravity, launch each profile
with a distinct output path, for example
`YOTSUBURN_AGY_CACHE="$HOME/.cache/agy-work.json" agy`, and use
`~/.cache/agy-work.json` as its source.

An account list replaces that provider's default source. Include the default
path in the list to keep tracking it. Providers without a list keep their
usual source. Changes reload automatically. Each reporting account gets its
own named top-bar indicator and popup card, and the provider switch controls
all of its accounts. The extension reads CLI reports locally, so each account
shows its most recently reported quota.
