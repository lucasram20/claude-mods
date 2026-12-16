# Agent Bridge CLI Installer for Windows (PowerShell)
# Usage:
#   irm https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.ps1 | iex
# Optional environment variables:
#   $env:AGENT_BRIDGE_VERSION   = "agent-bridge-v0.1.0"  # Pin a specific release tag
#   $env:AGENT_BRIDGE_HOME      = "$env:USERPROFILE\.agent-bridge"
#   $env:AGENT_BRIDGE_NO_LAUNCH = "1"                    # Install CLI only without opening the interactive UI

$ErrorActionPreference = 'Stop'
$Repo = 'lucasram20/claude-mods'
$TagPrefix = 'agent-bridge-v'
$InstallRoot = if ($env:AGENT_BRIDGE_HOME) { $env:AGENT_BRIDGE_HOME } else { Join-Path $env:USERPROFILE '.agent-bridge' }

Write-Host ''
Write-Host 'Agent Bridge Installer — Antigravity & Kiro ACP for OpenCode & Pi' -ForegroundColor Cyan
Write-Host ''

# 1. Verify Node.js >= 20 is available
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error 'Node.js 20+ is required. Install it from https://nodejs.org or run: winget install OpenJS.NodeJS.LTS'
  exit 1
}
$nodeVersionRaw = (& node -v).Trim()
$nodeMajor = [int](($nodeVersionRaw -replace '^v', '').Split('.')[0])
if ($nodeMajor -lt 20) {
  Write-Error "Node.js 20+ is required (found $nodeVersionRaw). Update Node.js and re-run."
  exit 1
}

# 2. Resolve latest agent-bridge-v* release tag from GitHub Releases
$tag = $env:AGENT_BRIDGE_VERSION
if (-not $tag) {
  Write-Host "Checking latest $TagPrefix* release from github.com/$Repo..." -ForegroundColor DarkGray
  $headers = @{ 'User-Agent' = 'agent-bridge-installer'; 'Accept' = 'application/vnd.github+json' }
  $releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases?per_page=30" -Headers $headers
  $match = $releases | Where-Object { -not $_.draft -and $_.tag_name -like "$TagPrefix*" } | Select-Object -First 1
  if (-not $match) {
    Write-Error "No $TagPrefix* release found on https://github.com/$Repo/releases"
    exit 1
  }
  $tag = $match.tag_name
}

$assetName = 'agent-bridge-cli-windows-x64.zip'
$baseUrl = "https://github.com/$Repo/releases/download/$tag"
$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agent-bridge-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

try {
  $zipPath = Join-Path $tempDir $assetName
  $sumsPath = Join-Path $tempDir 'SHA256SUMS.txt'

  Write-Host "Downloading $assetName ($tag)..." -ForegroundColor Gray
  Invoke-WebRequest -Uri "$baseUrl/$assetName" -OutFile $zipPath -UseBasicParsing
  Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS.txt" -OutFile $sumsPath -UseBasicParsing

  # 3. Verify SHA-256 checksum
  $expectedLine = Get-Content $sumsPath | Where-Object { $_ -match ([regex]::Escape($assetName) + '$') } | Select-Object -First 1
  if ($expectedLine) {
    $expectedHash = ($expectedLine.Trim() -split '\s+')[0].ToLowerInvariant()
    $actualHash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($expectedHash -ne $actualHash) {
      Write-Error "SHA-256 checksum mismatch for $assetName (expected $expectedHash, got $actualHash)"
      exit 1
    }
    Write-Host 'Verified SHA-256 checksum.' -ForegroundColor DarkGreen
  }

  # 4. Extract CLI + runtime while preserving existing isolated Antigravity profile & Pi state
  $extractDir = Join-Path $tempDir 'extract'
  Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force

  New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
  foreach ($folder in @('bin', 'dist', 'runtime')) {
    $dest = Join-Path $InstallRoot $folder
    if (Test-Path $dest) { Remove-Item -Path $dest -Recurse -Force }
    Copy-Item -Path (Join-Path $extractDir $folder) -Destination $dest -Recurse -Force
  }
} finally {
  if (Test-Path $tempDir) { Remove-Item -Path $tempDir -Recurse -Force -ErrorAction SilentlyContinue }
}

# 5. Add ~/.agent-bridge/bin to user PATH if missing
$binDir = Join-Path $InstallRoot 'bin'
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = if ($userPath) { $userPath -split ';' | Where-Object { $_ } } else { @() }
if (-not ($parts | Where-Object { $_.TrimEnd('\') -ieq $binDir.TrimEnd('\') })) {
  $nextUserPath = ($parts + $binDir) -join ';'
  [Environment]::SetEnvironmentVariable('Path', $nextUserPath, 'User')
  Write-Host "Added $binDir to your User PATH." -ForegroundColor Green
}
if (-not (($env:PATH -split ';') | Where-Object { $_.TrimEnd('\') -ieq $binDir.TrimEnd('\') })) {
  $env:PATH = "$binDir;$env:PATH"
}

Write-Host "Installed agent-bridge CLI ($tag) to $InstallRoot" -ForegroundColor Green
Write-Host ''

if ($env:AGENT_BRIDGE_NO_LAUNCH -ne '1') {
  & (Join-Path $binDir 'agent-bridge.cmd')
} else {
  Write-Host 'Run `agent-bridge` in your terminal to launch the interactive installer.' -ForegroundColor Cyan
}
