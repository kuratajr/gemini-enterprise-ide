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

if ([string]::IsNullOrWhiteSpace($Version)) {
  $pkgCandidates = @(
    (Join-Path $RepoRoot 'vscode-extension\package.json'),
    (Join-Path $RepoRoot 'vscode-mcp-bridge\extension\package.json')
  )
  foreach ($pkgPath in $pkgCandidates) {
    if (Test-Path -LiteralPath $pkgPath) {
      $pkgObj = Get-Content -LiteralPath $pkgPath -Raw | ConvertFrom-Json
      if ($null -ne $pkgObj -and -not [string]::IsNullOrWhiteSpace($pkgObj.version)) {
        $Version = [string]$pkgObj.version
        break
      }
    }
  }
}

if ([string]::IsNullOrWhiteSpace($Version)) {
  $Version = '0.2.2'
}
$Version = $Version.Trim().TrimStart('v', 'V')

$bundleName = "GeminiEnterpriseIDE-v$Version"
$latestZipName = 'GeminiEnterpriseIDE-latest.zip'
$vsixFileName = "gemini-enterprise-ide-$Version.vsix"
$checksumsFileName = 'checksums.sha256'

$releaseDir = Join-Path $RepoRoot 'release'
$vsixSource = Join-Path $releaseDir $vsixFileName

$browserDistCandidates = @(
  (Join-Path $RepoRoot 'browser-extension-src\dist'),
  (Join-Path $RepoRoot 'MCP-SuperAssistant-G\dist')
)
$browserDistDir = $null
foreach ($candidate in $browserDistCandidates) {
  if (Test-Path -LiteralPath (Join-Path $candidate 'manifest.json')) {
    $browserDistDir = $candidate
    break
  }
}

$packagingFiles = @(
  'Install.bat',
  'Install.ps1',
  'HUONG_DAN_CAI_NHANH.md'
)

if (-not (Test-Path -LiteralPath $vsixSource)) {
  Write-Error "[build-team-bundle] Missing VSIX input: $vsixSource. Run 'npm run package:vsix' first."
  exit 1
}

if ([string]::IsNullOrWhiteSpace($browserDistDir)) {
  Write-Error "[build-team-bundle] Missing browser extension build (manifest.json) under browser-extension-src\dist or MCP-SuperAssistant-G\dist."
  exit 1
}

foreach ($fileName in $packagingFiles) {
  $srcPath = Join-Path $PSScriptRoot $fileName
  if (-not (Test-Path -LiteralPath $srcPath)) {
    Write-Error "[build-team-bundle] Missing packaging file: $srcPath"
    exit 1
  }
}

$stagingDir = Join-Path $releaseDir $bundleName
$stagingBrowserDir = Join-Path $stagingDir 'browser-extension'
$zipPath = Join-Path $releaseDir "$bundleName.zip"
$latestZipPath = Join-Path $releaseDir $latestZipName
$checksumsPath = Join-Path $releaseDir $checksumsFileName

if (Test-Path -LiteralPath $stagingDir) {
  Write-Host "[build-team-bundle] Cleaning existing staging directory: $stagingDir"
  Remove-Item -LiteralPath $stagingDir -Recurse -Force
}

New-Item -ItemType Directory -Path $stagingBrowserDir -Force | Out-Null

Write-Host "[build-team-bundle] Staging $vsixFileName (v$Version)..."
Copy-Item -LiteralPath $vsixSource -Destination (Join-Path $stagingDir $vsixFileName) -Force

Write-Host "[build-team-bundle] Staging browser-extension from $browserDistDir ..."
$distItems = Get-ChildItem -LiteralPath $browserDistDir -Force
foreach ($item in $distItems) {
  Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $stagingBrowserDir $item.Name) -Recurse -Force
}

Write-Host '[build-team-bundle] Staging installer scripts and quick-start guide...'
foreach ($fileName in $packagingFiles) {
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot $fileName) -Destination (Join-Path $stagingDir $fileName) -Force
}

$requiredStaged = @(
  (Join-Path $stagingDir $vsixFileName),
  (Join-Path $stagingBrowserDir 'manifest.json'),
  (Join-Path $stagingDir 'Install.bat'),
  (Join-Path $stagingDir 'Install.ps1'),
  (Join-Path $stagingDir 'HUONG_DAN_CAI_NHANH.md')
)
foreach ($req in $requiredStaged) {
  if (-not (Test-Path -LiteralPath $req)) {
    Write-Error "[build-team-bundle] Staging verification failed; missing: $req"
    exit 1
  }
}

if (Test-Path -LiteralPath $zipPath) {
  Remove-Item -LiteralPath $zipPath -Force
}

Write-Host "[build-team-bundle] Compressing archive: $zipPath"
Compress-Archive -Path $stagingDir -DestinationPath $zipPath -Force

if (-not (Test-Path -LiteralPath $zipPath)) {
  Write-Error "[build-team-bundle] Failed to create archive: $zipPath"
  exit 1
}

Copy-Item -LiteralPath $zipPath -Destination $latestZipPath -Force

$vsixInfo = Get-Item -LiteralPath $vsixSource
$zipInfo = Get-Item -LiteralPath $zipPath
$latestZipInfo = Get-Item -LiteralPath $latestZipPath
$vsixHash = (Get-FileHash -LiteralPath $vsixSource -Algorithm SHA256).Hash.ToUpperInvariant()
$zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToUpperInvariant()
$latestZipHash = (Get-FileHash -LiteralPath $latestZipPath -Algorithm SHA256).Hash.ToUpperInvariant()
$browserFileCount = @(Get-ChildItem -LiteralPath $stagingBrowserDir -Recurse -File).Count

$checksumLines = @(
  "$latestZipHash  $latestZipName",
  "$zipHash  $bundleName.zip",
  "$vsixHash  $vsixFileName"
)
$checksumContent = ($checksumLines -join "`n") + "`n"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($checksumsPath, $checksumContent, $utf8NoBom)

Write-Host ''
Write-Host '===================================================================='
Write-Host "  Team Release Bundle Built: $bundleName"
Write-Host '===================================================================='
Write-Host ("  Staging dir : {0} ({1} browser-extension files)" -f $stagingDir, $browserFileCount)
Write-Host ("  VSIX size   : {0:N0} bytes ({1:N2} MB)" -f $vsixInfo.Length, ($vsixInfo.Length / 1MB))
Write-Host ("  VSIX SHA256 : {0}" -f $vsixHash)
Write-Host ("  ZIP path    : {0}" -f $zipInfo.FullName)
Write-Host ("  ZIP size    : {0:N0} bytes ({1:N2} MB)" -f $zipInfo.Length, ($zipInfo.Length / 1MB))
Write-Host ("  ZIP SHA256  : {0}" -f $zipHash)
Write-Host ("  Latest ZIP  : {0} ({1:N0} bytes)" -f $latestZipInfo.FullName, $latestZipInfo.Length)
Write-Host ("  Checksums   : {0}" -f $checksumsPath)
Write-Host '===================================================================='
exit 0
