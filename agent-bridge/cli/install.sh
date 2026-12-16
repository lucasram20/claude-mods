#!/usr/bin/env sh
# Agent Bridge CLI Installer for macOS and Linux
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.sh | sh
# Optional environment variables:
#   AGENT_BRIDGE_VERSION=agent-bridge-v0.1.1   # Pin a specific release tag
#   AGENT_BRIDGE_HOME="$HOME/.agent-bridge"
#   AGENT_BRIDGE_FORCE=1                       # Force reinstall even if already up to date
#   AGENT_BRIDGE_NO_LAUNCH=1                   # Install/update CLI without launching interactive UI

set -eu

REPO="lucasram20/claude-mods"
TAG_PREFIX="agent-bridge-v"
INSTALL_ROOT="${AGENT_BRIDGE_HOME:-$HOME/.agent-bridge}"
LOCAL_BIN="${XDG_BIN_HOME:-$HOME/.local/bin}"
FORCE="${AGENT_BRIDGE_FORCE:-0}"

printf '\n====================================================================\n'
printf '  Agent Bridge Installer - Antigravity & Kiro ACP (OpenCode & Pi)\n'
printf '====================================================================\n\n'

# [1/4] Verify required tools
printf '[1/4] Checking Node.js, curl & tar...\n'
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

NODE_VER="$(node -p 'process.versions.node')"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  printf 'Error: Node.js 20+ is required (found v%s).\n' "$NODE_VER" >&2
  exit 1
fi
printf '      OK: Node.js v%s\n' "$NODE_VER"

# Detect platform & architecture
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

# [2/4] Resolve latest agent-bridge-v* release and compare against installed version
printf '[2/4] Checking installed Agent Bridge & latest GitHub release...\n'
TAG="${AGENT_BRIDGE_VERSION:-}"
if [ -z "$TAG" ]; then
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

TARGET_VERSION="${TAG#$TAG_PREFIX}"
CLI_ENTRY="${INSTALL_ROOT}/dist/cli.mjs"
VERSION_FILE="${INSTALL_ROOT}/version.json"
INSTALLED_VERSION=""
if [ -f "$VERSION_FILE" ]; then
  INSTALLED_VERSION="$(node -e "
    try {
      const d = JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'));
      if (typeof d.version === 'string') process.stdout.write(d.version.trim());
    } catch {}
  " "$VERSION_FILE")"
elif [ -f "$CLI_ENTRY" ]; then
  INSTALLED_VERSION="$(node "$CLI_ENTRY" --version 2>/dev/null | tr -d '[:space:]' || true)"
fi

if [ "$FORCE" != "1" ] && [ -f "$CLI_ENTRY" ] && [ -f "${INSTALL_ROOT}/runtime/core/bridge.ts" ] && [ "$INSTALLED_VERSION" = "$TARGET_VERSION" ]; then
  printf '      OK: Agent Bridge CLI v%s (%s) is already installed and up to date.\n' "$INSTALLED_VERSION" "$TAG"
  printf '[3/4] Skipping download (already on latest version).\n'
  printf '[4/4] Checking OpenCode & Pi plugin sync...\n'
  node "$CLI_ENTRY" --update
else
  if [ -n "$INSTALLED_VERSION" ]; then
    printf '      Update available: v%s -> v%s (%s)\n' "$INSTALLED_VERSION" "$TARGET_VERSION" "$TAG"
  else
    printf '      Installing latest release: %s\n' "$TAG"
  fi

  ASSET="agent-bridge-cli-${OS}-${ARCH}.tar.gz"
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

  printf '[3/4] Downloading %s & verifying SHA-256...\n' "$ASSET"
  curl -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"
  curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"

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
    printf '      OK: SHA-256 verified.\n'
  fi

  printf '[4/4] Extracting CLI & runtime into %s...\n' "$INSTALL_ROOT"
  mkdir -p "${TMP_DIR}/extract" "$INSTALL_ROOT"
  tar -xzf "${TMP_DIR}/${ASSET}" -C "${TMP_DIR}/extract"
  for folder in bin dist runtime; do
    rm -rf "${INSTALL_ROOT}/${folder}"
    cp -R "${TMP_DIR}/extract/${folder}" "${INSTALL_ROOT}/${folder}"
  done
  chmod +x "${INSTALL_ROOT}/bin/agent-bridge" "${INSTALL_ROOT}/dist/cli.mjs"

  node -e "
    const fs = require('node:fs');
    fs.writeFileSync(process.argv[1], JSON.stringify({ version: process.argv[2], tag: process.argv[3], installedAt: new Date().toISOString() }, null, 2) + '\n');
  " "$VERSION_FILE" "$TARGET_VERSION" "$TAG"

  mkdir -p "$LOCAL_BIN"
  ln -sf "${INSTALL_ROOT}/bin/agent-bridge" "${LOCAL_BIN}/agent-bridge"

  printf '      OK: Installed Agent Bridge CLI v%s (%s)\n' "$TARGET_VERSION" "$TAG"
  case ":$PATH:" in
    *":${LOCAL_BIN}:"*) ;;
    *)
      printf '      Note: add %s to your PATH (e.g. export PATH="%s:$PATH")\n' "$LOCAL_BIN" "$LOCAL_BIN"
      ;;
  esac

  # Auto-update any already-configured OpenCode/Pi installation to the new runtime version.
  node "$CLI_ENTRY" --update
fi

printf '\n'
if [ "${AGENT_BRIDGE_NO_LAUNCH:-0}" != "1" ] && [ -r /dev/tty ] && [ -w /dev/tty ]; then
  printf 'Launching interactive Agent Bridge CLI...\n'
  exec node "$CLI_ENTRY" </dev/tty >/dev/tty 2>/dev/tty
else
  printf 'Done! Run `agent-bridge` in your terminal to manage OpenCode & Pi providers.\n'
fi
