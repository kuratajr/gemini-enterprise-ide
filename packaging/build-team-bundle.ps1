[CmdletBinding()]
param(
  [string]$RepoRoot = '',
  [string]$Version = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  $RepoRoot = Split-Path -Parent $PSScriptRoot
}

$nodeCmd = Get-Command 'node' -ErrorAction SilentlyContinue
if ($null -eq $nodeCmd -or [string]::IsNullOrWhiteSpace($nodeCmd.Source)) {
  Write-Error '[build-team-bundle] Node.js (>=20) was not found in PATH. Install Node.js 20+ to run build-release.mjs.'
  exit 1
}

$packagerScript = Join-Path $PSScriptRoot 'build-release.mjs'
if (-not (Test-Path -LiteralPath $packagerScript)) {
  Write-Error "[build-team-bundle] Missing cross-platform packager: $packagerScript"
  exit 1
}

$nodeArgs = @($packagerScript, '--repo-root', $RepoRoot)
if (-not [string]::IsNullOrWhiteSpace($Version)) {
  $nodeArgs += @('--version', $Version)
}

$prevErrorAction = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
  & $nodeCmd.Source @nodeArgs
  $exitCode = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $prevErrorAction
}

exit $exitCode
