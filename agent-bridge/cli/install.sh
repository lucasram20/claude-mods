#!/usr/bin/env sh
# Agent Bridge CLI Installer for macOS and Linux
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.sh | sh
# Optional environment variables:
#   AGENT_BRIDGE_VERSION=agent-bridge-v0.1.0   # Pin a specific release tag
#   AGENT_BRIDGE_HOME="$HOME/.agent-bridge"
#   AGENT_BRIDGE_NO_LAUNCH=1                   # Install CLI only without launching interactive UI

set -eu

REPO="lucasram20/claude-mods"
TAG_PREFIX="agent-bridge-v"
INSTALL_ROOT="${AGENT_BRIDGE_HOME:-$HOME/.agent-bridge}"
LOCAL_BIN="${XDG_BIN_HOME:-$HOME/.local/bin}"

printf '\nAgent Bridge Installer — Antigravity & Kiro ACP for OpenCode & Pi\n\n'

# 1. Verify required tools
if ! command -v node >/dev/null 2>&1; then
  printf 'Error: Node.js 20+ is required. Install it from https://nodejs.org and re-run.\n' >&2
  exit 1
fi
if ! command -v curl >/dev/null 2>&1; then
  printf 'Error: curl is required.\n' >&2
  exit 1
fi
if ! command -v tar >/dev/null 2>&1; then
  printf 'Error: tar is required.\n' >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  printf 'Error: Node.js 20+ is required (found v%s).\n' "$(node -p 'process.versions.node')" >&2
  exit 1
fi

# 2. Detect platform & architecture
OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$OS_RAW" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *)
    printf 'Error: Unsupported OS "%s". On Windows, use install.ps1 in PowerShell.\n' "$OS_RAW" >&2
    exit 1
    ;;
esac

case "$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="x64" ;;
  *)
    printf 'Error: Unsupported CPU architecture "%s".\n' "$ARCH_RAW" >&2
    exit 1
    ;;
esac

# 3. Resolve latest agent-bridge-v* release tag
TAG="${AGENT_BRIDGE_VERSION:-}"
if [ -z "$TAG" ]; then
  printf 'Checking latest %s* release from github.com/%s...\n' "$TAG_PREFIX" "$REPO"
  RELEASES_JSON="$(curl -fsSL -H 'Accept: application/vnd.github+json' -H 'User-Agent: agent-bridge-installer' "https://api.github.com/repos/$REPO/releases?per_page=30")"
  TAG="$(printf '%s' "$RELEASES_JSON" | node -e "
    const list = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    const hit = Array.isArray(list) ? list.find((r) => !r.draft && typeof r.tag_name === 'string' && r.tag_name.startsWith('$TAG_PREFIX')) : null;
    if (hit) process.stdout.write(hit.tag_name);
  ")"
  if [ -z "$TAG" ]; then
    printf 'Error: No %s* release found on https://github.com/%s/releases\n' "$TAG_PREFIX" "$REPO" >&2
    exit 1
  fi
fi

ASSET="agent-bridge-cli-${OS}-${ARCH}.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

printf 'Downloading %s (%s)...\n' "$ASSET" "$TAG"
curl -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"
curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"

# 4. Verify SHA-256 checksum
EXPECTED_HASH="$(grep " ${ASSET}\$" "${TMP_DIR}/SHA256SUMS.txt" | awk '{print $1}' | head -n 1 || true)"
if [ -n "$EXPECTED_HASH" ]; then
  ACTUAL_HASH="$(node -e "
    const crypto = require('node:crypto');
    const fs = require('node:fs');
    const hash = crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex');
    process.stdout.write(hash);
  " "${TMP_DIR}/${ASSET}")"
  if [ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]; then
    printf 'Error: SHA-256 mismatch for %s (expected %s, got %s)\n' "$ASSET" "$EXPECTED_HASH" "$ACTUAL_HASH" >&2
    exit 1
  fi
  printf 'Verified SHA-256 checksum.\n'
fi

# 5. Extract CLI + runtime while preserving existing isolated Antigravity profile & Pi state
mkdir -p "${TMP_DIR}/extract" "$INSTALL_ROOT"
tar -xzf "${TMP_DIR}/${ASSET}" -C "${TMP_DIR}/extract"
for folder in bin dist runtime; do
  rm -rf "${INSTALL_ROOT}/${folder}"
  cp -R "${TMP_DIR}/extract/${folder}" "${INSTALL_ROOT}/${folder}"
done
chmod +x "${INSTALL_ROOT}/bin/agent-bridge" "${INSTALL_ROOT}/dist/cli.mjs"

# 6. Link `agent-bridge` into ~/.local/bin
mkdir -p "$LOCAL_BIN"
ln -sf "${INSTALL_ROOT}/bin/agent-bridge" "${LOCAL_BIN}/agent-bridge"

printf 'Installed agent-bridge CLI (%s) to %s\n' "$TAG" "$INSTALL_ROOT"
case ":$PATH:" in
  *":${LOCAL_BIN}:"*) ;;
  *)
    printf 'Note: add %s to your PATH (e.g. export PATH="%s:$PATH")\n' "$LOCAL_BIN" "$LOCAL_BIN"
    ;;
esac
printf '\n'

if [ "${AGENT_BRIDGE_NO_LAUNCH:-0}" != "1" ] && [ -r /dev/tty ] && [ -w /dev/tty ]; then
  exec "${INSTALL_ROOT}/bin/agent-bridge" </dev/tty >/dev/tty 2>/dev/tty
else
  printf 'Run `agent-bridge` in your terminal to launch the interactive installer.\n'
fi
