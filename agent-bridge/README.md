# agent-bridge

[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](../LICENSE)

Bridges **Google Antigravity CLI** (`agy acp`) and **Kiro CLI** (`kiro-cli acp --agent-engine=v3 --auth-method=cli`) into **OpenCode** and **Pi** using each vendor's own ACP interface, matching how [T3 Code](https://github.com/pingdotgg/t3code) runs them. The existing Claude Code MCP plugin lives cleanly alongside them in [`server/`](server/README.md).

- **Antigravity (`agy acp`)** runs in an isolated profile (`~/.agent-bridge/antigravity`, or `$AGENT_BRIDGE_HOME/antigravity`) kept completely apart from your main terminal `agy` login.
- **Kiro (`kiro-cli acp`)** uses your already-installed `kiro-cli` account via `--auth-method=cli` without reading or exporting its tokens.
- Both OpenCode and Pi expose **LLM subagent tools** and **direct slash commands** (`/agy`, `/agy-login`, `/kiro`, `/kiro-login`).

## Host Guides

| Host | Guide | Highlights |
| --- | --- | --- |
| **OpenCode v2** | [`opencode/README.md`](opencode/README.md) | `@opencode/plugin`, `agy_*` & `kiro_*` tools, `/agy` & `/kiro` commands, native `ctx.permission.assert` + forms |
| **Pi v1.8** | [`pi/README.md`](pi/README.md) | Installable `pi/package.json`, tools + direct commands, `ctx.ui` prompts & status footer, `session_shutdown` cleanup |
| **Claude Code** | [`server/README.md`](server/README.md) | Existing stdio MCP server + `/agy-login` slash command |
| **Vendor Research** | [`RESEARCH.md`](RESEARCH.md) | Vendor ToS notes and T3 Code ACP protocol findings |

## Structure

```text
agent-bridge/
├── core/
│   ├── acp-client.ts          # Bidirectional stdio JSON-RPC 2.0 ACP transport
│   ├── bridge.ts              # Unified facade, slash-command parser & formatters
│   ├── permissions.ts         # 4-mode policy + workspace containment + Kiro/agy guards
│   ├── profile.ts             # Isolated ~/.agent-bridge/antigravity + browser helper
│   ├── session-runner.ts      # Warm ACP session pool, streaming & AbortSignal cancel
│   ├── types.ts               # Shared ACP & provider contracts
│   └── providers/
│       ├── antigravity.ts     # T3-aligned isolated `agy acp` provider
│       └── kiro.ts            # T3-aligned `kiro-cli acp --agent-engine=v3 --auth-method=cli`
├── opencode/                  # Dedicated OpenCode v2 plugin + guide
├── pi/                        # Dedicated installable Pi package + guide
├── server/                    # Existing Claude Code MCP plugin + guide
├── test/                      # Offline node:test suite + fake-agy.mjs / fake-kiro.mjs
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
- Antigravity interactive questions (`interaction_*`) always prompt, even in `full-access`.
- Kiro persistent `allow_always` options are never auto-approved; automated approvals use `allow_once` only.
- Kiro end-of-turn reviews (`turn_approval`) list changed files in supervised mode.

## Check & CI

GitHub Actions ([`ci-agent-bridge.yml`](../.github/workflows/ci-agent-bridge.yml)) runs typechecking, the full offline test suite (`fake-agy.mjs` & `fake-kiro.mjs`, no live accounts), Pi manifest validation, and Claude Code plugin validation on `ubuntu-latest`, `windows-latest`, and `macos-latest` runners (plus manual `workflow_dispatch`).

```sh
npm run check
```
