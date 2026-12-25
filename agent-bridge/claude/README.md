# agent-bridge for Claude Code

[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![Host](https://img.shields.io/badge/Host-Claude%20Code-D97706?logo=anthropic&logoColor=white)](https://code.claude.com)
[![Protocol](https://img.shields.io/badge/Protocol-MCP%20%2B%20ACP%20JSON--RPC%202.0-2563EB)](#)

Unified Claude Code plugin powered by the exact same `core/` ACP engine used by OpenCode and Pi. Replaces the older standalone `server/` bridge **and** replaces prompt-based Markdown commands with zero-token in-process mod commands (`hooks/register.ts` via `$.command.register` + `$.mcp.call` + `isTextDisplayOnly: true`).

> **Zero Claude tokens for slash commands:** `/agy-login`, `/agy-logout`, `/agy`, `/kiro-login`, `/kiro-logout`, `/kiro`, and `/agent-bridge` run directly through the mod hook and print display-only output without calling Opus/Claude or entering Claude's context window.
>
> **Safe with custom API / local proxy setups:** Agent Bridge never reads or modifies `~/.claude/settings.json`, `ANTHROPIC_BASE_URL`, or any local proxy configuration. Because Claude Code has no plugin API to register custom ACP providers inside its built-in `/model` picker, Claude Code's `/model` stays untouched.

## Install

Use the unified plugin directly without touching your Claude Code settings:

```sh
claude --plugin-dir ~/.agent-bridge/runtime
```

Or from a clone of this repo:

```sh
claude --plugin-dir ./agent-bridge
```

Or install persistently through Claude Code's plugin manager:

```sh
claude plugin marketplace add ./agent-bridge
claude plugin install agent-bridge@agent-bridge
```

## Slash Commands

| Command | Description |
| --- | --- |
| `/agy-login` | Sign in to isolated Google Antigravity CLI (`~/.agent-bridge/antigravity`) |
| `/agy-logout` | Disconnect isolated Antigravity ACP profile (leaves main `agy` untouched) |
| `/agy` | Check Antigravity status/models or run a task through `agy acp` |
| `/kiro-login` | Check installed `kiro-cli` login or start device-flow sign-in |
| `/kiro-logout` | Sign out of `kiro-cli` |
| `/kiro` | Check Kiro status/models (including `claude-sonnet-5.6` efforts) or run a task through `kiro-cli acp` v3 |
| `/agent-bridge` | Combined Antigravity + Kiro status & quick-action menu (zero Claude tokens) |

## MCP Tools

- **Antigravity (`agy acp`, isolated profile)**: `agy_status`, `agy_login_start`, `agy_login_submit`, `agy_logout`, `agy_run`, `agy_sessions`, `agy_close`
- **Kiro (`kiro-cli acp` v3)**: `kiro_status`, `kiro_login_start`, `kiro_logout`, `kiro_run`, `kiro_sessions`, `kiro_close`

All `*_run` calls accept `prompt`, `cwd`, `model`, `effort`, `permissionMode` (`read-only`, `supervised`, `auto-edits`, `full-access`), and `sessionId` for warm multi-turn reuse (`kiro_run` also accepts `agent`). Headless MCP fails closed on permission prompts and reports blocked requests in `deniedPermissionPrompts`.

See [../README.md](../README.md) for the unified architecture and [../RESEARCH.md](../RESEARCH.md) for vendor terms.
