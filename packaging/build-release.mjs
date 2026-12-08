#!/usr/bin/env node
/**
 * Cross-platform release packager for Gemini Enterprise IDE.
 * Pure Node.js >=20 (zero external npm dependencies). Works on Windows, macOS, and Linux.
 *
 * Usage:
 *   node packaging/build-release.mjs [--version <X.Y.Z>] [--repo-root <dir>] [--skip-firefox]
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_FILE);

const REQUIRED_PACKAGING_FILES = [
  'Install.bat',
  'Install.ps1',
  'HUONG_DAN_CAI_NHANH.md',
];

function fail(message) {
  console.error(`[build-release] ${message}`);
  process.exit(1);
}

function printUsage() {
  console.log([
    'Usage: node packaging/build-release.mjs [options]',
    '',
    'Options:',
    '  --version <X.Y.Z>   Release version (auto-detected from package.json if omitted)',
    '  --repo-root <dir>   Repository root directory (defaults to parent of packaging/)',
    '  --skip-firefox      Skip Firefox MV3 staging and .xpi generation',
    '  -h, --help          Show this help message',
  ].join('\n'));
}

function parseArgs(argv) {
  const opts = {
    version: '',
    repoRoot: '',
    skipFirefox: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--skip-firefox') {
      opts.skipFirefox = true;
      continue;
    }
    if (arg === '--version') {
      if (i + 1 >= argv.length) fail('Missing value for --version.');
      opts.version = argv[++i];
      continue;
    }
    if (arg.startsWith('--version=')) {
      opts.version = arg.slice('--version='.length);
      continue;
    }
    if (arg === '--repo-root') {
      if (i + 1 >= argv.length) fail('Missing value for --repo-root.');
      opts.repoRoot = argv[++i];
      continue;
    }
    if (arg.startsWith('--repo-root=')) {
      opts.repoRoot = arg.slice('--repo-root='.length);
      continue;
    }
    fail(`Unknown argument: ${arg}`);
  }

  return opts;
}

function existsFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function existsDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function detectVersion(repoRoot, explicitVersion) {
  let version = (explicitVersion || '').trim();
  if (!version) {
    const pkgCandidates = [
      path.join(repoRoot, 'vscode-extension', 'package.json'),
      path.join(repoRoot, 'vscode-mcp-bridge', 'extension', 'package.json'),
    ];
    for (const pkgPath of pkgCandidates) {
      if (!existsFile(pkgPath)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
          version = parsed.version.trim();
          break;
        }
      } catch (err) {
        fail(`Failed to parse ${pkgPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  version = version.replace(/^[vV]+/, '').trim();
  if (!version) {
    fail('Could not determine version. Pass --version <X.Y.Z> or ensure package.json contains a version.');
  }
  if (/[/\\]|\.\./.test(version)) {
    fail(`Invalid version string: "${version}"`);
  }
  return version;
}

function findFirstDirWithManifest(candidates) {
  for (const dir of candidates) {
    if (existsDir(dir) && existsFile(path.join(dir, 'manifest.json'))) {
      return dir;
    }
  }
  return null;
}

function findFirstExistingFile(candidates) {
  for (const filePath of candidates) {
    if (existsFile(filePath)) return filePath;
  }
  return null;
}

function countFilesRecursive(dirPath) {
  let count = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      count += countFilesRecursive(full);
    } else if (entry.isFile()) {
      count++;
    }
  }
  return count;
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toUpperCase();
}

function formatBytes(bytes) {
  const mb = bytes / (1024 * 1024);
  return `${bytes.toLocaleString('en-US')} bytes (${mb.toFixed(2)} MB)`;
}

function runChecked(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
  if (result.error) {
    return { ok: false, error: result.error, status: -1, stdout: result.stdout || '', stderr: result.stderr || '' };
  }
  return {
    ok: result.status === 0,
    error: null,
    status: result.status ?? -1,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

function createZipFromDirectory(sourceDir, destZip, rootPrefix = '') {
  const absSrc = path.resolve(sourceDir);
  const absDest = path.resolve(destZip);
  if (existsFile(absDest)) {
    fs.unlinkSync(absDest);
  }

  if (process.platform === 'win32') {
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.IO.Compression',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      '$src = [System.IO.Path]::GetFullPath($env:GE_ZIP_SRC)',
      '$dest = [System.IO.Path]::GetFullPath($env:GE_ZIP_DEST)',
      '$prefix = $env:GE_ZIP_PREFIX',
      'if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Force }',
      '$files = @(Get-ChildItem -LiteralPath $src -Recurse -File -Force | Sort-Object FullName)',
      'if ($files.Count -eq 0) { throw "No files found under $src" }',
      "$basePrefix = $src.TrimEnd('\\', '/') + [System.IO.Path]::DirectorySeparatorChar",
      '$zip = [System.IO.Compression.ZipFile]::Open($dest, [System.IO.Compression.ZipArchiveMode]::Create)',
      'try {',
      '  foreach ($f in $files) {',
      "    $rel = $f.FullName.Substring($basePrefix.Length).Replace('\\', '/')",
      '    $entryName = if ([string]::IsNullOrEmpty($prefix)) { $rel } else { "$prefix/$rel" }',
      '    [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(',
      '      $zip, $f.FullName, $entryName, [System.IO.Compression.CompressionLevel]::Optimal',
      '    )',
      '  }',
      '} finally {',
      '  $zip.Dispose()',
      '}',
    ].join('\n');

    const res = runChecked('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      env: {
        ...process.env,
        GE_ZIP_SRC: absSrc,
        GE_ZIP_DEST: absDest,
        GE_ZIP_PREFIX: rootPrefix,
      },
    });
    if (!res.ok) {
      fail(`Failed to build ZIP ${absDest} via System.IO.Compression.ZipFile: ${(res.stderr || res.stdout || res.error?.message || '').trim()}`);
    }
    return;
  }

  // POSIX (macOS / Linux): prefer `zip`, fall back to `python3` zipfile (both emit '/' separators).
  let zipRes;
  if (rootPrefix && path.basename(absSrc) === rootPrefix) {
    zipRes = runChecked('zip', ['-r', '-q', absDest, rootPrefix], { cwd: path.dirname(absSrc) });
  } else if (!rootPrefix) {
    const entries = fs.readdirSync(absSrc).sort();
    if (entries.length === 0) fail(`No files found under ${absSrc}`);
    zipRes = runChecked('zip', ['-r', '-q', absDest, ...entries], { cwd: absSrc });
  } else {
    zipRes = { ok: false, error: { code: 'SKIP' }, status: -1, stdout: '', stderr: '' };
  }

  if (zipRes.ok) return;

  if (zipRes.error && zipRes.error.code !== 'ENOENT' && zipRes.error.code !== 'SKIP') {
    fail(`Failed to run zip for ${absDest}: ${zipRes.error.message}`);
  }

  const pyScript = [
    'import os, sys, zipfile',
    'src = os.path.abspath(os.environ["GE_ZIP_SRC"])',
    'dest = os.path.abspath(os.environ["GE_ZIP_DEST"])',
    'prefix = os.environ.get("GE_ZIP_PREFIX", "")',
    'if os.path.exists(dest): os.remove(dest)',
    'count = 0',
    'with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:',
    '    for root, dirs, files in os.walk(src):',
    '        dirs.sort()',
    '        for name in sorted(files):',
    '            full = os.path.join(root, name)',
    '            rel = os.path.relpath(full, src).replace(os.sep, "/")',
    '            arc = f"{prefix}/{rel}" if prefix else rel',
    '            zf.write(full, arc)',
    '            count += 1',
    'if count == 0: sys.exit("No files found under " + src)',
  ].join('\n');

  const pyRes = runChecked('python3', ['-c', pyScript], {
    env: {
      ...process.env,
      GE_ZIP_SRC: absSrc,
      GE_ZIP_DEST: absDest,
      GE_ZIP_PREFIX: rootPrefix,
    },
  });
  if (!pyRes.ok) {
    fail(
      `Failed to build ZIP ${absDest}. ` +
      `zip stderr: ${(zipRes.stderr || '').trim()}; ` +
      `python3 stderr: ${(pyRes.stderr || pyRes.error?.message || '').trim()}`
    );
  }
}

function createTarGz(releaseDir, bundleName, tarGzFileName) {
  const tarGzPath = path.join(releaseDir, tarGzFileName);
  if (existsFile(tarGzPath)) {
    fs.unlinkSync(tarGzPath);
  }

  // Run with cwd=releaseDir and relative archive filename to avoid Windows C:\ remote-host parsing in tar.
  const res = runChecked('tar', ['-czf', tarGzFileName, bundleName], {
    cwd: releaseDir,
    env: {
      ...process.env,
      COPYFILE_DISABLE: '1',
    },
  });

  if (!res.ok || !existsFile(tarGzPath)) {
    fail(`Failed to build tar.gz ${tarGzPath} via tar -czf: ${(res.stderr || res.stdout || res.error?.message || '').trim()}`);
  }
}

function safeChmodExecutable(filePath) {
  try {
    fs.chmodSync(filePath, 0o755);
  } catch {
    // Non-POSIX filesystems ignore chmod bits.
  }
}

function main() {
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (Number.isFinite(nodeMajor) && nodeMajor < 20) {
    fail(`Node.js >= 20 is required (current: ${process.versions.node}).`);
  }

  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  const repoRoot = path.resolve(opts.repoRoot || path.resolve(SCRIPT_DIR, '..'));
  const version = detectVersion(repoRoot, opts.version);

  const bundleName = `GeminiEnterpriseIDE-v${version}`;
  const zipFileName = `${bundleName}.zip`;
  const latestZipFileName = 'GeminiEnterpriseIDE-latest.zip';
  const tarGzFileName = `${bundleName}.tar.gz`;
  const latestTarGzFileName = 'GeminiEnterpriseIDE-latest.tar.gz';
  const vsixFileName = `gemini-enterprise-ide-${version}.vsix`;
  const daemonReleaseFileName = `ge-hub-v${version}.mjs`;
  const xpiFileName = `SupperAssistantGE-firefox-v${version}.xpi`;
  const checksumsFileName = 'checksums.sha256';

  const releaseDir = path.join(repoRoot, 'release');
  const vsixSource = path.join(releaseDir, vsixFileName);

  const chromeDistDir = findFirstDirWithManifest([
    path.join(repoRoot, 'browser-extension-src', 'dist'),
    path.join(repoRoot, 'MCP-SuperAssistant-G', 'dist'),
  ]);

  const firefoxDistDir = opts.skipFirefox
    ? null
    : findFirstDirWithManifest([
        path.join(repoRoot, 'browser-extension-src', 'dist-firefox'),
        path.join(repoRoot, 'MCP-SuperAssistant-G', 'dist-firefox'),
      ]);

  const daemonSource = findFirstExistingFile([
    path.join(repoRoot, 'vscode-extension', 'out', 'ge-hub.mjs'),
    path.join(repoRoot, 'vscode-mcp-bridge', 'extension', 'out', 'ge-hub.mjs'),
  ]);

  const installShSource = findFirstExistingFile([
    path.join(repoRoot, 'install.sh'),
    path.join(repoRoot, 'gemini-enterprise-ide-repo', 'install.sh'),
    path.join(repoRoot, 'packaging', 'install.sh'),
  ]);

  // Resolve required packaging files from <repoRoot>/packaging first, then scriptDir.
  const resolvedPackagingFiles = new Map();
  for (const fileName of REQUIRED_PACKAGING_FILES) {
    const found = findFirstExistingFile([
      path.join(repoRoot, 'packaging', fileName),
      path.join(SCRIPT_DIR, fileName),
    ]);
    if (!found) {
      fail(`Missing packaging file: ${path.join(repoRoot, 'packaging', fileName)}`);
    }
    resolvedPackagingFiles.set(fileName, found);
  }

  if (!existsFile(vsixSource)) {
    fail(`Missing VSIX input: ${vsixSource}. Run 'npm run package:vsix' first.`);
  }
  if (!chromeDistDir) {
    fail('Missing Chrome/Edge MV3 build (manifest.json) under browser-extension-src/dist or MCP-SuperAssistant-G/dist.');
  }
  if (!opts.skipFirefox && !firefoxDistDir) {
    fail(
      'Missing Firefox MV3 build (manifest.json) under browser-extension-src/dist-firefox or MCP-SuperAssistant-G/dist-firefox. ' +
      'Build Firefox first or pass --skip-firefox.'
    );
  }
  if (!daemonSource) {
    fail("Missing standalone daemon bundle (out/ge-hub.mjs) under vscode-extension/out or vscode-mcp-bridge/extension/out. Run 'npm run build:daemon' first.");
  }

  fs.mkdirSync(releaseDir, { recursive: true });

  const stagingDir = path.join(releaseDir, bundleName);
  const stagingChromeDir = path.join(stagingDir, 'browser-extension');
  const stagingFirefoxDir = path.join(stagingDir, 'browser-extension-firefox');
  const stagingXpiPath = path.join(stagingDir, xpiFileName);

  if (existsDir(stagingDir)) {
    console.log(`[build-release] Cleaning existing staging directory: ${stagingDir}`);
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  fs.mkdirSync(stagingChromeDir, { recursive: true });

  console.log(`[build-release] Staging ${vsixFileName} (v${version})...`);
  fs.copyFileSync(vsixSource, path.join(stagingDir, vsixFileName));

  console.log(`[build-release] Staging standalone daemon ge-hub.mjs from ${daemonSource}...`);
  const stagedDaemonPath = path.join(stagingDir, 'ge-hub.mjs');
  fs.copyFileSync(daemonSource, stagedDaemonPath);
  safeChmodExecutable(stagedDaemonPath);

  console.log(`[build-release] Staging Chrome/Edge browser-extension from ${chromeDistDir}...`);
  fs.cpSync(chromeDistDir, stagingChromeDir, { recursive: true, force: true });

  let firefoxFileCount = 0;
  if (firefoxDistDir) {
    console.log(`[build-release] Staging Firefox browser-extension-firefox from ${firefoxDistDir}...`);
    fs.mkdirSync(stagingFirefoxDir, { recursive: true });
    fs.cpSync(firefoxDistDir, stagingFirefoxDir, { recursive: true, force: true });
    firefoxFileCount = countFilesRecursive(stagingFirefoxDir);

    console.log(`[build-release] Building Firefox XPI archive: ${stagingXpiPath}`);
    createZipFromDirectory(stagingFirefoxDir, stagingXpiPath, '');
  }

  console.log('[build-release] Staging installer scripts and quick-start guide...');
  for (const [fileName, srcPath] of resolvedPackagingFiles.entries()) {
    fs.copyFileSync(srcPath, path.join(stagingDir, fileName));
  }
  if (installShSource) {
    console.log(`[build-release] Staging POSIX installer install.sh from ${installShSource}...`);
    const stagedInstallSh = path.join(stagingDir, 'install.sh');
    fs.copyFileSync(installShSource, stagedInstallSh);
    safeChmodExecutable(stagedInstallSh);
  }

  // Verify required staged entries.
  const requiredStaged = [
    path.join(stagingDir, vsixFileName),
    stagedDaemonPath,
    path.join(stagingChromeDir, 'manifest.json'),
    ...REQUIRED_PACKAGING_FILES.map((name) => path.join(stagingDir, name)),
  ];
  if (firefoxDistDir) {
    requiredStaged.push(path.join(stagingFirefoxDir, 'manifest.json'), stagingXpiPath);
  }
  for (const reqPath of requiredStaged) {
    if (!existsFile(reqPath)) {
      fail(`Staging verification failed; missing: ${reqPath}`);
    }
  }

  const zipPath = path.join(releaseDir, zipFileName);
  const latestZipPath = path.join(releaseDir, latestZipFileName);
  const tarGzPath = path.join(releaseDir, tarGzFileName);
  const latestTarGzPath = path.join(releaseDir, latestTarGzFileName);
  const releaseDaemonPath = path.join(releaseDir, daemonReleaseFileName);
  const releaseXpiPath = path.join(releaseDir, xpiFileName);
  const checksumsPath = path.join(releaseDir, checksumsFileName);

  console.log(`[build-release] Compressing ZIP archive (forward slashes): ${zipPath}`);
  createZipFromDirectory(stagingDir, zipPath, bundleName);
  if (!existsFile(zipPath)) fail(`Failed to create ZIP archive: ${zipPath}`);
  fs.copyFileSync(zipPath, latestZipPath);

  console.log(`[build-release] Compressing tar.gz archive: ${tarGzPath}`);
  createTarGz(releaseDir, bundleName, tarGzFileName);
  fs.copyFileSync(tarGzPath, latestTarGzPath);

  console.log(`[build-release] Writing standalone daemon copy: ${releaseDaemonPath}`);
  fs.copyFileSync(daemonSource, releaseDaemonPath);
  safeChmodExecutable(releaseDaemonPath);

  if (firefoxDistDir) {
    console.log(`[build-release] Writing standalone Firefox XPI: ${releaseXpiPath}`);
    fs.copyFileSync(stagingXpiPath, releaseXpiPath);
  }

  // Collect all release artifacts and write sorted LF-only UTF-8 (no BOM) checksums.sha256.
  const artifactNames = [
    latestZipFileName,
    zipFileName,
    latestTarGzFileName,
    tarGzFileName,
    vsixFileName,
    daemonReleaseFileName,
  ];
  if (firefoxDistDir) {
    artifactNames.push(xpiFileName);
  }
  artifactNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const checksumMap = new Map();
  const checksumLines = [];
  for (const name of artifactNames) {
    const filePath = path.join(releaseDir, name);
    if (!existsFile(filePath)) {
      fail(`Missing release artifact for checksum generation: ${filePath}`);
    }
    const digest = sha256File(filePath);
    checksumMap.set(name, digest);
    checksumLines.push(`${digest}  ${name}`);
  }

  const checksumContent = `${checksumLines.join('\n')}\n`;
  fs.writeFileSync(checksumsPath, checksumContent, { encoding: 'utf8' });

  const chromeFileCount = countFilesRecursive(stagingChromeDir);

  console.log('');
  console.log('====================================================================');
  console.log(`  Cross-Platform Release Bundle Built: ${bundleName}`);
  console.log('====================================================================');
  console.log(`  Staging dir : ${stagingDir}`);
  console.log(`  Extensions  : Chrome=${chromeFileCount} files${firefoxDistDir ? `, Firefox=${firefoxFileCount} files + XPI` : ' (Firefox skipped)'}`);
  console.log(`  install.sh  : ${installShSource ? 'staged' : 'not present (optional)'}`);
  for (const name of artifactNames) {
    const fullPath = path.join(releaseDir, name);
    const size = fs.statSync(fullPath).size;
    console.log(`  Artifact    : ${name} (${formatBytes(size)})`);
    console.log(`    SHA256    : ${checksumMap.get(name)}`);
  }
  console.log(`  Checksums   : ${checksumsPath} (${artifactNames.length} entries, LF-only, no BOM)`);
  console.log('====================================================================');
}

main();
