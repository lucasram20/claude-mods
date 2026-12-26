import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const cliRoot = resolve(__dirname, '..')
const bridgeRoot = resolve(cliRoot, '..')
const outDir = join(cliRoot, 'release')

const platformArg = process.argv[2] ?? process.platform
const archArg = process.argv[3] ?? process.arch

const normalizedPlatform =
  platformArg === 'win32' || platformArg === 'windows'
    ? 'windows'
    : platformArg === 'darwin' || platformArg === 'macos'
      ? 'darwin'
      : 'linux'

const normalizedArch = archArg === 'arm64' || archArg === 'aarch64' ? 'arm64' : 'x64'
const artifactBase = `agent-bridge-cli-${normalizedPlatform}-${normalizedArch}`
const stageDir = join(outDir, artifactBase)

const distEntry = join(cliRoot, 'dist', 'cli.mjs')
if (!existsSync(distEntry)) {
  throw new Error(`Missing built CLI bundle at ${distEntry}. Run \`npm run build\` first.`)
}

rmSync(stageDir, { recursive: true, force: true })
mkdirSync(join(stageDir, 'bin'), { recursive: true })
mkdirSync(join(stageDir, 'dist'), { recursive: true })
mkdirSync(join(stageDir, 'runtime'), { recursive: true })

// Bundle ONLY the Ink installer CLI + unified Agent Bridge runtime (core, opencode, pi, claude, codex, .claude-plugin, hooks).
// Never includes statusline, better-diff, or tests.
cpSync(distEntry, join(stageDir, 'dist', 'cli.mjs'))
for (const subdir of ['core', 'opencode', 'pi', 'claude', 'codex', '.claude-plugin', 'hooks']) {
  cpSync(join(bridgeRoot, subdir), join(stageDir, 'runtime', subdir), { recursive: true })
}

if (normalizedPlatform === 'windows') {
  const cmdLauncher = [
    '@echo off',
    'setlocal',
    'node "%~dp0..\\dist\\cli.mjs" %*',
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n')
  const ps1Launcher = [
    '$ErrorActionPreference = "Stop"',
    '$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path',
    '& node (Join-Path $scriptDir "..\\dist\\cli.mjs") @args',
    'exit $LASTEXITCODE',
    '',
  ].join('\r\n')
  writeFileSync(join(stageDir, 'bin', 'agent-bridge.cmd'), cmdLauncher, 'utf8')
  writeFileSync(join(stageDir, 'bin', 'agent-bridge.ps1'), ps1Launcher, 'utf8')
} else {
  const shLauncher = [
    '#!/usr/bin/env sh',
    'set -eu',
    'SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'exec node "$SCRIPT_DIR/../dist/cli.mjs" "$@"',
    '',
  ].join('\n')
  const binPath = join(stageDir, 'bin', 'agent-bridge')
  writeFileSync(binPath, shLauncher, 'utf8')
  chmodSync(binPath, 0o755)
  chmodSync(join(stageDir, 'dist', 'cli.mjs'), 0o755)
}

mkdirSync(outDir, { recursive: true })
if (normalizedPlatform === 'windows') {
  const archive = join(outDir, `${artifactBase}.zip`)
  rmSync(archive, { force: true })
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${archive}' -Force`,
      ],
      { stdio: 'inherit', windowsHide: true },
    )
  } else {
    execFileSync('zip', ['-rq', archive, '.'], { cwd: stageDir, stdio: 'inherit' })
  }
  console.log(`Packaged ${archive}`)
} else {
  const archive = join(outDir, `${artifactBase}.tar.gz`)
  rmSync(archive, { force: true })
  execFileSync('tar', ['-czf', archive, '-C', stageDir, '.'], { stdio: 'inherit' })
  console.log(`Packaged ${archive}`)
}
