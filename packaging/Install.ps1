[CmdletBinding()]
param(
  [switch]$Uninstall,
  [switch]$NoOpenBrowser
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$vsixExtensionId = 'local.gemini-enterprise-ide'
$legacyExtensionDir = Join-Path $env:USERPROFILE '.vscode\extensions\local.vscode-mcp-bridge-0.1.0'

$localAppData = $env:LOCALAPPDATA
if ([string]::IsNullOrWhiteSpace($localAppData)) {
  $localAppData = Join-Path $env:USERPROFILE 'AppData\Local'
}
$browserExtBaseDir = Join-Path $localAppData 'GeminiEnterpriseIDE'
$browserExtTargetDir = Join-Path $browserExtBaseDir 'browser-extension'

function Find-CodeCli {
  $candidates = @(
    (Join-Path $localAppData 'Programs\Microsoft VS Code\bin\code.cmd'),
    'C:\Program Files\Microsoft VS Code\bin\code.cmd',
    'C:\Program Files (x86)\Microsoft VS Code\bin\code.cmd'
  )

  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) {
      return $candidate
    }
  }

  foreach ($cmdName in @('code.cmd', 'code')) {
    $cmd = Get-Command $cmdName -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source)) {
      return $cmd.Source
    }
  }

  return $null
}

function Find-MsEdge {
  $candidates = @(
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
    (Join-Path $localAppData 'Microsoft\Edge\Application\msedge.exe')
  )

  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) {
      return $candidate
    }
  }

  foreach ($cmdName in @('msedge.exe', 'msedge')) {
    $cmd = Get-Command $cmdName -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source)) {
      return $cmd.Source
    }
  }

  return $null
}

if ($Uninstall) {
  $codeCmd = Find-CodeCli
  if (-not [string]::IsNullOrWhiteSpace($codeCmd)) {
    Write-Host "[Install] Uninstalling VS Code extension '$vsixExtensionId'..."
    & $codeCmd --uninstall-extension $vsixExtensionId
    if ($LASTEXITCODE -ne 0) {
      Write-Warning "[Install] VS Code CLI exited with code $LASTEXITCODE (extension may already be uninstalled)."
    }
  } else {
    Write-Warning '[Install] VS Code CLI (code.cmd) was not found. Uninstall "Gemini Enterprise IDE Bridge" manually in VS Code Extensions if still present.'
  }

  if (Test-Path -LiteralPath $legacyExtensionDir) {
    Remove-Item -LiteralPath $legacyExtensionDir -Recurse -Force
    Write-Host "[Install] Removed legacy prototype directory: $legacyExtensionDir"
  }

  if (Test-Path -LiteralPath $browserExtTargetDir) {
    Remove-Item -LiteralPath $browserExtTargetDir -Recurse -Force
    Write-Host "[Install] Removed browser extension directory: $browserExtTargetDir"
  } else {
    Write-Host "[Install] Browser extension directory not present: $browserExtTargetDir"
  }

  if (Test-Path -LiteralPath $browserExtBaseDir) {
    $remaining = @(Get-ChildItem -LiteralPath $browserExtBaseDir -Force -ErrorAction SilentlyContinue)
    if ($remaining.Count -eq 0) {
      Remove-Item -LiteralPath $browserExtBaseDir -Force
    }
  }

  Write-Host ''
  Write-Host 'Uninstall complete. Final manual steps:'
  Write-Host '  1) Open edge://extensions/ and remove the unpacked "Supper Assistant GE" extension.'
  Write-Host '  2) Reload VS Code (Ctrl+Shift+P -> Developer: Reload Window).'
  exit 0
}

$vsixCandidates = @(
  Get-ChildItem -LiteralPath $PSScriptRoot -Filter 'gemini-enterprise-ide-*.vsix' -File |
    Sort-Object -Property @{ Expression = { $_.LastWriteTimeUtc }; Descending = $true }, @{ Expression = { $_.Name }; Descending = $true }
)
if ($vsixCandidates.Count -eq 0) {
  Write-Error "[Install] Missing VSIX package (gemini-enterprise-ide-*.vsix) next to Install.ps1 in: $PSScriptRoot"
  exit 1
}

