# agent-bridge for Pi

[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![Host](https://img.shields.io/badge/Host-Pi%20v1.8-7C3AED?logo=terminal&logoColor=white)](#)
[![Protocol](https://img.shields.io/badge/Protocol-ACP%20JSON--RPC%202.0-2563EB)](#)

Installable Pi extension package (`pi/package.json`) that bridges **Google Antigravity CLI** (`agy acp`, isolated profile) and **Kiro CLI** (`kiro-cli acp --agent-engine=v3 --auth-method=cli`) into Pi with both LLM subagent tools and direct slash commands.

## Prerequisites

- Node.js 22.18+
- Pi (`@earendil-works/pi-coding-agent` v1.8+)
- [Antigravity CLI](https://antigravity.google/docs/install) (`agy` on `PATH`)
- [Kiro CLI](https://kiro.dev/cli) (`kiro-cli` on `PATH`, uses your installed `kiro-cli` login)

## Install

Install directly from a clone of this repo:

```sh
pi install ./agent-bridge/pi
```

Or try it for a single session without editing Pi settings:

```sh
pi -e ./agent-bridge/pi/index.ts
```

## Slash Commands (Direct — No Host LLM Turn)

| Command | Description |
| --- | --- |
| `/agy-login` | Starts `agy acp --login` in the isolated `~/.agent-bridge/antigravity` profile, opens Google sign-in, and asks for the one-time code via `ctx.ui.input`. |
| `/agy status` · `/agy models` · `/agy sessions` · `/agy close [id]` | Inspects the isolated profile, lists models & thinking levels, or closes warm ACP sessions. |
| `/agy [--model M] [--effort E] [--mode MODE] [--session ID \| --new] <prompt>` | Sends a task directly to `agy acp`, shows live footer progress, and posts the reply with `triggerTurn: false`. |
| `/kiro-login [--social google\|github] [--license free\|pro]` | Runs `kiro-cli login --use-device-flow` if `kiro-cli` is signed out. |
| `/kiro status` · `/kiro models` · `/kiro sessions` · `/kiro close [id]` | Inspects `kiro-cli whoami`, lists Kiro models & agents, or closes warm ACP sessions. |
| `/kiro [--model M] [--agent A] [--effort E] [--mode MODE] [--session ID \| --new] <prompt>` | Sends a task directly to `kiro-cli acp` v3 and keeps the session warm for follow-up `/kiro` turns. |

## Host LLM Tools

- **Antigravity**: `agy_status`, `agy_login_start`, `agy_login_submit`, `agy_run`, `agy_sessions`
- **Kiro**: `kiro_status`, `kiro_login`, `kiro_run`, `kiro_sessions`

## Permissions, Lifecycle & Isolation

- **Default mode**: `supervised` — workspace reads auto-allow; writes, commands, Antigravity `interaction_*` questions, and Kiro `turn_approval` reviews prompt via `ctx.ui.select` (with an option to allow for the rest of the ACP session). Non-interactive modes (`!ctx.hasUI`) fail closed safely.
- **Other modes**: `auto-edits`, `full-access` (sets Kiro `autopilot="on"`, never auto-grants Kiro's persistent `allow_always`), and `read-only`.
- **Clean shutdown**: listens to `session_shutdown` and closes all warm `agy` and `kiro-cli` processes automatically on quit or `/reload`.
- **Account isolation**: Antigravity stores its OAuth token & history under `~/.agent-bridge/antigravity` (override via `AGENT_BRIDGE_HOME`), separate from your main terminal `agy` login. Kiro uses your existing `kiro-cli` account via `--auth-method=cli`.

See [../README.md](../README.md) for architecture details and [../RESEARCH.md](../RESEARCH.md) for vendor ToS notes.
