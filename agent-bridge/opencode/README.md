# agent-bridge for OpenCode

[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![Host](https://img.shields.io/badge/Host-OpenCode%20v2-111827?logo=terminal&logoColor=white)](https://opencode.ai)
[![Protocol](https://img.shields.io/badge/Protocol-ACP%20JSON--RPC%202.0-2563EB)](#)

OpenCode v2 plugin (`@opencode/plugin`) that bridges **Google Antigravity CLI** (`agy acp`, isolated profile) and **Kiro CLI** (`kiro-cli acp --agent-engine=v3 --auth-method=cli`) into OpenCode as both LLM subagent tools and direct slash commands.

## Prerequisites

- Node.js 22.18+
- OpenCode v2.5+
- [Antigravity CLI](https://antigravity.google/docs/install) (`agy` on `PATH`)
- [Kiro CLI](https://kiro.dev/cli) (`kiro-cli` on `PATH`, uses your installed `kiro-cli` login)

## Install

Add the local plugin entrypoint to `"plugin"` in your global or project `opencode.json`:

```json
{
  "plugin": [
    "file:///ABSOLUTE/PATH/TO/claude-mods/agent-bridge/opencode/index.ts"
  ]
}
```

Then reload OpenCode:

```sh
opencode reload
```

## Slash Commands (Direct — No Host LLM Turn)

| Command | Description |
| --- | --- |
| `/agy-login` | Starts `agy acp --login` in the isolated `~/.agent-bridge/antigravity` profile, opens Google sign-in, and collects the one-time code in an OpenCode form. |
| `/agy status` · `/agy models` · `/agy sessions` · `/agy close [id]` | Inspects the isolated profile, lists models & thinking levels, or closes warm ACP sessions. |
| `/agy [--model M] [--effort E] [--mode MODE] [--session ID \| --new] <prompt>` | Sends a task directly to `agy acp` and keeps the session warm for follow-up `/agy` turns. |
| `/kiro-login [--social google\|github] [--license free\|pro]` | Runs `kiro-cli login --use-device-flow` if `kiro-cli` is signed out. |
| `/kiro status` · `/kiro models` · `/kiro sessions` · `/kiro close [id]` | Inspects `kiro-cli whoami`, lists Kiro models & agents, or closes warm ACP sessions. |
| `/kiro [--model M] [--agent A] [--effort E] [--mode MODE] [--session ID \| --new] <prompt>` | Sends a task directly to `kiro-cli acp` v3 and keeps the session warm for follow-up `/kiro` turns. |

## Host LLM Tools

Registered under two namespaces (`agy` and `kiro`):

- **Antigravity**: `agy_status`, `agy_login_start`, `agy_login_submit`, `agy_run`, `agy_sessions`
- **Kiro**: `kiro_status`, `kiro_login`, `kiro_run`, `kiro_sessions`

## Permissions & Isolation

- **Default mode**: `supervised` — workspace reads auto-allow; writes & shell commands delegate to OpenCode's native `ctx.permission.assert` (respecting your existing OpenCode permission rules) during tool calls, and use an interactive OpenCode choice form for direct slash commands, Antigravity `interaction_*` questions, and Kiro `turn_approval` file reviews.
- **Other modes**: `auto-edits`, `full-access` (sets Kiro `autopilot="on"`, never auto-grants Kiro's persistent `allow_always`), and `read-only`.
- **Account isolation**: Antigravity stores its OAuth token & history under `~/.agent-bridge/antigravity` (override via `AGENT_BRIDGE_HOME`), completely separate from your main terminal `agy` login. Kiro uses your existing `kiro-cli` account via `--auth-method=cli`.

See [../README.md](../README.md) for architecture details and [../RESEARCH.md](../RESEARCH.md) for vendor ToS notes.
