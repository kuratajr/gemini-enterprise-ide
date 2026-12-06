& {
  Set-StrictMode -Version Latest
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'

  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $repo = if (-not [string]::IsNullOrWhiteSpace($env:GEMINI_IDE_REPO)) { $env:GEMINI_IDE_REPO.Trim() } else { 'kuratajr/gemini-enterprise-ide' }
  $version = if (-not [string]::IsNullOrWhiteSpace($env:GEMINI_IDE_VERSION)) { $env:GEMINI_IDE_VERSION.Trim() } else { 'latest' }
  $downloadBase = if (-not [string]::IsNullOrWhiteSpace($env:GEMINI_IDE_DOWNLOAD_BASE)) {
    $env:GEMINI_IDE_DOWNLOAD_BASE.Trim().TrimEnd('/')
  } elseif ($version -eq 'latest') {
    "https://github.com/$repo/releases/latest/download"
  } else {
    "https://github.com/$repo/releases/download/$version"
  }

  $uninstall = $env:GEMINI_IDE_UNINSTALL -eq '1'
  $noOpenBrowser = $env:GEMINI_IDE_NO_OPEN_BROWSER -eq '1'
  $dryRun = $env:GEMINI_IDE_DRY_RUN -eq '1'

  $localAppData = $env:LOCALAPPDATA
  if ([string]::IsNullOrWhiteSpace($localAppData)) {
    $localAppData = Join-Path $env:USERPROFILE 'AppData\Local'
  }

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

  if ($uninstall) {
    Write-Host '[GeminiEnterpriseIDE] Starting uninstall...'
    $codeCmd = Find-CodeCli
    if (-not [string]::IsNullOrWhiteSpace($codeCmd)) {
      foreach ($extId in @('local.gemini-enterprise-ide', 'local.vscode-mcp-bridge')) {
        Write-Host "[GeminiEnterpriseIDE] Uninstalling VS Code extension '$extId'..."
        & $codeCmd --uninstall-extension $extId
        if ($LASTEXITCODE -ne 0) {
          Write-Host "[GeminiEnterpriseIDE] Extension '$extId' not installed or already removed."
        }
      }
    } else {
      Write-Warning '[GeminiEnterpriseIDE] VS Code CLI (code.cmd) not found. Uninstall "Gemini Enterprise IDE Bridge" manually in VS Code Extensions if present.'
    }

    $dirsToRemove = @(
      (Join-Path $localAppData 'GeminiEnterpriseIDE'),
      (Join-Path $env:USERPROFILE '.vscode\extensions\local.vscode-mcp-bridge-0.1.0'),
      (Join-Path $env:USERPROFILE '.vscode-mcp-bridge')
    )

    foreach ($dir in $dirsToRemove) {
      if (Test-Path -LiteralPath $dir) {
        Remove-Item -LiteralPath $dir -Recurse -Force
        Write-Host "[GeminiEnterpriseIDE] Removed: $dir"
      } else {
        Write-Host "[GeminiEnterpriseIDE] Not present: $dir"
      }
    }

    Write-Host ''
    Write-Host '===================================================================='
    Write-Host '  Gemini Enterprise IDE - Uninstall Complete'
    Write-Host '===================================================================='
    Write-Host '  1) Open edge://extensions/ (or chrome://extensions/) and remove'
    Write-Host '     the unpacked "MCP SuperAssistant G" extension.'
    Write-Host '  2) Reload VS Code (Ctrl+Shift+P -> Developer: Reload Window).'
    Write-Host '===================================================================='
    return
  }

  $zipName = 'GeminiEnterpriseIDE-latest.zip'
  $sumName = 'checksums.sha256'
  $tmp = Join-Path $env:TEMP ('GeminiEnterpriseIDE-setup-' + [guid]::NewGuid().ToString('N').Substring(0, 8))

  New-Item -ItemType Directory -Path $tmp -Force | Out-Null

  try {
    $zipPath = Join-Path $tmp $zipName
    $sumPath = Join-Path $tmp $sumName
    $extractDir = Join-Path $tmp 'extracted'

    $zipUrl = "$downloadBase/$zipName"
    $sumUrl = "$downloadBase/$sumName"

    Write-Host "[GeminiEnterpriseIDE] Downloading $zipUrl ..."
    Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing

    Write-Host "[GeminiEnterpriseIDE] Downloading $sumUrl ..."
    Invoke-WebRequest -Uri $sumUrl -OutFile $sumPath -UseBasicParsing

    $expectedHash = $null
    $sumLines = Get-Content -LiteralPath $sumPath
    foreach ($rawLine in $sumLines) {
      if ([string]::IsNullOrWhiteSpace($rawLine)) {
        continue
      }
      if ($rawLine -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
        $hashCandidate = $Matches[1].ToUpperInvariant()
        $fileCandidate = [System.IO.Path]::GetFileName($Matches[2].Trim())
        if ($fileCandidate -ieq $zipName) {
          $expectedHash = $hashCandidate
          break
        }
      }
    }

    if ([string]::IsNullOrWhiteSpace($expectedHash)) {
      throw "[GeminiEnterpriseIDE] Security verification failed: '$zipName' entry was not found in $sumName."
    }

    $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToUpperInvariant()
    if ($actualHash -ne $expectedHash) {
      throw "[GeminiEnterpriseIDE] Security verification failed: SHA256 mismatch for $zipName (expected $expectedHash, actual $actualHash)."
    }

    Write-Host "[GeminiEnterpriseIDE] SHA256 verified: $actualHash"
    Write-Host '[GeminiEnterpriseIDE] Extracting release archive...'
    Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force

    $installerScript = $null
    $directInstaller = Join-Path $extractDir 'Install.ps1'
    if (Test-Path -LiteralPath $directInstaller) {
      $installerScript = $directInstaller
    } else {
      $childDirs = @(Get-ChildItem -LiteralPath $extractDir -Directory)
      foreach ($childDir in $childDirs) {
        $nestedInstaller = Join-Path $childDir.FullName 'Install.ps1'
        if (Test-Path -LiteralPath $nestedInstaller) {
          $installerScript = $nestedInstaller
          break
        }
      }
    }

    if ([string]::IsNullOrWhiteSpace($installerScript) -or -not (Test-Path -LiteralPath $installerScript)) {
      throw "[GeminiEnterpriseIDE] Extracted archive does not contain Install.ps1 under $extractDir."
    }

    if ($dryRun) {
      Write-Host "[GeminiEnterpriseIDE] Dry run installer located: $installerScript"
      Write-Host 'DRY_RUN_VERIFIED'
      return
    }

    $installArgs = @{}
    if ($noOpenBrowser) {
      $installArgs['NoOpenBrowser'] = $true
    }

    & $installerScript @installArgs
    if ($LASTEXITCODE -ne 0) {
      throw "[GeminiEnterpriseIDE] Installer exited with code $LASTEXITCODE."
    }
  } finally {
    if (Test-Path -LiteralPath $tmp) {
      Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}
