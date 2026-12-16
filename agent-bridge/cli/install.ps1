# Agent Bridge CLI Installer for Windows (PowerShell)
# Usage:
#   irm https://raw.githubusercontent.com/lucasram20/claude-mods/main/agent-bridge/cli/install.ps1 | iex
# Optional environment variables:
#   $env:AGENT_BRIDGE_VERSION   = "agent-bridge-v0.1.1"  # Pin a specific release tag
#   $env:AGENT_BRIDGE_HOME      = "$env:USERPROFILE\.agent-bridge"
#   $env:AGENT_BRIDGE_FORCE     = "1"                    # Force reinstall even if already up to date
#   $env:AGENT_BRIDGE_NO_LAUNCH = "1"                    # Install/update CLI without launching interactive UI

$ErrorActionPreference = 'Stop'
# Prevent Windows PowerShell 5.1 Invoke-WebRequest / Expand-Archive progress UI from stalling downloads.
$ProgressPreference = 'SilentlyContinue'
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Newer PowerShell / .NET handles TLS 1.2+ by default.
}

$Repo = 'lucasram20/claude-mods'
$TagPrefix = 'agent-bridge-v'
$InstallRoot = if ($env:AGENT_BRIDGE_HOME) { $env:AGENT_BRIDGE_HOME } else { Join-Path $env:USERPROFILE '.agent-bridge' }
$Force = $env:AGENT_BRIDGE_FORCE -eq '1'

Write-Host ''
Write-Host '====================================================================' -ForegroundColor Cyan
Write-Host '  Agent Bridge Installer - Antigravity & Kiro ACP (OpenCode & Pi)' -ForegroundColor Cyan
Write-Host '====================================================================' -ForegroundColor Cyan
Write-Host ''

# [1/4] Verify Node.js >= 20
Write-Host '[1/4] Checking Node.js runtime...' -ForegroundColor Gray
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw 'Node.js 20+ is required. Install it from https://nodejs.org or run: winget install OpenJS.NodeJS.LTS'
}
$nodeVersionRaw = (& node -v).Trim()
$nodeMajor = [int](($nodeVersionRaw -replace '^v', '').Split('.')[0])
if ($nodeMajor -lt 20) {
  throw "Node.js 20+ is required (found $nodeVersionRaw). Update Node.js and re-run."
}
Write-Host "      OK: Node.js $nodeVersionRaw" -ForegroundColor DarkGreen

# [2/4] Resolve latest agent-bridge-v* release and compare against installed version
Write-Host '[2/4] Checking installed Agent Bridge & latest GitHub release...' -ForegroundColor Gray
$tag = $env:AGENT_BRIDGE_VERSION
if (-not $tag) {
  $headers = @{ 'User-Agent' = 'agent-bridge-installer'; 'Accept' = 'application/vnd.github+json' }
  $releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases?per_page=30" -Headers $headers -TimeoutSec 20
  $match = $releases | Where-Object { -not $_.draft -and $_.tag_name -like "$TagPrefix*" } | Select-Object -First 1
  if (-not $match) {
    throw "No $TagPrefix* release found on https://github.com/$Repo/releases"
  }
  $tag = $match.tag_name
}
$targetVersion = $tag.Substring($TagPrefix.Length)

$cliEntry = Join-Path $InstallRoot 'dist\cli.mjs'
$versionFile = Join-Path $InstallRoot 'version.json'
$installedVersion = $null
if (Test-Path $versionFile) {
  try {
    $stamp = Get-Content $versionFile -Raw | ConvertFrom-Json
    if ($stamp.version) { $installedVersion = [string]$stamp.version }
  } catch {
    $installedVersion = $null
  }
} elseif (Test-Path $cliEntry) {
  try {
    $installedVersion = (& node $cliEntry --version 2>$null).Trim()
  } catch {
    $installedVersion = $null
  }
}

$alreadyLatest = (-not $Force) -and (Test-Path $cliEntry) -and (Test-Path (Join-Path $InstallRoot 'runtime\core\bridge.ts')) -and ($installedVersion -eq $targetVersion)

