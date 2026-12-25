<div align="center">

# claude-mods

Personal mods and ACP bridges for **Claude Code**, **OpenCode**, and **Pi** — each self-contained in its own dedicated folder.

[![CI / statusline](https://github.com/lucasram20/claude-mods/actions/workflows/ci-statusline.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-statusline.yml)
[![CI / better-diff](https://github.com/lucasram20/claude-mods/actions/workflows/ci-better-diff.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-better-diff.yml)
[![CI / agent-bridge](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/ci-agent-bridge.yml)
[![npm](https://img.shields.io/npm/v/claude-mods-statusline?label=statusline&logo=npm&color=cb3837)](https://www.npmjs.com/package/claude-mods-statusline)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

</div>

## Mods

Click any mod below to open its dedicated guide and install instructions.

| Mod | Host | What it does | Install |
| --- | --- | --- | --- |
| 📊 [**statusline**](statusline/GUIDE.md) | ![Claude Code](https://img.shields.io/badge/Claude%20Code-D97706?style=flat-square&logo=anthropic&logoColor=white) | Themed status line with model, color-coded context bar, git status, now-playing track, and clock | `npx claude-mods-statusline` |
| 🔀 [**better-diff**](better-diff/README.md) | ![Claude Code](https://img.shields.io/badge/Claude%20Code-D97706?style=flat-square&logo=anthropic&logoColor=white) | Side-by-side split diff for `Edit` and `Write` results with line numbers and syntax highlighting | [Guide](better-diff/README.md#install) |
| 🌉 [**agent-bridge / opencode**](agent-bridge/opencode/README.md) | ![OpenCode](https://img.shields.io/badge/OpenCode-111827?style=flat-square&logo=terminal&logoColor=white) | Unified `agy-acp` (isolated), `kiro-acp` (v3, incl. `claude-sonnet-5.6` efforts) & `claude-acp` (`stream-json`) model providers in `/models`, effort levels, thinking/tool blocks & TUI dialogs | [CLI Installer](agent-bridge/cli/README.md#quick-install--update) |
| 🧩 [**agent-bridge / pi**](agent-bridge/pi/README.md) | ![Pi](https://img.shields.io/badge/Pi-7C3AED?style=flat-square&logo=terminal&logoColor=white) | Unified `agy-acp` (isolated), `kiro-acp` (v3, incl. `claude-sonnet-5.6` efforts) & `claude-acp` (`stream-json`) model providers in `/model`, Shift+Tab effort levels, thinking blocks & `/login` | [CLI Installer](agent-bridge/cli/README.md#quick-install--update) |
| 🔌 [**agent-bridge / claude**](agent-bridge/claude/README.md) | ![Claude Code](https://img.shields.io/badge/Claude%20Code-D97706?style=flat-square&logo=anthropic&logoColor=white) | Unified Claude Code MCP + zero-token mod commands (`hooks/register.ts`, `isTextDisplayOnly: true`; leaves `~/.claude/settings.json` local proxy untouched) | [Guide](agent-bridge/claude/README.md#install) |

> Overview of the shared ACP architecture & vendor ToS research: [`agent-bridge/README.md`](agent-bridge/README.md) · [`agent-bridge/RESEARCH.md`](agent-bridge/RESEARCH.md)

## Project Structure

```text
claude-mods/
├── .github/workflows/
│   ├── ci-agent-bridge.yml          # Ubuntu/Windows/macOS CI for core, CLI, OpenCode, Pi & MCP
│   ├── ci-better-diff.yml           # Claude Code validation & hook tests for better-diff
│   ├── ci-statusline.yml            # Cross-platform matrix for statusline
│   ├── publish.yml                  # Trusted npm release for statusline
│   └── release-agent-bridge-cli.yml # Cross-platform GitHub Release for Agent Bridge Ink CLI
├── statusline/                      # Zero-dependency Claude Code status line (npm package)
│   ├── GUIDE.md                     # Full usage & options guide
│   ├── DEVELOPMENT.md               # Local dev & release notes
│   └── src/
├── better-diff/                     # Side-by-side split diff plugin for Claude Code
│   ├── README.md                    # Plugin guide & install steps
│   └── hooks/
├── agent-bridge/                    # Unified Antigravity, Kiro & Claude Code bridge + Ink CLI
│   ├── README.md                    # Architecture overview, quick install & permission modes
│   ├── RESEARCH.md                  # Vendor terms & T3 Code ACP notes
│   ├── cli/                         # TypeScript + Ink cross-platform installer CLI (OpenCode, Pi & Claude runtime)
│   ├── core/                        # Shared dependency-free ACP / stream-json client, permissions & providers
│   ├── opencode/                    # Dedicated OpenCode v2 plugin + README
│   ├── pi/                          # Dedicated Pi v1.8 extension package + README
│   ├── claude/                      # Unified Claude Code MCP plugin + README (replaces legacy server/)
│   ├── hooks/                       # Zero-token Claude Code mod commands (hooks/register.ts + tests)
│   └── test/                        # Offline node:test suite (fake-agy, fake-kiro, fake-claude)
├── CLAUDE.md                     # Repo conventions, commit rules & CI layout
└── LICENSE                       # MIT
```

## Contributing

Commit conventions, CI rules, and code style live in [`CLAUDE.md`](CLAUDE.md).

## License

[MIT](LICENSE) © 2026 lucasram20