$vsixItem = $vsixCandidates[0]
$vsixPath = $vsixItem.FullName
$vsixFileName = $vsixItem.Name
$detectedVersion = 'latest'
if ($vsixFileName -match '^gemini-enterprise-ide-(.+)\.vsix$') {
  $detectedVersion = $Matches[1]
}

$browserExtSourceDir = Join-Path $PSScriptRoot 'browser-extension'
$browserManifestSource = Join-Path $browserExtSourceDir 'manifest.json'
if (-not (Test-Path -LiteralPath $browserManifestSource)) {
  Write-Error "[Install] Missing browser extension manifest: $browserManifestSource"
  exit 1
}

$codeCmd = Find-CodeCli
if ([string]::IsNullOrWhiteSpace($codeCmd)) {
  Write-Error '[Install] Visual Studio Code CLI (code.cmd) was not found. Install VS Code from https://code.visualstudio.com/ and run Install.bat again.'
  exit 1
}

if (Test-Path -LiteralPath $legacyExtensionDir) {
  Write-Host "[Install] Removing legacy prototype extension: $legacyExtensionDir"
  Remove-Item -LiteralPath $legacyExtensionDir -Recurse -Force
}

Write-Host "[Install] Installing VS Code extension: $vsixFileName (v$detectedVersion)"
& $codeCmd --install-extension $vsixPath --force
if ($LASTEXITCODE -ne 0) {
  Write-Error "[Install] Failed to install VSIX via '$codeCmd' (exit code $LASTEXITCODE)."
  exit $LASTEXITCODE
}

if (-not (Test-Path -LiteralPath $browserExtBaseDir)) {
  New-Item -ItemType Directory -Path $browserExtBaseDir -Force | Out-Null
}

if (Test-Path -LiteralPath $browserExtTargetDir) {
  Write-Host "[Install] Replacing existing browser extension at: $browserExtTargetDir"
  Remove-Item -LiteralPath $browserExtTargetDir -Recurse -Force
}

Write-Host "[Install] Copying browser extension to: $browserExtTargetDir"
Copy-Item -LiteralPath $browserExtSourceDir -Destination $browserExtTargetDir -Recurse -Force

$installedManifest = Join-Path $browserExtTargetDir 'manifest.json'
if (-not (Test-Path -LiteralPath $installedManifest)) {
  Write-Error "[Install] Browser extension copy verification failed: missing $installedManifest"
  exit 1
}

if (-not $NoOpenBrowser) {
  $edgePath = Find-MsEdge
  if (-not [string]::IsNullOrWhiteSpace($edgePath)) {
    Write-Host '[Install] Opening Microsoft Edge Extensions (edge://extensions/)...'
    Start-Process -FilePath $edgePath -ArgumentList @('edge://extensions/') | Out-Null
  } else {
    Write-Warning '[Install] Microsoft Edge (msedge.exe) not found automatically. Open edge://extensions/ manually.'
  }

  Write-Host "[Install] Opening Explorer at: $browserExtTargetDir"
  Start-Process -FilePath 'explorer.exe' -ArgumentList @("`"$browserExtTargetDir`"") | Out-Null
}

Write-Host ''
Write-Host '===================================================================='
Write-Host "  Gemini Enterprise IDE v$detectedVersion - Installed!"
Write-Host '===================================================================='
Write-Host '  1) Enable "Developer mode" in Edge Extensions (edge://extensions/)'
Write-Host '  2) Click "Load unpacked" and pick the folder that just opened:'
Write-Host "     $browserExtTargetDir"
Write-Host '  3) Reload VS Code (Ctrl+Shift+P -> Developer: Reload Window)'
Write-Host '     and click "Gemini Chat" on the bottom status bar!'
Write-Host '===================================================================='
Write-Host 'Note: You can safely delete the unzipped download folder after step 2.'
exit 0
