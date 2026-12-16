# agent-bridge for OpenCode

[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![Host](https://img.shields.io/badge/Host-OpenCode%20v2-111827?logo=terminal&logoColor=white)](https://opencode.ai)
[![Protocol](https://img.shields.io/badge/Protocol-ACP%20JSON--RPC%202.0-2563EB)](#)

OpenCode v2 server + native CLI TUI plugin (`opencode/index.ts` + `opencode/tui.ts`) that exposes **Google Antigravity CLI** (`agy-acp`, isolated profile) and **Kiro CLI** (`kiro-acp`, ACP v3) directly in OpenCode's **`/models` picker** — not as subagent tools.

## Prerequisites

- Node.js 22.18+
- OpenCode v2.5+
- [Antigravity CLI](https://antigravity.google/docs/install) (`agy` on `PATH`)
- [Kiro CLI](https://kiro.dev/cli) (`kiro-cli` on `PATH`, uses your installed `kiro-cli` login automatically)

## Install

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

- **Kiro (`kiro-acp/*`)**: appears automatically using your already-installed `kiro-cli` login (`kiro-cli whoami`).
- **Antigravity (`agy-acp/*`)**: run `/agy-login` once to sign in to the isolated profile (`~/.agent-bridge/antigravity`), then select any `agy-acp/*` model in `/models`.
- Model reasoning variants (OpenCode's variant picker) map directly to Antigravity `thought_level` and Kiro `effortLevel`.

### 2. Native OpenCode CLI TUI Commands (Slash Menu & Command Palette)

| Command | Description |
| --- | --- |
| `/agy-login` | Launches isolated `agy acp --login` silently (`windowsHide`), opens Google OAuth in your browser, and opens OpenCode's native paste dialog (`dialog.prompt`) so you can paste the authorization code and immediately load `agy-acp/*` models. |
| `/kiro-login` | Verifies your installed `kiro-cli` account or runs `kiro-cli login --use-device-flow` with a native OpenCode dialog showing the device code. |
| `/agent-bridge` | Opens an interactive OpenCode `dialog.select` control panel showing status, sign-in actions, model refresh, permission mode selector (`supervised`, `auto-edits`, `full-access`, `read-only`), Kiro agent picker, and session cleanup. |

## Permissions & Isolation

- **Default mode**: `supervised` — workspace reads auto-allow; writes and commands delegate to OpenCode's native `ctx.permission.assert` (and choice forms for Antigravity `interaction_*` questions and Kiro `turn_approval` file reviews).
- **Account isolation**: Antigravity stores its OAuth token & history under `~/.agent-bridge/antigravity` (override via `AGENT_BRIDGE_HOME`), completely separate from your main terminal `agy` login. Kiro uses your existing `kiro-cli` login via `--auth-method=cli`.

See [../README.md](../README.md) for architecture details and [../RESEARCH.md](../RESEARCH.md) for vendor ToS notes.
