# agent-bridge for Pi

[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![Host](https://img.shields.io/badge/Host-Pi%20v1.8-7C3AED?logo=terminal&logoColor=white)](#)
[![Protocol](https://img.shields.io/badge/Protocol-ACP%20JSON--RPC%202.0-2563EB)](#)

Installable Pi extension package (`pi/package.json`) that registers **Google Antigravity CLI** (`agy-acp`, isolated profile) and **Kiro CLI** (`kiro-acp`, ACP v3) as **first-class model providers in Pi's `/model` picker** with native Pi TUI sign-in and control dialogs — not as subagent tools.

## Prerequisites

- Node.js 22.18+
- Pi (`@earendil-works/pi-coding-agent` v1.8+)
- [Antigravity CLI](https://antigravity.google/docs/install) (`agy` on `PATH`)
- [Kiro CLI](https://kiro.dev/cli) (`kiro-cli` on `PATH`, uses your installed `kiro-cli` login automatically)

## Install

Install directly from a clone of this repo:

```sh
pi install ./agent-bridge/pi
```

Or try it for a single session without editing Pi settings:

```sh
pi -e ./agent-bridge/pi/index.ts
```

## Use

### 1. Select models directly in `/model`

- **Kiro (`kiro-acp/*`)**: appears automatically using your already-installed `kiro-cli` login (`kiro-cli whoami`).
- **Antigravity (`agy-acp/*`)**: run `/agy-login` (or Pi's built-in `/login` → *Google Antigravity CLI (Isolated ACP Profile)*) once, then select any `agy-acp/*` model in `/model`.
- Pi's **Shift+Tab** reasoning selector maps directly to Antigravity `thought_level` and Kiro `effortLevel`.

### 2. Native Pi TUI Commands

| Command | Description |
| --- | --- |
| `/agy-login` | Launches isolated `agy acp --login` silently (`windowsHide`), opens Google sign-in, and opens Pi's native paste input (`ctx.ui.input`) to submit the authorization code and refresh `agy-acp/*` models. |
| `/kiro-login` | Verifies your installed `kiro-cli` account or runs `kiro-cli login --use-device-flow` with a native Pi confirmation dialog showing the device code. |
| `/agent-bridge` | Opens Pi's interactive `ctx.ui.select` control panel for status, sign-in, model refresh, permission mode (`supervised`, `auto-edits`, `full-access`, `read-only`), Kiro agent picker, and closing warm ACP sessions. |

## Permissions, Lifecycle & Isolation

- **Default mode**: `supervised` — workspace reads auto-allow; writes, commands, Antigravity `interaction_*` questions, and Kiro `turn_approval` reviews prompt via `ctx.ui.select` (with an option to allow for the rest of the ACP session). Non-interactive modes (`!ctx.hasUI`) fail closed.
- **Clean shutdown**: listens to `session_shutdown` and closes all warm `agy` and `kiro-cli` processes on quit or `/reload`.
- **Account isolation**: Antigravity stores its OAuth token & history under `~/.agent-bridge/antigravity` (override via `AGENT_BRIDGE_HOME`), separate from your main terminal `agy` login. Kiro uses your existing `kiro-cli` login via `--auth-method=cli`.

See [../README.md](../README.md) for architecture details and [../RESEARCH.md](../RESEARCH.md) for vendor ToS notes.
