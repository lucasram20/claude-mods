# agent-bridge CLI Installer (Ink + TypeScript)

[![Release / agent-bridge CLI](https://github.com/lucasram20/claude-mods/actions/workflows/release-agent-bridge-cli.yml/badge.svg)](https://github.com/lucasram20/claude-mods/actions/workflows/release-agent-bridge-cli.yml)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-2563EB)](#quick-install)

Interactive **TypeScript + Ink** CLI installer for **Agent Bridge** — installs and manages **Google Antigravity (isolated ACP)** and **Kiro (ACP v3)** as native model providers in **OpenCode** and **Pi**.

> **Scope:** Installs **only** Agent Bridge (`agy-acp` and `kiro-acp`) for OpenCode and Pi. `statusline` and `better-diff` are not included.

## Quick Install

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.ps1 | iex
```

### macOS & Linux (bash / zsh)

```bash
curl -fsSL https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.sh | sh
```

Both bootstrap scripts download the platform archive for the latest `agent-bridge-v*` GitHub Release, verify its SHA-256 checksum against `SHA256SUMS.txt`, install the `agent-bridge` command + runtime into `~/.agent-bridge`, and launch the interactive Ink installer.

## Commands & Flags

| Command | Description |
| --- | --- |
| `agent-bridge` | Launch the interactive Ink TUI installer (install/update OpenCode & Pi, sign in to isolated Antigravity or Kiro, disconnect accounts, uninstall) |
| `agent-bridge --install [all\|opencode\|pi]` | Non-interactive install & config patching (creates `.bak-pre-agent-bridge` backups first) |
| `agent-bridge --uninstall [all\|opencode\|pi]` | Remove only Agent Bridge entries from OpenCode / Pi configs |
| `agent-bridge --status [--json]` | Print detected OpenCode, Pi, Antigravity & Kiro status |
| `agent-bridge --version` | Print installed CLI version |

## Local Development

```sh
cd agent-bridge/cli
npm ci
npm run check
node dist/cli.mjs
```
