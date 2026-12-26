# agent-bridge

[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](../LICENSE)

Unified bridge connecting **Google Antigravity CLI** (`agy acp`, isolated profile), **Kiro CLI** (`kiro-cli acp --agent-engine=v3 --auth-method=cli`), **Claude Code** (`claude` bidirectional `stream-json`), and **Codex CLI** (`codex app-server`) across all four coding agents: **OpenCode**, **Pi**, **Claude Code**, and **Codex**.

- **First-class model providers on OpenCode & Pi**: pick `agy-acp/*`, `kiro-acp/*` (including `claude-sonnet-5.6` with `low..max` efforts), `claude-acp/*`, or `codex-acp/*` (inheriting your `codex-shim` / `larp` catalog automatically) directly in OpenCode's `/models` or Pi's `/model` picker with per-model effort levels, vision support, native thinking/thought blocks, native tool cards (`$ command`, `→ Explored: N reads`, edits, `# Todos`, activity summaries), token usage, and account disconnect.
- **First-class Antigravity & Kiro models inside Codex (via [`codex-shim`](https://github.com/sybil-solutions/codex-shim))**:
  - **[`codex-shim`](https://github.com/sybil-solutions/codex-shim) is required** to select `agy-acp/*` and `kiro-acp/*` models directly inside Codex CLI / Codex Desktop.
  - The Ink CLI installer **automatically detects whether `codex` CLI is installed**:
    - If `codex` is **installed**, the installer sets up `codex-shim` (if not already present), merges `agy-acp-*` and `kiro-acp-*` entries into `~/.codex-shim/models.json` **without touching existing `larp` or BYOK models**, adds a marker-bounded `[mcp_servers.agent-bridge]` block to `~/.codex/config.toml` (leaving `[model_providers.codex_shim]` and `[model_providers.larp]` untouched), refreshes the `codex-shim` catalog, and starts the local loopback ACP bridge (`127.0.0.1:18765`, manageable via `agent-bridge --codex-bridge [start|stop|status|serve]`).
    - If `codex` is **not installed**, Codex and `codex-shim` setup are **skipped automatically**.
- **Antigravity (`agy acp`)** runs in its own isolated profile (`~/.agent-bridge/antigravity`, or `$AGENT_BRIDGE_HOME/antigravity`) kept completely apart from your main terminal `agy` login.
- **Kiro (`kiro-cli acp`)** uses your already-installed `kiro-cli` login via `--auth-method=cli` without reading or exporting tokens.
- **Claude Code (`claude`)** runs the unmodified CLI over bidirectional `stream-json` without `--safe-mode` so your existing `~/.claude/settings.json` local proxy / gateway configuration stays active and untouched.
- **Host-delegated permissions (`host` default)**: follows each coding agent's own permission model across OpenCode (`Build` / `Plan` / `opencode.json` rules via `ctx.permission.assert`, including Kiro `turn_approval`!), Pi, Codex, and Claude Code so Kiro and Antigravity never stall mid-session.

## Quick Install & Update (Interactive Ink CLI — OpenCode, Pi, Codex & Claude Runtime)

Install or update **Agent Bridge** across all three platforms (excludes `statusline` and `better-diff`). Re-running the same command detects your installed hosts and updates only when a newer release exists (or skips if already on the latest version). Codex / `codex-shim` setup runs only when `codex` CLI is detected on `PATH`:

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

Once installed, run `agent-bridge` anytime to launch the interactive Ink UI (with live 6-step environment loader, install/update, isolated Antigravity sign-in, Kiro sign-in, Claude Code sign-in, account disconnect, and uninstall), or run `agent-bridge --update`, `agent-bridge --status`, or `agent-bridge --codex-bridge status`. See [`cli/README.md`](cli/README.md) for all flags and release archives.

## Host Guides

| Host | Guide | Highlights |
| --- | --- | --- |
| **CLI Installer (Ink)** | [`cli/README.md`](cli/README.md) | Cross-platform Windows / macOS / Linux installer, auto-detects Codex + [`codex-shim`](https://github.com/sybil-solutions/codex-shim) setup, account manager |
| **OpenCode v2** | [`opencode/README.md`](opencode/README.md) | `agy-acp`, `kiro-acp`, `claude-acp` & `codex-acp` providers in `/models`, native `Build`/`Plan` permission delegation (`ctx.permission.assert`), thinking & tool blocks, `/agy-login`, `/kiro-login`, `/claude-login`, `/codex-login`, `/agent-bridge` |
| **Pi v1.8** | [`pi/README.md`](pi/README.md) | `agy-acp`, `kiro-acp`, `claude-acp` & `codex-acp` providers in `/model`, exact `thinkingLevelMap` Shift+Tab effort, thinking/tool blocks, `/login`, logout commands, `session_shutdown` cleanup |
| **Codex CLI + [`codex-shim`](https://github.com/sybil-solutions/codex-shim)** | [`codex/`](codex/) | Loopback OpenAI Responses/Chat ACP bridge (`127.0.0.1:18765`) + `codex-shim` model catalog merge (`agy-acp-*`, `kiro-acp-*`) + `[mcp_servers.agent-bridge]` (preserves existing `larp` & BYOK models; skipped automatically if `codex` is not installed) |
| **Claude Code** | [`claude/README.md`](claude/README.md) | Unified stdio MCP plugin (`agy_*`, `kiro_*`, `codex_*`) + zero-token mod commands (`hooks/register.ts`); auto-installed into `~/.claude/skills/agent-bridge/` by the CLI installer if `claude` is on `PATH` (auto-skipped if absent; preserves existing marketplace installs and **never** touches `~/.claude/settings.json`) |
| **Vendor Research** | [`RESEARCH.md`](RESEARCH.md) | Vendor terms, T3 Code ACP notes, Claude Code `stream-json` & Codex App Server notes |

## Codex (codex-shim)

Using Antigravity and Kiro ACP models inside **Codex CLI / Desktop** requires [`codex-shim`](https://github.com/sybil-solutions/codex-shim).

- **Automatic detection & safe skip:** The Ink CLI installer checks whether `codex` is installed on `PATH`. If `codex` is **not** installed, the installer skips Codex and `codex-shim` setup completely.
- **Automatic `codex-shim` setup & zero-config auto-start:** When `codex` is detected, `agent-bridge --install all` (or `--install codex`) installs `codex-shim` if missing, merges `agy-acp-*` and `kiro-acp-*` entries (`provider: "openai-responses"`, `base_url: "http://127.0.0.1:18765/v1"`) into `~/.codex-shim/models.json`, adds a marker-bounded `[mcp_servers.agent-bridge]` block (with `--ensure-codex-bridge`, so opening Codex automatically ensures both `codex-shim` on `8765` and the ACP bridge on `18765` are running!) to `~/.codex/config.toml`, regenerates the Codex catalog (`codex-shim generate`/`enable`), and restarts Codex's `app-server` daemon.
- **Non-destructive:** All existing `larp`, `codex_shim`, ChatGPT passthrough, and BYOK entries in `~/.codex-shim/models.json` and `~/.codex/config.toml` are preserved untouched (with `.bak-pre-agent-bridge` backups). Uninstalling (`agent-bridge --uninstall codex`) removes only `agent-bridge`-managed entries.
- **Bidirectional:** Codex itself (`codex app-server`, preserving your `~/.codex/config.toml` and `codex-shim`/`larp` model catalog) is also exposed as the `codex-acp` provider inside OpenCode, Pi, and Claude Code.

## Claude Code

- **Automatic detection & safe skip:** The Ink CLI installer checks whether `claude` is installed on `PATH`. If `claude` is **not** installed, the installer skips Claude Code setup completely.
- **Zero-settings-touch auto-load:** When `claude` is detected, `agent-bridge --install all` (or `--install claude`) preserves any existing `agent-bridge@agent-bridge` marketplace install without duplicating, or installs an auto-discovered skills-dir plugin at `~/.claude/skills/agent-bridge/` (`agent-bridge@skills-dir`). `~/.claude/settings.json` (and any local proxy API / custom `env` / `modelSettings`) is **never** modified.

## Structure

```text
agent-bridge/
├── core/
│   ├── acp-client.ts          # Bidirectional stdio JSON-RPC 2.0 transport (windowsHide)
│   ├── bridge.ts              # Unified facade & formatters (antigravity, kiro, claude, codex)
│   ├── permissions.ts         # Host-delegated + 4-mode policy + workspace containment + T3 guards
│   ├── profile.ts             # Isolated ~/.agent-bridge/antigravity + browser helper
│   ├── session-runner.ts      # Warm ACP session pool, streaming & AbortSignal cancel
│   ├── tool-normalize.ts      # Native OpenCode/Pi tool-block & plan normalizer
│   ├── types.ts               # Shared ACP & provider contracts
│   └── providers/
│       ├── antigravity.ts     # T3-aligned isolated `agy acp` provider
│       ├── kiro.ts            # T3-aligned `kiro-cli acp --agent-engine=v3 --auth-method=cli`
│       ├── claude.ts          # Unmodified `claude` bidirectional `stream-json` provider
│       └── codex.ts           # Unmodified `codex app-server` provider (inherits codex-shim & larp)
├── codex/                     # Loopback OpenAI Responses ACP server + codex-shim/config helpers
├── cli/                       # TypeScript + Ink interactive installer CLI (Windows/macOS/Linux)
├── opencode/                  # OpenCode v2 server provider + native TUI plugin (rpc.ts, tui.ts)
├── pi/                        # Installable Pi v1.8 package (providers + stream + native UI)
├── claude/                    # Unified Claude Code / Codex MCP plugin + guide
├── hooks/                     # Zero-token Claude Code mod commands (hooks/register.ts + tests)
├── test/                      # Offline node:test suite (fake-agy, fake-kiro, fake-claude, fake-codex)
├── package.json
└── tsconfig.json
```

## Permission Modes

| Mode | Behavior |
| --- | --- |
| `host` *(default)* | Follows the active coding agent's own permissions: OpenCode `Build`/`Plan` & `opencode.json` rules via native `ctx.permission.assert` (Kiro `autopilot="on"`, `Plan` → `read-only`), Pi autonomous workspace execution, Codex approval/sandbox rules, and Claude Code's active session permission mode — zero mid-turn `turn_approval` stalls. |
| `supervised` | Workspace reads auto-allow; writes, Kiro `turn_approval` reviews (routed via native `ctx.permission.assert` in OpenCode), and shell commands prompt. |
| `auto-edits` | Workspace reads, in-workspace edits, and in-workspace Kiro `turn_approval` reviews auto-approve (`allow_once`); commands & external paths prompt. |
| `full-access` | Sets Kiro `autopilot="on"` and auto-approves one-time grants (`allow_once`) inside the session. |
| `read-only` | Workspace reads allowed; writes and shell commands denied. |

Safeguards matching T3 Code:
- Antigravity interactive questions (`interaction_*`), Claude Code `AskUserQuestion`, and Codex `item/tool/requestUserInput` always prompt, even in `host` / `full-access`.
- Kiro persistent `allow_always` options are never auto-approved; automated approvals use `allow_once` only.
- Claude Code omits `--safe-mode` so existing `~/.claude/settings.json` local proxy / gateway configurations continue working untouched.
- Codex preserves `~/.codex/config.toml` (`[model_providers.codex_shim]`, `[model_providers.larp]`, `model`, `model_catalog_json`) and all existing entries in `~/.codex-shim/models.json`.

## Check & CI

GitHub Actions ([`ci-agent-bridge.yml`](../.github/workflows/ci-agent-bridge.yml)) runs typechecking, the full offline test suite (`fake-agy.mjs`, `fake-kiro.mjs`, `fake-claude.mjs` & `fake-codex.mjs`, no live accounts), OpenCode/Pi manifest validation, and Claude Code plugin validation on `ubuntu-latest`, `windows-latest`, and `macos-latest` runners (plus manual `workflow_dispatch`).

```sh
npm run check
```
