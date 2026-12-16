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
| 🌉 [**agent-bridge / opencode**](agent-bridge/opencode/README.md) | ![OpenCode](https://img.shields.io/badge/OpenCode-111827?style=flat-square&logo=terminal&logoColor=white) | Bridges isolated Antigravity CLI (`agy acp`) and Kiro CLI (`kiro-cli acp` v3) into OpenCode (tools + slash commands) | [Guide](agent-bridge/opencode/README.md#install) |
| 🧩 [**agent-bridge / pi**](agent-bridge/pi/README.md) | ![Pi](https://img.shields.io/badge/Pi-7C3AED?style=flat-square&logo=terminal&logoColor=white) | Bridges isolated Antigravity CLI (`agy acp`) and Kiro CLI (`kiro-cli acp` v3) into Pi as an installable extension package | `pi install ./agent-bridge/pi` |
| 🔌 [**agent-bridge / server**](agent-bridge/server/README.md) | ![Claude Code](https://img.shields.io/badge/Claude%20Code-D97706?style=flat-square&logo=anthropic&logoColor=white) | Claude Code MCP plugin for isolated Google Antigravity CLI sign-in (`/agy-login`) | [Guide](agent-bridge/server/README.md#install) |

> Overview of the shared ACP architecture & vendor ToS research: [`agent-bridge/README.md`](agent-bridge/README.md) · [`agent-bridge/RESEARCH.md`](agent-bridge/RESEARCH.md)

## Project Structure

```text
claude-mods/
├── .github/workflows/
│   ├── ci-agent-bridge.yml       # Ubuntu/Windows/macOS CI for core, OpenCode, Pi & MCP
│   ├── ci-better-diff.yml        # Claude Code validation & hook tests for better-diff
│   ├── ci-statusline.yml         # Cross-platform matrix for statusline
│   └── publish.yml               # Trusted npm release for statusline
├── statusline/                   # Zero-dependency Claude Code status line (npm package)
│   ├── GUIDE.md                  # Full usage & options guide
│   ├── DEVELOPMENT.md            # Local dev & release notes
│   └── src/
├── better-diff/                  # Side-by-side split diff plugin for Claude Code
│   ├── README.md                 # Plugin guide & install steps
│   └── hooks/
├── agent-bridge/                 # Antigravity & Kiro ACP bridge + Claude Code MCP plugin
│   ├── README.md                 # Architecture overview & permission modes
│   ├── RESEARCH.md               # Vendor terms & T3 Code ACP notes
│   ├── core/                     # Shared dependency-free ACP client, permissions & providers
│   ├── opencode/                 # Dedicated OpenCode v2 plugin + README
│   ├── pi/                       # Dedicated Pi v1.8 extension package + README
│   ├── server/                   # Existing Claude Code MCP plugin + README
│   └── test/                     # Offline node:test suite (fake-agy.mjs & fake-kiro.mjs)
├── CLAUDE.md                     # Repo conventions, commit rules & CI layout
└── LICENSE                       # MIT
```

## Contributing

Commit conventions, CI rules, and code style live in [`CLAUDE.md`](CLAUDE.md).

## License

[MIT](LICENSE) © 2026 lucasram20
