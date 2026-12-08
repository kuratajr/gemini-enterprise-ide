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

  $mode = if (-not [string]::IsNullOrWhiteSpace($env:GEMINI_IDE_MODE)) { $env:GEMINI_IDE_MODE.Trim().ToLowerInvariant() } else { 'auto' }
  if ($mode -notin @('auto', 'daemon', 'vscode', 'both')) {
    throw "[GeminiEnterpriseIDE] Invalid GEMINI_IDE_MODE '$mode'. Expected: auto, daemon, vscode, or both."
  }

  $browserPref = if (-not [string]::IsNullOrWhiteSpace($env:GEMINI_IDE_BROWSER)) { $env:GEMINI_IDE_BROWSER.Trim().ToLowerInvariant() } else { 'auto' }
  if ($browserPref -notin @('auto', 'edge', 'chrome', 'firefox')) {
    throw "[GeminiEnterpriseIDE] Invalid GEMINI_IDE_BROWSER '$browserPref'. Expected: auto, edge, chrome, or firefox."
  }

  $workspaceEnv = if (-not [string]::IsNullOrWhiteSpace($env:GEMINI_IDE_WORKSPACE)) { $env:GEMINI_IDE_WORKSPACE.Trim() } else { '' }
  $installServiceEnv = if (-not [string]::IsNullOrWhiteSpace($env:GEMINI_IDE_INSTALL_SERVICE)) { $env:GEMINI_IDE_INSTALL_SERVICE.Trim() } else { '' }

  $localAppData = $env:LOCALAPPDATA
  if ([string]::IsNullOrWhiteSpace($localAppData)) {
    $localAppData = Join-Path $env:USERPROFILE 'AppData\Local'
  }

  $installBaseDir = Join-Path $localAppData 'GeminiEnterpriseIDE'
  $binDir = Join-Path $installBaseDir 'bin'
  $geHubMjsPath = Join-Path $binDir 'ge-hub.mjs'
  $geHubCmdPath = Join-Path $binDir 'ge-hub.cmd'
  $chromiumExtTargetDir = Join-Path $installBaseDir 'browser-extension'
  $firefoxExtTargetDir = Join-Path $installBaseDir 'browser-extension-firefox'
  $taskName = 'GeminiEnterpriseIDE-Hub'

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

  function Find-NodeGe20 {
    $candidates = @()
    $cmd = Get-Command 'node.exe' -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source)) {
      $candidates += $cmd.Source
    }
    $candidates += @(
      'C:\Program Files\nodejs\node.exe',
      (Join-Path $localAppData 'Programs\nodejs\node.exe')
    )

    foreach ($candidate in $candidates) {
      if ([string]::IsNullOrWhiteSpace($candidate) -or -not (Test-Path -LiteralPath $candidate)) {
        continue
      }
      try {
        $verRaw = (& $candidate -v 2>$null)
        if ($verRaw -match '^v(\d+)\.') {
          $major = [int]$Matches[1]
          if ($major -ge 20) {
            return $candidate
          }
        }
      } catch {
        continue
      }
    }

    return $null
  }

  function Find-BrowserExe([string]$kind) {
    $map = @{
      edge = @(
        'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
        'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
        (Join-Path $localAppData 'Microsoft\Edge\Application\msedge.exe')
      )
      chrome = @(
        'C:\Program Files\Google\Chrome\Application\chrome.exe',
        'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
        (Join-Path $localAppData 'Google\Chrome\Application\chrome.exe')
      )
      firefox = @(
        'C:\Program Files\Mozilla Firefox\firefox.exe',
        'C:\Program Files (x86)\Mozilla Firefox\firefox.exe',
        (Join-Path $localAppData 'Mozilla Firefox\firefox.exe')
      )
    }

    if ($map.ContainsKey($kind)) {
      foreach ($candidate in $map[$kind]) {
        if (Test-Path -LiteralPath $candidate) {
          return $candidate
        }
      }
    }

    return $null
  }

  function Add-UserPathEntry([string]$dirPath) {
    $normalized = $dirPath.TrimEnd('\')
    $currentUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($null -eq $currentUserPath) {
      $currentUserPath = ''
    }
    $entries = @($currentUserPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $alreadyPresent = $false
    foreach ($entry in $entries) {
      if ($entry.Trim().TrimEnd('\') -ieq $normalized) {
        $alreadyPresent = $true
        break
      }
    }
    if (-not $alreadyPresent) {
      $newEntries = @($entries + $normalized)
      [Environment]::SetEnvironmentVariable('Path', ($newEntries -join ';'), 'User')
      Write-Host "[GeminiEnterpriseIDE] Added to User PATH: $normalized"
    }
    $procEntries = @($env:Path -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $inProc = $false
    foreach ($entry in $procEntries) {
      if ($entry.Trim().TrimEnd('\') -ieq $normalized) {
        $inProc = $true
        break
      }
    }
    if (-not $inProc) {
      $env:Path = "$normalized;$env:Path"
    }
  }

  function Remove-UserPathEntry([string]$dirPath) {
    $normalized = $dirPath.TrimEnd('\')
    $currentUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ([string]::IsNullOrWhiteSpace($currentUserPath)) {
      return
    }
    $entries = @($currentUserPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $filtered = @($entries | Where-Object { $_.Trim().TrimEnd('\') -ine $normalized })
    if ($filtered.Count -ne $entries.Count) {
      [Environment]::SetEnvironmentVariable('Path', ($filtered -join ';'), 'User')
      Write-Host "[GeminiEnterpriseIDE] Removed from User PATH: $normalized"
    }
  }

  function Register-HubScheduledTask([string]$nodeExe, [string]$hubScript) {
    $actionCmd = "`"$nodeExe`" `"$hubScript`" run"
    & schtasks.exe /Create /F /TN $taskName /SC ONLOGON /RL LIMITED /TR $actionCmd | Out-Null
    if ($LASTEXITCODE -eq 0) {
      Write-Host "[GeminiEnterpriseIDE] Registered Scheduled Task '$taskName' (runs at logon)."
    } else {
      Write-Warning "[GeminiEnterpriseIDE] Could not register Scheduled Task '$taskName' (exit $LASTEXITCODE). Start manually with 'ge-hub start'."
    }
  }

  if ($uninstall) {
    Write-Host '[GeminiEnterpriseIDE] Starting uninstall...'

    $nodeExe = Find-NodeGe20
    if (-not [string]::IsNullOrWhiteSpace($nodeExe) -and (Test-Path -LiteralPath $geHubMjsPath)) {
      try { & $nodeExe $geHubMjsPath uninstall-service 2>$null | Out-Null } catch {}
      try { & $nodeExe $geHubMjsPath stop 2>$null | Out-Null } catch {}
    }

    try {
      & schtasks.exe /Delete /TN $taskName /F 2>$null | Out-Null
      if ($LASTEXITCODE -eq 0) {
        Write-Host "[GeminiEnterpriseIDE] Removed Scheduled Task: $taskName"
      }
    } catch {}

    Remove-UserPathEntry $binDir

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
      $installBaseDir,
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
    Write-Host '  1) Open edge://extensions/ or chrome://extensions/ (and Firefox'
    Write-Host '     about:debugging if used) and remove "Supper Assistant GE".'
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

    $payloadRoot = $null
    $installerScript = $null
    $directInstaller = Join-Path $extractDir 'Install.ps1'
    if ((Test-Path -LiteralPath $directInstaller) -or (Test-Path -LiteralPath (Join-Path $extractDir 'browser-extension')) -or (Test-Path -LiteralPath (Join-Path $extractDir 'ge-hub.mjs'))) {
      $payloadRoot = $extractDir
      if (Test-Path -LiteralPath $directInstaller) {
        $installerScript = $directInstaller
      }
    } else {
      $childDirs = @(Get-ChildItem -LiteralPath $extractDir -Directory)
      foreach ($childDir in $childDirs) {
        $nestedInstaller = Join-Path $childDir.FullName 'Install.ps1'
        if ((Test-Path -LiteralPath $nestedInstaller) -or (Test-Path -LiteralPath (Join-Path $childDir.FullName 'browser-extension')) -or (Test-Path -LiteralPath (Join-Path $childDir.FullName 'ge-hub.mjs'))) {
          $payloadRoot = $childDir.FullName
          if (Test-Path -LiteralPath $nestedInstaller) {
            $installerScript = $nestedInstaller
          }
          break
        }
      }
    }

    if ([string]::IsNullOrWhiteSpace($payloadRoot)) {
      throw "[GeminiEnterpriseIDE] Extracted archive does not contain Install.ps1, browser-extension, or ge-hub.mjs under $extractDir."
    }

    if ($dryRun) {
      $located = if (-not [string]::IsNullOrWhiteSpace($installerScript)) { $installerScript } else { $payloadRoot }
      Write-Host "[GeminiEnterpriseIDE] Dry run installer located: $located"
      Write-Host 'DRY_RUN_VERIFIED'
      return
    }

    $codeCmd = Find-CodeCli
    $effectiveMode = $mode
    if ($mode -eq 'auto') {
      if (-not [string]::IsNullOrWhiteSpace($codeCmd)) {
        $effectiveMode = 'auto-vscode'
      } else {
        $effectiveMode = 'daemon'
        Write-Host '[GeminiEnterpriseIDE] VS Code CLI (code.cmd) not found -- switching automatically to standalone Daemon mode.'
      }
    }

    $shouldInstallService = if ($installServiceEnv -eq '1') {
      $true
    } elseif ($installServiceEnv -eq '0') {
      $false
    } else {
      $effectiveMode -in @('daemon', 'both')
    }

    New-Item -ItemType Directory -Path $installBaseDir -Force | Out-Null
    New-Item -ItemType Directory -Path $binDir -Force | Out-Null

    $geHubSrc = Join-Path $payloadRoot 'ge-hub.mjs'
    if (Test-Path -LiteralPath $geHubSrc) {
      Copy-Item -LiteralPath $geHubSrc -Destination $geHubMjsPath -Force
      $cmdContent = "@echo off`r`nnode `"%~dp0ge-hub.mjs`" %*`r`n"
      [System.IO.File]::WriteAllText($geHubCmdPath, $cmdContent, (New-Object System.Text.UTF8Encoding($false)))
      Add-UserPathEntry $binDir
      Write-Host "[GeminiEnterpriseIDE] Installed standalone CLI: $geHubCmdPath"
    }

    $chromiumExtSrc = Join-Path $payloadRoot 'browser-extension'
    if (Test-Path -LiteralPath (Join-Path $chromiumExtSrc 'manifest.json')) {
      if (Test-Path -LiteralPath $chromiumExtTargetDir) {
        Remove-Item -LiteralPath $chromiumExtTargetDir -Recurse -Force
      }
      Copy-Item -LiteralPath $chromiumExtSrc -Destination $chromiumExtTargetDir -Recurse -Force
      Write-Host "[GeminiEnterpriseIDE] Staged Chromium extension: $chromiumExtTargetDir"
    }

    $firefoxExtSrc = Join-Path $payloadRoot 'browser-extension-firefox'
    if (Test-Path -LiteralPath (Join-Path $firefoxExtSrc 'manifest.json')) {
      if (Test-Path -LiteralPath $firefoxExtTargetDir) {
        Remove-Item -LiteralPath $firefoxExtTargetDir -Recurse -Force
      }
      Copy-Item -LiteralPath $firefoxExtSrc -Destination $firefoxExtTargetDir -Recurse -Force
      Write-Host "[GeminiEnterpriseIDE] Staged Firefox MV3 extension: $firefoxExtTargetDir"
    }

    $stagedXpiPath = $null
    $xpiFiles = @(Get-ChildItem -LiteralPath $payloadRoot -Filter 'SupperAssistantGE-firefox-*.xpi' -File -ErrorAction SilentlyContinue)
    foreach ($xpiFile in $xpiFiles) {
      $xpiDest = Join-Path $installBaseDir $xpiFile.Name
      Copy-Item -LiteralPath $xpiFile.FullName -Destination $xpiDest -Force
      $stagedXpiPath = $xpiDest
      Write-Host "[GeminiEnterpriseIDE] Staged Firefox XPI: $xpiDest"
    }

    $vsixInstalled = $false
    if ($effectiveMode -in @('auto-vscode', 'vscode', 'both')) {
      $vsixCandidates = @(
        Get-ChildItem -LiteralPath $payloadRoot -Filter 'gemini-enterprise-ide-*.vsix' -File -ErrorAction SilentlyContinue |
          Sort-Object -Property @{ Expression = { $_.LastWriteTimeUtc }; Descending = $true }, @{ Expression = { $_.Name }; Descending = $true }
      )
      if ([string]::IsNullOrWhiteSpace($codeCmd)) {
        if ($effectiveMode -eq 'vscode') {
          throw '[GeminiEnterpriseIDE] Visual Studio Code CLI (code.cmd) was not found. Install VS Code or set GEMINI_IDE_MODE=daemon.'
        }
        Write-Warning '[GeminiEnterpriseIDE] VS Code CLI not found; skipping VSIX install.'
      } elseif ($vsixCandidates.Count -gt 0) {
        $legacyExt = Join-Path $env:USERPROFILE '.vscode\extensions\local.vscode-mcp-bridge-0.1.0'
        if (Test-Path -LiteralPath $legacyExt) {
          Remove-Item -LiteralPath $legacyExt -Recurse -Force
        }
        $vsixFile = $vsixCandidates[0]
        Write-Host "[GeminiEnterpriseIDE] Installing VS Code extension: $($vsixFile.Name)..."
        & $codeCmd --install-extension $vsixFile.FullName --force
        if ($LASTEXITCODE -ne 0) {
          throw "[GeminiEnterpriseIDE] Failed to install VSIX via '$codeCmd' (exit code $LASTEXITCODE)."
        }
        $vsixInstalled = $true
      }
    }

    $nodeExe = Find-NodeGe20
    if (-not [string]::IsNullOrWhiteSpace($nodeExe) -and (Test-Path -LiteralPath $geHubMjsPath)) {
      if (-not [string]::IsNullOrWhiteSpace($workspaceEnv)) {
        $wsList = @($workspaceEnv -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        foreach ($wsRaw in $wsList) {
          $wsPath = $wsRaw.Trim()
          if (Test-Path -LiteralPath $wsPath) {
            $wsPath = (Resolve-Path -LiteralPath $wsPath).Path
          }
          Write-Host "[GeminiEnterpriseIDE] Registering workspace: $wsPath"
          & $nodeExe $geHubMjsPath workspace add $wsPath
        }
      }

      if ($shouldInstallService) {
        $serviceInstalled = $false
        try {
          & $nodeExe $geHubMjsPath install-service 2>$null | Out-Null
          if ($LASTEXITCODE -eq 0) {
            $serviceInstalled = $true
            Write-Host "[GeminiEnterpriseIDE] Registered background service via ge-hub install-service."
          }
        } catch {}
        if (-not $serviceInstalled) {
          Register-HubScheduledTask $nodeExe $geHubMjsPath
        }
      }

      if ($effectiveMode -in @('daemon', 'both')) {
        try {
          & $nodeExe $geHubMjsPath start | Out-Null
        } catch {
          Write-Warning '[GeminiEnterpriseIDE] Could not auto-start ge-hub daemon; run "ge-hub start" manually.'
        }
      }
    } elseif ($effectiveMode -in @('daemon', 'both')) {
      Write-Warning '[GeminiEnterpriseIDE] Node.js >= 20 is required for standalone ge-hub daemon. Install via: winget install OpenJS.NodeJS.LTS'
    }

    if (-not $noOpenBrowser) {
      $openBrowserKind = $browserPref
      if ($openBrowserKind -eq 'auto') {
        if ($null -ne (Find-BrowserExe 'edge')) {
          $openBrowserKind = 'edge'
        } elseif ($null -ne (Find-BrowserExe 'chrome')) {
          $openBrowserKind = 'chrome'
        } elseif ($null -ne (Find-BrowserExe 'firefox')) {
          $openBrowserKind = 'firefox'
        }
      }

      if ($openBrowserKind -eq 'firefox') {
        $ffExe = Find-BrowserExe 'firefox'
        if (-not [string]::IsNullOrWhiteSpace($ffExe)) {
          Write-Host '[GeminiEnterpriseIDE] Opening Firefox Debugging (about:debugging#/runtime/this-firefox)...'
          Start-Process -FilePath $ffExe -ArgumentList @('about:debugging#/runtime/this-firefox') | Out-Null
        }
        if (Test-Path -LiteralPath $firefoxExtTargetDir) {
          Start-Process -FilePath 'explorer.exe' -ArgumentList @("`"$firefoxExtTargetDir`"") | Out-Null
        }
      } elseif ($openBrowserKind -eq 'chrome') {
        $chromeExe = Find-BrowserExe 'chrome'
        if (-not [string]::IsNullOrWhiteSpace($chromeExe)) {
          Write-Host '[GeminiEnterpriseIDE] Opening Google Chrome Extensions (chrome://extensions/)...'
          Start-Process -FilePath $chromeExe -ArgumentList @('chrome://extensions/') | Out-Null
        }
        if (Test-Path -LiteralPath $chromiumExtTargetDir) {
          Start-Process -FilePath 'explorer.exe' -ArgumentList @("`"$chromiumExtTargetDir`"") | Out-Null
        }
      } else {
        $edgeExe = Find-BrowserExe 'edge'
        if (-not [string]::IsNullOrWhiteSpace($edgeExe)) {
          Write-Host '[GeminiEnterpriseIDE] Opening Microsoft Edge Extensions (edge://extensions/)...'
          Start-Process -FilePath $edgeExe -ArgumentList @('edge://extensions/') | Out-Null
        }
        if (Test-Path -LiteralPath $chromiumExtTargetDir) {
          Start-Process -FilePath 'explorer.exe' -ArgumentList @("`"$chromiumExtTargetDir`"") | Out-Null
        }
      }
    }

    Write-Host ''
    Write-Host '===================================================================='
    Write-Host "  Gemini Enterprise IDE - Installed! (mode: $effectiveMode)"
    Write-Host '===================================================================='
    Write-Host '  [Edge / Chrome / Brave / Arc]'
    Write-Host '    1) Open edge://extensions/ or chrome://extensions/'
    Write-Host '    2) Enable "Developer mode" -> Click "Load unpacked"'
    Write-Host "    3) Select: $chromiumExtTargetDir"
    if (Test-Path -LiteralPath $firefoxExtTargetDir) {
      Write-Host '  [Firefox MV3]'
      Write-Host '    1) Open about:debugging#/runtime/this-firefox'
      Write-Host "    2) Click 'Load Temporary Add-on' -> $firefoxExtTargetDir\manifest.json"
      if (-not [string]::IsNullOrWhiteSpace($stagedXpiPath)) {
        Write-Host "    (Or install XPI in Firefox Developer Edition: $stagedXpiPath)"
      }
    }
    if ($vsixInstalled) {
      Write-Host '  [VS Code]'
      Write-Host '    Reload VS Code (Ctrl+Shift+P -> Developer: Reload Window)'
      Write-Host '    and click "Gemini Chat" on the bottom status bar!'
    }
    Write-Host '  [Standalone Daemon / Any IDE]'
    Write-Host '    ge-hub workspace add C:\path\to\repo'
    Write-Host '    ge-hub start | ge-hub status | ge-hub open-chat | ge-hub doctor'
    Write-Host '===================================================================='
  } finally {
    if (Test-Path -LiteralPath $tmp) {
      Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}