if ($alreadyLatest) {
  Write-Host "      OK: Agent Bridge CLI v$installedVersion ($tag) is already installed and up to date." -ForegroundColor Green
  Write-Host '[3/4] Skipping download (already on latest version).' -ForegroundColor DarkGray
  Write-Host '[4/4] Checking OpenCode & Pi plugin sync...' -ForegroundColor Gray
  & node $cliEntry --update
} else {
  if ($installedVersion) {
    Write-Host "      Update available: v$installedVersion -> v$targetVersion ($tag)" -ForegroundColor Yellow
  } else {
    Write-Host "      Installing latest release: $tag" -ForegroundColor Cyan
  }

  $assetName = 'agent-bridge-cli-windows-x64.zip'
  $baseUrl = "https://github.com/$Repo/releases/download/$tag"
  $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agent-bridge-install-" + [System.Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

  try {
    $zipPath = Join-Path $tempDir $assetName
    $sumsPath = Join-Path $tempDir 'SHA256SUMS.txt'

    Write-Host "[3/4] Downloading $assetName & verifying SHA-256..." -ForegroundColor Gray
    Invoke-WebRequest -Uri "$baseUrl/$assetName" -OutFile $zipPath -UseBasicParsing -TimeoutSec 60
    Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS.txt" -OutFile $sumsPath -UseBasicParsing -TimeoutSec 30

    $expectedLine = Get-Content $sumsPath | Where-Object { $_ -match ([regex]::Escape($assetName) + '$') } | Select-Object -First 1
    if ($expectedLine) {
      $expectedHash = ($expectedLine.Trim() -split '\s+')[0].ToLowerInvariant()
      $actualHash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($expectedHash -ne $actualHash) {
        throw "SHA-256 checksum mismatch for $assetName (expected $expectedHash, got $actualHash)"
      }
      Write-Host '      OK: SHA-256 verified.' -ForegroundColor DarkGreen
    }

    Write-Host "[4/4] Extracting CLI & runtime into $InstallRoot..." -ForegroundColor Gray
    $extractDir = Join-Path $tempDir 'extract'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractDir)

    New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
    foreach ($folder in @('bin', 'dist', 'runtime')) {
      $dest = Join-Path $InstallRoot $folder
      if (Test-Path $dest) { Remove-Item -Path $dest -Recurse -Force }
      Copy-Item -Path (Join-Path $extractDir $folder) -Destination $dest -Recurse -Force
    }

    $stampJson = @{
      version     = $targetVersion
      tag         = $tag
      installedAt = (Get-Date).ToUniversalTime().ToString('o')
    } | ConvertTo-Json
    Set-Content -Path $versionFile -Value $stampJson -Encoding UTF8
  } finally {
    if (Test-Path $tempDir) { Remove-Item -Path $tempDir -Recurse -Force -ErrorAction SilentlyContinue }
  }

  # Ensure ~/.agent-bridge/bin is on User PATH
  $binDir = Join-Path $InstallRoot 'bin'
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $parts = if ($userPath) { $userPath -split ';' | Where-Object { $_ } } else { @() }
  if (-not ($parts | Where-Object { $_.TrimEnd('\') -ieq $binDir.TrimEnd('\') })) {
    $nextUserPath = ($parts + $binDir) -join ';'
    [Environment]::SetEnvironmentVariable('Path', $nextUserPath, 'User')
    Write-Host "      Added $binDir to your User PATH." -ForegroundColor Green
  }
  if (-not (($env:PATH -split ';') | Where-Object { $_.TrimEnd('\') -ieq $binDir.TrimEnd('\') })) {
    $env:PATH = "$binDir;$env:PATH"
  }

  Write-Host "      OK: Installed Agent Bridge CLI v$targetVersion ($tag)" -ForegroundColor Green
  # Auto-update any already-configured OpenCode/Pi installation to the new runtime version.
  & node $cliEntry --update
}

Write-Host ''
if ($env:AGENT_BRIDGE_NO_LAUNCH -ne '1') {
  Write-Host 'Launching interactive Agent Bridge CLI...' -ForegroundColor Cyan
  & node $cliEntry
} else {
  Write-Host 'Done! Run `agent-bridge` anytime to manage OpenCode & Pi providers.' -ForegroundColor Cyan
}
