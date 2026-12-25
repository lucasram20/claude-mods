# agent-bridge CLI Installer (Ink + TypeScript)

[![Release / agent-bridge CLI](https://github.com/lucasram20/claude-mods/actions/workflows/release-agent-bridge-cli.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/release-agent-bridge-cli.yml)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-2563EB)](#quick-install--update)

Interactive **TypeScript + Ink** installer & updater CLI for the unified **Agent Bridge** — installs, updates, and manages **Google Antigravity (isolated ACP)**, **Kiro (ACP v3)**, and **Claude Code (`stream-json`)** as native model providers in **OpenCode** and **Pi**, plus bundles the unified **Claude Code MCP plugin** (`claude/`, `.claude-plugin/`, `commands/`).

> **Scope:** Installs and updates **only** Agent Bridge (`agy-acp`, `kiro-acp`, `claude-acp`, and the Claude Code MCP runtime under `~/.agent-bridge/runtime`). `statusline`, `better-diff`, and `~/.claude/settings.json` are never touched.

## Quick Install & Update

Run the same command on **Windows**, **macOS**, or **Linux** to install **or** update:

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.ps1 | iex
```

### macOS (bash / zsh)

```bash
curl -fsSL https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.sh | sh
```

### Linux (bash / zsh / sh)

```bash
curl -fsSL https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.sh | sh
```

### Smart Version Detection & Auto-Update

Every platform installer script shows live step-by-step progress (`[1/4]`–`[4/4]`):

1. Checks Node.js 20+ and queries the latest `agent-bridge-v*` release on GitHub (never interfering with `statusline`'s `v*` releases).
2. Compares against your locally installed version (`~/.agent-bridge/version.json`):
   - **Already on the latest version**: skips re-downloading and verifies your configured OpenCode / Pi plugin is synced.
   - **Newer version available**: downloads the platform archive, verifies its SHA-256 checksum against `SHA256SUMS.txt`, updates `~/.agent-bridge/runtime`, and automatically updates whichever host(s) (**OpenCode**, **Pi**, or both) already have Agent Bridge configured (leaving unconfigured hosts untouched).
   - **Fresh install**: installs the `agent-bridge` command and launches the interactive Ink TUI with a real-time environment loader so you can pick OpenCode, Pi, or both and sign in.

## CLI Commands & Flags

| Command | Description |
| --- | --- |
| `agent-bridge` | Launch the interactive Ink TUI with live step-by-step environment checks, install/update wizard, isolated Antigravity sign-in, Kiro sign-in, disconnect, and uninstall |
| `agent-bridge --install [all\|opencode\|pi]` | Non-interactive install: auto-discovered OpenCode plugin (`~/.config/opencode/plugins/agent-bridge/`, safe alongside Larp/external `opencode.json` writers) & Pi settings backup/patch |
| `agent-bridge --update [--force]` | Detects installed OpenCode / Pi plugin(s) and updates only if a newer version is available (skips if already up to date) |
| `agent-bridge --uninstall [all\|opencode\|pi]` | Removes only Agent Bridge entries from OpenCode / Pi configs |
| `agent-bridge --status [--json]` | Prints detected OpenCode, Pi, Antigravity, Kiro & Claude Code status and installed version |
| `agent-bridge --version` | Prints installed CLI version |

### Environment Variables (Bootstrap Scripts)

| Variable | Description |
| --- | --- |
| `AGENT_BRIDGE_VERSION` | Pin a specific release tag (e.g. `agent-bridge-v0.1.3`) |
| `AGENT_BRIDGE_HOME` | Override install/profile folder (default: `~/.agent-bridge`) |
| `AGENT_BRIDGE_FORCE=1` | Force re-download and reinstall even when already on the latest version |
| `AGENT_BRIDGE_NO_LAUNCH=1` | Install/update the CLI without launching the interactive Ink TUI afterwards |

## Local Development

```sh
cd agent-bridge/cli
npm ci
npm run check
node dist/cli.mjs
```
