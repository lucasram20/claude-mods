# agent-bridge

[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](../LICENSE)

Unified bridge bringing **Google Antigravity CLI** (`agy acp`, isolated profile), **Kiro CLI** (`kiro-cli acp --agent-engine=v3 --auth-method=cli`), and **Claude Code** (`claude` bidirectional `stream-json`) directly into **OpenCode** and **Pi** as **first-class model providers** (`agy-acp/*`, `kiro-acp/*`, and `claude-acp/*`) — plus the unified **Claude Code MCP plugin** in [`claude/`](claude/README.md) (replacing the legacy `server/` folder).

- **Not subagent tools on OpenCode & Pi**: pick `agy-acp/*`, `kiro-acp/*` (including `claude-sonnet-5.6` with `low..max` efforts), or `claude-acp/*` directly in OpenCode's `/models` or Pi's `/model` picker with per-model effort levels, native thinking/thought blocks, native tool cards (`$ command`, `→ Explored: N reads`, edits, `# Todos`, activity summaries), token usage, and account disconnect.
- **Antigravity (`agy acp`)** runs in its own isolated profile (`~/.agent-bridge/antigravity`, or `$AGENT_BRIDGE_HOME/antigravity`) kept completely apart from your main terminal `agy` login.
- **Kiro (`kiro-cli acp`)** uses your already-installed `kiro-cli` login via `--auth-method=cli` without reading or exporting tokens.
- **Claude Code (`claude`)** runs the unmodified CLI over bidirectional `stream-json` without `--safe-mode` so your existing `~/.claude/settings.json` local proxy / gateway configuration stays active and untouched.

## Quick Install & Update (Interactive Ink CLI — OpenCode, Pi & Claude Runtime)

Install or update **Agent Bridge** across all three platforms (excludes `statusline` and `better-diff`). Re-running the same command detects your installed OpenCode / Pi version and updates only when a newer release exists (or skips if already on the latest version):

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.ps1 | iex
```

**macOS (bash / zsh):**
```bash
curl -fsSL https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.sh | sh
```

**Linux (bash / zsh / sh):**
```bash
curl -fsSL https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.sh | sh
```

Once installed, run `agent-bridge` anytime to launch the interactive Ink UI (with live 5-step environment loader, install/update, isolated Antigravity sign-in, Kiro sign-in, Claude Code sign-in, account disconnect, and uninstall), or run `agent-bridge --update` / `agent-bridge --status`. See [`cli/README.md`](cli/README.md) for all flags and release archives.

## Host Guides

| Host | Guide | Highlights |
| --- | --- | --- |
| **CLI Installer (Ink)** | [`cli/README.md`](cli/README.md) | Cross-platform Windows / macOS / Linux installer & account manager for OpenCode, Pi & Claude runtime |
| **OpenCode v2** | [`opencode/README.md`](opencode/README.md) | `agy-acp`, `kiro-acp` & `claude-acp` providers in `/models`, per-model variants, native thinking & `providerExecuted` tool blocks, `/agy-login`, `/agy-logout`, `/kiro-login`, `/kiro-logout`, `/claude-login`, `/claude-logout`, `/agent-bridge` |
| **Pi v1.8** | [`pi/README.md`](pi/README.md) | `agy-acp`, `kiro-acp` & `claude-acp` providers in `/model`, exact `thinkingLevelMap` Shift+Tab effort, thinking/tool blocks, `/login`, `/agy-logout`, `/kiro-logout`, `/claude-logout`, `session_shutdown` cleanup |
| **Claude Code** | [`claude/README.md`](claude/README.md) | Unified stdio MCP plugin backed by `core/bridge.ts` (`agy_*` & `kiro_*`, leaves `~/.claude/settings.json` untouched) |
| **Vendor Research** | [`RESEARCH.md`](RESEARCH.md) | Vendor terms, T3 Code ACP notes & Claude Code `stream-json` notes |

## Structure

```text
agent-bridge/
├── core/
│   ├── acp-client.ts          # Bidirectional stdio JSON-RPC 2.0 ACP transport (windowsHide)
│   ├── bridge.ts              # Unified facade & formatters (antigravity, kiro, claude)
│   ├── permissions.ts         # 4-mode policy + workspace containment + vendor guards
│   ├── profile.ts             # Isolated ~/.agent-bridge/antigravity + browser helper
│   ├── session-runner.ts      # Warm ACP session pool, streaming & AbortSignal cancel
│   ├── tool-normalize.ts      # Native OpenCode/Pi tool-block & plan normalizer
│   ├── types.ts               # Shared ACP & provider contracts
│   └── providers/
│       ├── antigravity.ts     # T3-aligned isolated `agy acp` provider
│       ├── kiro.ts            # T3-aligned `kiro-cli acp --agent-engine=v3 --auth-method=cli`
│       └── claude.ts          # Unmodified `claude` bidirectional `stream-json` provider
├── cli/                       # TypeScript + Ink interactive installer CLI (Windows/macOS/Linux)
├── opencode/                  # OpenCode v2 server provider + native TUI plugin (rpc.ts, tui.ts)
├── pi/                        # Installable Pi v1.8 package (providers + stream + native UI)
├── claude/                    # Unified Claude Code MCP plugin + guide (replaces legacy server/)
├── hooks/                     # Zero-token Claude Code mod commands (hooks/register.ts + tests)
├── test/                      # Offline node:test suite (fake-agy, fake-kiro, fake-claude)
├── package.json
└── tsconfig.json
```

## Permission Modes

| Mode | Behavior |
| --- | --- |
| `supervised` *(default)* | Workspace reads auto-allow; writes & shell commands prompt natively in OpenCode or Pi. |
| `auto-edits` | Workspace reads & in-workspace file edits auto-approve (`allow_once`); commands & external paths prompt. |
| `full-access` | Sets Kiro `autopilot="on"` and auto-approves one-time grants (`allow_once`) inside the session. |
| `read-only` | Workspace reads allowed; writes and shell commands denied. |

Safeguards matching T3 Code:
- Antigravity interactive questions (`interaction_*`) and Claude Code `AskUserQuestion` always prompt, even in `full-access`.
- Kiro persistent `allow_always` options are never auto-approved; automated approvals use `allow_once` only.
- Kiro end-of-turn reviews (`turn_approval`) list changed files in supervised mode.
- Claude Code omits `--safe-mode` so existing `~/.claude/settings.json` local proxy / gateway configurations continue working untouched.

## Check & CI

GitHub Actions ([`ci-agent-bridge.yml`](../.github/workflows/ci-agent-bridge.yml)) runs typechecking, the full offline test suite (`fake-agy.mjs`, `fake-kiro.mjs` & `fake-claude.mjs`, no live accounts), OpenCode/Pi manifest validation, and Claude Code plugin validation on `ubuntu-latest`, `windows-latest`, and `macos-latest` runners (plus manual `workflow_dispatch`).

```sh
npm run check
```
