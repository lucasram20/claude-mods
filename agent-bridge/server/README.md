# agent-bridge for Claude Code

[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![Host](https://img.shields.io/badge/Host-Claude%20Code-D97706?logo=anthropic&logoColor=white)](https://code.claude.com)

Claude Code MCP plugin (`server/main.ts` + `.claude-plugin/plugin.json` + `commands/agy-login.md`) that runs Google's own sign-in for the Antigravity CLI (`agy acp --login`) in an isolated profile separate from your terminal's `agy` login.

## Prerequisites

- Node.js 22.18+
- [Antigravity CLI](https://antigravity.google/docs/install) (`agy` on `PATH`)

## Install

From a clone of this repo:

```sh
claude plugin marketplace add ./agent-bridge
claude plugin install agent-bridge@agent-bridge --scope user
```

After editing the plugin, run `/reload-plugins`.

## Use

Run `/agy-login` in Claude Code. It walks through three MCP tools:

- `agy_status` — checks whether `agy` is installed and signed in for this plugin's profile.
- `agy_login_start` — runs `agy acp --login` and returns the Google OAuth URL.
- `agy_login_submit` — passes your one-time authorization code to the waiting `agy` process.

The isolated Claude Code profile lives at `~/.claude/claude-mods-agent-bridge/antigravity` (or under `CLAUDE_CONFIG_DIR`).

## Check

```sh
claude plugin validate ./agent-bridge
```

See [../README.md](../README.md) for the full OpenCode & Pi ACP bridge and [../RESEARCH.md](../RESEARCH.md) for vendor ToS notes.
