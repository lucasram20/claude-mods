# agent-bridge for OpenCode

[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![Host](https://img.shields.io/badge/Host-OpenCode%20v2-111827?logo=terminal&logoColor=white)](https://opencode.ai)
[![Protocol](https://img.shields.io/badge/Protocol-ACP%20JSON--RPC%202.0-2563EB)](#)

OpenCode v2 server + native CLI TUI plugin (`opencode/index.ts` + `opencode/tui.ts`) that exposes **Google Antigravity CLI** (`agy-acp`, isolated profile), **Kiro CLI** (`kiro-acp`, ACP v3), and **Claude Code** (`claude-acp`, bidirectional `stream-json`) directly in OpenCode's **`/models` picker** — not as subagent tools.

## Prerequisites

- Node.js 22.18+
- OpenCode v2.5+
- [Antigravity CLI](https://antigravity.google/docs/install) (`agy` on `PATH`)
- [Kiro CLI](https://kiro.dev/cli) (`kiro-cli` on `PATH`, uses your installed `kiro-cli` login automatically)
- [Claude Code](https://code.claude.com/docs/en/setup) (`claude` on `PATH`, uses your existing `claude` login and `~/.claude/settings.json` proxy/gateway config untouched)

## Install

### Recommended: Interactive Ink CLI Installer & Updater

Re-running the same command detects your installed Agent Bridge version and updates OpenCode only when a newer release exists (or skips if already up to date):

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.ps1 | iex
```

**macOS & Linux (bash / zsh):**
```bash
curl -fsSL https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.sh | sh
```

### Manual Install (from local clone)

Add the local `opencode` plugin **directory** to `"plugins"` in your global or project `opencode.json`:

```json
{
  "plugins": [
    "/ABSOLUTE/PATH/TO/claude-mods/agent-bridge/opencode"
  ]
}
```

OpenCode automatically loads both `index.ts` (server provider & RPC) and `tui.ts` (native CLI dialogs) from `opencode/package.json`. Reload OpenCode:

```sh
opencode reload
```

## Use

### 1. Select models directly in `/models`

- **Kiro (`kiro-acp/*`)**: appears automatically using your already-installed `kiro-cli` login (`kiro-cli whoami`), including real context windows and per-model effort variants (e.g., `claude-sonnet-5.6` with `low..max`, `claude-haiku-5.5`, `claude-sonnet-5.5`, `claude-opus-5.5`, `gpt-5.6-*`, `grok-4.7`, `kimi-k3`).
- **Claude Code (`claude-acp/*`)**: appears automatically using your already-installed `claude` CLI login (`claude auth status`), preserving `~/.claude/settings.json` local proxy / gateway models and effort levels (live `set_model`, `--resume --effort` respawn on effort change).
- **Antigravity (`agy-acp/*`)**: run `/agy-login` once to sign in to the isolated profile (`~/.agent-bridge/antigravity`), then select any `agy-acp/*` model in `/models` with exact per-model `thought_level` variants.
- **Auto-discovered OpenCode plugin**: installs into `~/.config/opencode/plugins/agent-bridge/` (and cleans up any legacy `opencode.json` entry) so external tools that rewrite `opencode.json` (such as Larp or provider installers) never disable Agent Bridge.
- Thinking/thought chunks stream as native OpenCode reasoning blocks (`Thinking` / `Thought`), ACP tool calls map onto OpenCode's native `shell` (`$ command`), `read`/`glob`/`grep`/`webfetch`/`websearch` (`→ Explored: ...`), `write`/`edit`, `todowrite` (`# Todos`), and generic tool rows with clean deduplicated outputs and activity summaries (`- N commands, M tools`).

### 2. Native OpenCode CLI TUI Commands (Slash Menu & Command Palette)

| Command | Description |
| --- | --- |
| `/agy-login` | Launches isolated `agy acp --login` silently (`windowsHide`), opens Google OAuth in your browser, and opens OpenCode's native paste dialog (`dialog.prompt`) so you can paste the authorization code and immediately load `agy-acp/*` models. |
| `/agy-logout` | Disconnects the isolated Antigravity ACP profile and unloads `agy-acp/*` models without touching your main terminal `agy` login. |
| `/kiro-login` | Verifies your installed `kiro-cli` account or runs `kiro-cli login --use-device-flow` with a native OpenCode dialog showing the device code. |
| `/kiro-logout` | Signs out of `kiro-cli` (`kiro-cli logout`) after confirmation and unloads `kiro-acp/*` models. |
| `/claude-login` | Verifies your installed `claude` CLI account or launches `claude auth login` and loads `claude-acp/*` models. |
| `/claude-logout` | Signs out of `claude` (`claude auth logout`) after confirmation and unloads `claude-acp/*` models. |
| `/agent-bridge` | Opens an interactive OpenCode `dialog.select` control panel showing status, sign-in & disconnect actions, model refresh, permission mode selector (`supervised`, `auto-edits`, `full-access`, `read-only`), Kiro agent picker, and session cleanup (aliases: `/agy`, `/kiro`, `/claude`). |

## Permissions & Isolation

- **Default mode**: `supervised` — workspace reads auto-allow; writes and commands delegate to OpenCode's native `ctx.permission.assert` (and choice forms for Antigravity `interaction_*` questions and Kiro `turn_approval` file reviews).
- **Account isolation**: Antigravity stores its OAuth token & history under `~/.agent-bridge/antigravity` (override via `AGENT_BRIDGE_HOME`), completely separate from your main terminal `agy` login. Kiro uses your existing `kiro-cli` login via `--auth-method=cli`.

See [../README.md](../README.md) for architecture details and [../RESEARCH.md](../RESEARCH.md) for vendor ToS notes.
