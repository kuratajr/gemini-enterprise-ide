import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HubFastCache,
  clearRgBinaryCache,
  listWorkspaceFilesFast,
  readWorkspaceFilesBatch,
  resolveRgBinary,
} from './hubFastEngine.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function findRealRgBinary(): string | null {
  const pathVal = Object.entries(process.env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '';
  const nativeName = process.platform === 'win32' ? 'rg.exe' : 'rg';
  for (const rawDir of pathVal.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, nativeName);
    try {
      if (fs.statSync(candidate).isFile()) {
        if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // ignore
    }
  }

  if (process.platform === 'win32') {
    const bases = [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code') : '',
      'C:\\Program Files\\Microsoft VS Code',
      'C:\\Program Files (x86)\\Microsoft VS Code',
    ].filter(Boolean);
    const archFolder = process.arch === 'arm64' ? 'win32-arm64' : 'win32-x64';
    const rels = [
      path.join('resources', 'app', 'node_modules.asar.unpacked', '@vscode', 'ripgrep-universal', 'bin', archFolder, 'rg.exe'),
      path.join('resources', 'app', 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', 'rg.exe'),
      path.join('resources', 'app', 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg.exe'),
    ];
    for (const base of bases) {
      if (!fs.existsSync(base)) continue;
      for (const rel of rels) {
        const direct = path.join(base, rel);
        if (fs.existsSync(direct)) return direct;
      }
      try {
        for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          for (const rel of rels) {
            const nested = path.join(base, entry.name, rel);
            if (fs.existsSync(nested)) return nested;
          }
        }
      } catch {
        // ignore
      }
    }
  } else if (process.platform === 'darwin') {
    for (const p of [
      '/Applications/Visual Studio Code.app/Contents/Resources/app/node_modules.asar.unpacked/@vscode/ripgrep/bin/rg',
      '/Applications/Visual Studio Code.app/Contents/Resources/app/node_modules/@vscode/ripgrep/bin/rg',
    ]) {
      try {
        if (fs.statSync(p).isFile()) {
          fs.accessSync(p, fs.constants.X_OK);
          return p;
        }
      } catch {
        // ignore
      }
    }
  } else {
    for (const p of [
      '/usr/share/code/resources/app/node_modules.asar.unpacked/@vscode/ripgrep/bin/rg',
      '/usr/share/code/resources/app/node_modules/@vscode/ripgrep/bin/rg',
    ]) {
      try {
        if (fs.statSync(p).isFile()) {
          fs.accessSync(p, fs.constants.X_OK);
          return p;
        }
      } catch {
        // ignore
      }
    }
  }

  return null;
}

function createCrossOsFakeRgBinary(binDir: string): string | null {
  const fakeRgJs = path.join(binDir, 'fake-rg-files.mjs');
  fs.writeFileSync(
    fakeRgJs,
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const root = process.cwd();',
      'const found = [];',
      'function walk(dir) {',
      '  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {',
      '    if (d.isSymbolicLink()) continue;',
      '    const full = path.join(dir, d.name);',
      '    if (d.isDirectory()) walk(full);',
      '    else if (d.isFile()) found.push(path.relative(root, full));',
      '  }',
      '}',
      'walk(root);',
      'if (found.length === 0) process.exit(1);',
      'for (const rel of found) process.stdout.write(rel + "\\n");',
    ].join('\n'),
    'utf8',
  );

  if (process.platform !== 'win32') {
    const binPath = path.join(binDir, 'rg');
    fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeRgJs}" "$@"\n`, { mode: 0o755 });
    return binPath;
  }

  const cscCandidates = [
    path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const cscBin = cscCandidates.find(p => fs.existsSync(p));
  if (!cscBin) return null;

  const shimCs = path.join(binDir, 'rg-shim.cs');
  const shimExe = path.join(binDir, 'rg.exe');
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  fs.writeFileSync(
    shimCs,
    [
      'using System; using System.Diagnostics;',
      'class Program {',
      '  static int Main(string[] args) {',
      `    var psi = new ProcessStartInfo("${esc(process.execPath)}", "\\"${esc(fakeRgJs)}\\"");`,
      '    psi.UseShellExecute = false;',
      '    var p = Process.Start(psi); p.WaitForExit(); return p.ExitCode;',
      '  }',
      '}',
    ].join('\n'),
    'utf8',
  );
  const res = childProcess.spawnSync(cscBin, ['/nologo', '/optimize+', `/out:${shimExe}`, shimCs], {
    windowsHide: true,
    timeout: 15_000,
  });
  return !res.error && res.status === 0 && fs.existsSync(shimExe) ? shimExe : null;
}

// ---------------------------------------------------------------------------
// 1. HubFastCache tests
// ---------------------------------------------------------------------------

test('HubFastCache hits, refreshes LRU order, and evicts oldest on maxEntries', () => {
  const cache = new HubFastCache({ maxEntries: 2, maxTotalBytes: 1024, ttlMs: 5000 });
  const pA = path.resolve('/virtual/a.ts');
  const pB = path.resolve('/virtual/b.ts');
  const pC = path.resolve('/virtual/c.ts');

  assert.equal(cache.getFile(pA, 100, 5), null);
  assert.deepEqual(cache.getStats(), { entries: 0, hits: 0, misses: 1, totalBytes: 0 });

  cache.setFile(pA, 100, 5, 'alpha');
  cache.setFile(pB, 200, 4, 'beta');
  assert.deepEqual(cache.getStats(), { entries: 2, hits: 0, misses: 1, totalBytes: 9 });

  // Access pA so pB becomes least-recently-used
  assert.equal(cache.getFile(pA, 100, 5), 'alpha');
  assert.equal(cache.getStats().hits, 1);

  // Inserting pC must evict pB, keeping pA and pC
  cache.setFile(pC, 300, 5, 'gamma');
  assert.equal(cache.getStats().entries, 2);
  assert.equal(cache.getStats().totalBytes, 10);
  assert.equal(cache.getFile(pB, 200, 4), null);
  assert.equal(cache.getFile(pA, 100, 5), 'alpha');
  assert.equal(cache.getFile(pC, 300, 5), 'gamma');
});

test('HubFastCache evicts LRU on maxTotalBytes and ignores oversized single entries', () => {
  const cache = new HubFastCache({ maxEntries: 10, maxTotalBytes: 10, ttlMs: 5000 });
  const p1 = path.resolve('/virtual/one.txt');
  const p2 = path.resolve('/virtual/two.txt');
  const p3 = path.resolve('/virtual/three.txt');

  cache.setFile(p1, 1, 6, '123456'); // 6 bytes
  cache.setFile(p2, 2, 4, 'abcd');   // 4 bytes -> total 10 bytes
  assert.deepEqual(cache.getStats(), { entries: 2, hits: 0, misses: 0, totalBytes: 10 });

  // Adding 5 bytes evicts p1 (6 bytes), leaving p2 (4) + p3 (5) = 9 bytes
  cache.setFile(p3, 3, 5, 'hello');
  assert.equal(cache.getFile(p1, 1, 6), null);
  assert.equal(cache.getFile(p2, 2, 4), 'abcd');
  assert.equal(cache.getFile(p3, 3, 5), 'hello');
  assert.equal(cache.getStats().totalBytes, 9);

  // Oversized entry (> maxTotalBytes) should evict stale value for same path if any, without caching itself
  cache.setFile(p2, 99, 20, '01234567890123456789');
  assert.equal(cache.getFile(p2, 2, 4), null);
  assert.equal(cache.getFile(p2, 99, 20), null);
  assert.equal(cache.getStats().entries, 1);
  assert.equal(cache.getStats().totalBytes, 5);
});

test('HubFastCache enforces TTL expiration, exact mtime/size validation, invalidatePath, and clear', async () => {
  const cache = new HubFastCache({ maxEntries: 8, maxTotalBytes: 4096, ttlMs: 40 });
  const pFile = path.resolve('/virtual/MixedCase/File.ts');

  cache.setFile(pFile, 1000, 12, 'hello world!');
  assert.equal(cache.getFile(pFile, 1000, 12), 'hello world!');

  // Mismatched mtimeMs invalidates & misses
  assert.equal(cache.getFile(pFile, 1001, 12), null);
  assert.equal(cache.getStats().entries, 0);
  assert.equal(cache.getStats().totalBytes, 0);

  // Mismatched size invalidates & misses
  cache.setFile(pFile, 1000, 12, 'hello world!');
  assert.equal(cache.getFile(pFile, 1000, 13), null);
  assert.equal(cache.getStats().entries, 0);

  // TTL expiration
  cache.setFile(pFile, 1000, 12, 'hello world!');
  await sleep(65);
  assert.equal(cache.getFile(pFile, 1000, 12), null);
  assert.equal(cache.getStats().entries, 0);
  assert.equal(cache.getStats().totalBytes, 0);

  // invalidatePath (including case-insensitive normalization on win32)
  const longCache = new HubFastCache({ ttlMs: 5000 });
  longCache.setFile(pFile, 500, 3, 'abc');
  const altPath = process.platform === 'win32' ? pFile.toLowerCase() : pFile;
  longCache.invalidatePath(altPath);
  assert.equal(longCache.getStats().entries, 0);
  assert.equal(longCache.getStats().totalBytes, 0);
  assert.equal(longCache.getFile(pFile, 500, 3), null);

  // clear()
  longCache.setFile(path.resolve('/virtual/x.ts'), 1, 2, 'xx');
  longCache.setFile(path.resolve('/virtual/y.ts'), 2, 2, 'yy');
  assert.equal(longCache.getStats().entries, 2);
  longCache.clear();
  assert.equal(longCache.getStats().entries, 0);
  assert.equal(longCache.getStats().totalBytes, 0);
});

test('HubFastCache directory listing cache supports hit, mtime check, LRU cap, TTL expiration, and invalidateAllDirs', async () => {
  const cache = new HubFastCache({ dirListMaxEntries: 2, dirListTtlMs: 45 });
  const keyA = 'ws-a|depth=2';
  const keyB = 'ws-b|depth=2';
  const keyC = 'ws-c|depth=2';

  // Cold miss -> set -> hit
  assert.equal(cache.getDirList(keyA), null);
  cache.setDirList(keyA, { files: ['a.ts'], engine: 'rg' }, 1000);
  assert.deepEqual(cache.getDirList(keyA, 1000), { files: ['a.ts'], engine: 'rg' });
  // Calling without dirMtimeMs still returns cached entry
  assert.deepEqual(cache.getDirList(keyA), { files: ['a.ts'], engine: 'rg' });

  // Mismatched dirMtimeMs invalidates entry immediately
  assert.equal(cache.getDirList(keyA, 1001), null);
  assert.equal(cache.getDirList(keyA, 1000), null);

  // LRU eviction at dirListMaxEntries = 2
  cache.setDirList(keyA, { files: ['a.ts'] });
  cache.setDirList(keyB, { files: ['b.ts'] });
  // Touch keyA so keyB becomes LRU
  assert.deepEqual(cache.getDirList(keyA), { files: ['a.ts'] });
  cache.setDirList(keyC, { files: ['c.ts'] });
  assert.equal(cache.getDirList(keyB), null);
  assert.deepEqual(cache.getDirList(keyA), { files: ['a.ts'] });
  assert.deepEqual(cache.getDirList(keyC), { files: ['c.ts'] });

  // invalidateAllDirs() clears all dir listings without touching file cache
  const pFile = path.resolve('/virtual/keep-file.ts');
  cache.setFile(pFile, 10, 4, 'keep');
  cache.invalidateAllDirs();
  assert.equal(cache.getDirList(keyA), null);
  assert.equal(cache.getDirList(keyC), null);
  assert.equal(cache.getFile(pFile, 10, 4), 'keep');

  // TTL expiration
  cache.setDirList(keyA, { files: ['ttl.ts'] });
  assert.deepEqual(cache.getDirList(keyA), { files: ['ttl.ts'] });
  await sleep(70);
  assert.equal(cache.getDirList(keyA), null);

  // clear() also clears directory listings
  const longCache = new HubFastCache({ dirListTtlMs: 5000 });
  longCache.setDirList(keyA, { files: ['x.ts'] });
  longCache.clear();
  assert.equal(longCache.getDirList(keyA), null);
});

test('resolveRgBinary caches PATH lookup, invalidates on PATH change, respects excludeDirs, and bypasses cache on rgBinOverride', () => {
  const dir1 = makeTempDir('hub-rg-cache-1-');
  const dir2 = makeTempDir('hub-rg-cache-2-');
  const rgName = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const bin1 = path.join(dir1, rgName);
  const bin2 = path.join(dir2, rgName);
  try {
    clearRgBinaryCache();
    fs.writeFileSync(bin1, 'fake-rg-1', { mode: 0o755 });
    fs.writeFileSync(bin2, 'fake-rg-2', { mode: 0o755 });

    // First lookup populates cache for PATH = dir1
    const first = resolveRgBinary([], undefined, { PATH: dir1 });
    assert.equal(first, bin1);

    // Delete bin1 on disk while keeping identical PATH -> cached hit avoids statSync
    fs.unlinkSync(bin1);
    const cachedHit = resolveRgBinary([], undefined, { PATH: dir1 });
    assert.equal(cachedHit, bin1);

    // Changing PATH immediately invalidates cache and resolves bin2
    const afterPathChange = resolveRgBinary([], undefined, { PATH: dir2 });
    assert.equal(afterPathChange, bin2);

    // excludeDirs never returns a cached rg inside an excluded workspace directory
    const excludedRes = resolveRgBinary([dir2], undefined, { PATH: dir2 });
    assert.notEqual(excludedRes, bin2);

    // rgBinOverride always bypasses the PATH cache
    assert.equal(resolveRgBinary([], null, { PATH: dir2 }), null);
    assert.equal(resolveRgBinary([], bin1, { PATH: dir2 }), null); // bin1 was deleted
    assert.equal(resolveRgBinary([], bin2, { PATH: dir1 }), bin2);
  } finally {
    clearRgBinaryCache();
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. listWorkspaceFilesFast tests (Node BFS fallback + native Ripgrep path)
// ---------------------------------------------------------------------------

test('listWorkspaceFilesFast node fallback lists POSIX paths, skips skipDirNames & sensitive files, and truncates cleanly', async () => {
  const ws = makeTempDir('hub-fast-list-node-');
  try {
    fs.mkdirSync(path.join(ws, 'src', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.git', 'objects'), { recursive: true });

    fs.writeFileSync(path.join(ws, 'README.md'), '# hello\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'index.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'nested', 'util.ts'), 'export const b = 2;\n', 'utf8');
    // Regular file sharing a name with a skipDirNames entry must NOT be skipped
    fs.writeFileSync(path.join(ws, 'src', 'dist'), 'regular file named dist\n', 'utf8');
    // Skipped directories
    fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'dist', 'bundle.js'), 'console.log(1);\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.git', 'objects', 'abc'), 'gitobj\n', 'utf8');
    // Sensitive files
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env.local'), 'SECRET=2\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'private.pem'), 'key\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'credentials.json'), '{}\n', 'utf8');

    const skipDirs = new Set(['node_modules', 'dist', '.git']);

    // Default sensitive blocking
    const res = await listWorkspaceFilesFast({
      targetDir: ws,
      baseForRel: ws,
      maxFiles: 50,
      skipDirNames: skipDirs,
      allowSensitiveRead: false,
      rgBinOverride: null,
    });

    assert.equal(res.engine, 'node');
    assert.equal(res.truncated, false);
    assert.ok(res.durationMs >= 0);
    assert.deepEqual(res.files, [
      'README.md',
      'src/dist',
      'src/index.ts',
      'src/nested/util.ts',
    ]);

    // Subdirectory targetDir with workspace root baseForRel
    const subRes = await listWorkspaceFilesFast({
      targetDir: path.join(ws, 'src'),
      baseForRel: ws,
      maxFiles: 50,
      skipDirNames: skipDirs,
      allowSensitiveRead: false,
      rgBinOverride: null,
    });
    assert.equal(subRes.engine, 'node');
    assert.deepEqual(subRes.files, ['src/dist', 'src/index.ts', 'src/nested/util.ts']);

    // allowSensitiveRead: true exposes .env / .pem / credentials.json (while still skipping skipDirNames)
    const sensRes = await listWorkspaceFilesFast({
      targetDir: ws,
      baseForRel: ws,
      maxFiles: 50,
      skipDirNames: skipDirs,
      allowSensitiveRead: true,
      rgBinOverride: null,
    });
    assert.ok(sensRes.files.includes('.env'));
    assert.ok(sensRes.files.includes('.env.local'));
    assert.ok(sensRes.files.includes('src/private.pem'));
    assert.ok(sensRes.files.includes('credentials.json'));
    assert.ok(!sensRes.files.some(f => f.startsWith('node_modules/') || f.startsWith('dist/') || f.startsWith('.git/')));

    // Exact boundary: 4 valid files, maxFiles=4 -> truncated: false
    const exactRes = await listWorkspaceFilesFast({
      targetDir: ws,
      baseForRel: ws,
      maxFiles: 4,
      skipDirNames: skipDirs,
      allowSensitiveRead: false,
      rgBinOverride: null,
    });
    assert.equal(exactRes.files.length, 4);
    assert.equal(exactRes.truncated, false);

    // Truncation: 4 valid files, maxFiles=2 -> truncated: true
    const truncRes = await listWorkspaceFilesFast({
      targetDir: ws,
      baseForRel: ws,
      maxFiles: 2,
      skipDirNames: skipDirs,
      allowSensitiveRead: false,
      rgBinOverride: null,
    });
    assert.equal(truncRes.files.length, 2);
    assert.equal(truncRes.truncated, true);

    // Custom isSensitive callback
    const customSensRes = await listWorkspaceFilesFast({
      targetDir: ws,
      baseForRel: ws,
      maxFiles: 50,
      skipDirNames: skipDirs,
      allowSensitiveRead: false,
      isSensitive: (_abs, rel) => rel.endsWith('.md') || rel.startsWith('.env') || rel.endsWith('.pem') || rel === 'credentials.json',
      rgBinOverride: null,
    });
    assert.ok(!customSensRes.files.includes('README.md'));
    assert.ok(customSensRes.files.includes('src/index.ts'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('listWorkspaceFilesFast uses rg path with skipDirNames, .env blocking, empty dir, and maxFiles early kill', async () => {
  const ws = makeTempDir('hub-fast-list-rg-');
  const emptyDir = makeTempDir('hub-fast-list-empty-');
  const fakeBinDir = makeTempDir('hub-fast-rg-bin-');
  try {
    fs.mkdirSync(path.join(ws, 'src', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'node_modules', 'dep'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true });

    fs.writeFileSync(path.join(ws, 'a.txt'), 'a\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'b.ts'), 'b\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'deep', 'c.ts'), 'c\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'deep', 'd.ts'), 'd\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'node_modules', 'dep', 'lib.js'), 'lib\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env'), 'API_KEY=secret\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env.production'), 'API_KEY=prod\n', 'utf8');

    const rgBin = findRealRgBinary() ?? createCrossOsFakeRgBinary(fakeBinDir);
    assert.ok(rgBin !== null, 'Expected real rg binary or cross-OS fake rg shim to be available');

    const skipDirs = new Set(['node_modules', '.git']);

    // Full listing via rg
    const res = await listWorkspaceFilesFast({
      targetDir: ws,
      baseForRel: ws,
      maxFiles: 50,
      skipDirNames: skipDirs,
      allowSensitiveRead: false,
      rgBinOverride: rgBin,
    });
    assert.equal(res.engine, 'rg');
    assert.equal(res.truncated, false);
    assert.deepEqual(res.files, ['a.txt', 'src/b.ts', 'src/deep/c.ts', 'src/deep/d.ts']);

    // Truncation via rg (maxFiles = 2) triggers early stop cleanly
    const truncRes = await listWorkspaceFilesFast({
      targetDir: ws,
      baseForRel: ws,
      maxFiles: 2,
      skipDirNames: skipDirs,
      allowSensitiveRead: false,
      rgBinOverride: rgBin,
    });
    assert.equal(truncRes.engine, 'rg');
    assert.equal(truncRes.files.length, 2);
    assert.equal(truncRes.truncated, true);

    // Empty directory returns 0 files without falling back to error
    const emptyRes = await listWorkspaceFilesFast({
      targetDir: emptyDir,
      baseForRel: emptyDir,
      maxFiles: 50,
      skipDirNames: skipDirs,
      rgBinOverride: rgBin,
    });
    assert.equal(emptyRes.engine, 'rg');
    assert.deepEqual(emptyRes.files, []);
    assert.equal(emptyRes.truncated, false);

    // Non-existent rgBinOverride gracefully falls back to node engine
    const fallbackRes = await listWorkspaceFilesFast({
      targetDir: ws,
      baseForRel: ws,
      maxFiles: 50,
      skipDirNames: skipDirs,
      allowSensitiveRead: false,
      rgBinOverride: path.join(fakeBinDir, 'definitely-missing-rg-bin'),
    });
    assert.equal(fallbackRes.engine, 'node');
    assert.deepEqual(fallbackRes.files, ['a.txt', 'src/b.ts', 'src/deep/c.ts', 'src/deep/d.ts']);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. readWorkspaceFilesBatch tests
// ---------------------------------------------------------------------------

test('readWorkspaceFilesBatch reads in parallel, slices lines, hits cache on 2nd pass, and redacts secrets', async () => {
  const ws = makeTempDir('hub-fast-batch-');
  try {
    const f1 = path.join(ws, 'lines.txt');
    const f2 = path.join(ws, 'secrets.txt');
    const f3 = path.join(ws, 'empty.txt');

    // Split fake secret tokens so secret scanners never flag test fixtures
    const fakeGhToken = ['ghp', '_AbCdEfGhIjKlMnOpQrStUvWxYz123456'].join('');
    const fakeApiKey = ['sk', '-testKey0123456789abcdefghij'].join('');

    fs.writeFileSync(f1, 'line1\r\nline2\r\nline3\r\nline4\r\nline5', 'utf8');
    fs.writeFileSync(f2, `token=${fakeGhToken}\nkey=${fakeApiKey}\n`, 'utf8');
    fs.writeFileSync(f3, '', 'utf8');

    const cache = new HubFastCache({ ttlMs: 5000 });

    // First pass: cold cache
    const pass1 = await readWorkspaceFilesBatch({
      items: [
        { absPath: f1, displayPath: 'lines.txt', startLine: 2, endLine: 4 },
        { absPath: f2, displayPath: 'secrets.txt' },
        { absPath: f3, displayPath: 'empty.txt' },
      ],
      cache,
    });

    assert.equal(pass1.results.length, 3);
    assert.equal(pass1.truncated, false);
    assert.equal(pass1.cacheHits, 0);
    assert.equal(pass1.redactedCount, 2);
    assert.ok(pass1.durationMs >= 0);

    // Item 0: 1-based inclusive slice [2..4] with CRLF normalized
    assert.equal(pass1.results[0].ok, true);
    assert.equal(pass1.results[0].path, 'lines.txt');
    assert.equal(pass1.results[0].content, 'line2\nline3\nline4');
    assert.equal(pass1.results[0].totalLines, 5);
    assert.equal(pass1.results[0].startLine, 2);
    assert.equal(pass1.results[0].endLine, 4);
    assert.equal(pass1.results[0].cached, false);
    assert.equal(pass1.results[0].truncated, false);

    // Item 1: redacted secrets
    assert.equal(pass1.results[1].ok, true);
    assert.ok(pass1.results[1].content?.includes('[REDACTED_SECRET]'));
    assert.ok(!pass1.results[1].content?.includes(fakeGhToken));
    assert.ok(!pass1.results[1].content?.includes(fakeApiKey));
    assert.equal(pass1.results[1].cached, false);

    // Item 2: empty file
    assert.equal(pass1.results[2].ok, true);
    assert.equal(pass1.results[2].content, '');
    assert.equal(pass1.results[2].totalLines, 0);
    assert.equal(pass1.results[2].cached, false);

    // Second pass: warm cache hit (even with a DIFFERENT line range on f1!)
    const pass2 = await readWorkspaceFilesBatch({
      items: [
        { absPath: f1, displayPath: 'lines.txt', startLine: 4, endLine: 5 },
        { absPath: f2, displayPath: 'secrets.txt' },
        { absPath: f3, displayPath: 'empty.txt' },
      ],
      cache,
    });

    assert.equal(pass2.cacheHits, 3);
    assert.equal(pass2.redactedCount, 2);
    assert.equal(pass2.results[0].cached, true);
    assert.equal(pass2.results[0].content, 'line4\nline5');
    assert.equal(pass2.results[0].startLine, 4);
    assert.equal(pass2.results[0].endLine, 5);
    assert.equal(pass2.results[1].cached, true);
    assert.ok(!pass2.results[1].content?.includes(fakeGhToken));
    assert.equal(pass2.results[2].cached, true);
    assert.equal(cache.getStats().hits, 3);

    // Mutate f1 on disk -> mtime/size changes -> cache miss & fresh read
    fs.writeFileSync(f1, 'updated1\nupdated2\nupdated3\n', 'utf8');
    const pass3 = await readWorkspaceFilesBatch({
      items: [{ absPath: f1, displayPath: 'lines.txt' }],
      cache,
    });
    assert.equal(pass3.cacheHits, 0);
    assert.equal(pass3.results[0].cached, false);
    assert.equal(pass3.results[0].content, 'updated1\nupdated2\nupdated3\n');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('readWorkspaceFilesBatch isolates binary, missing, and oversized file errors without failing sibling items', async () => {
  const ws = makeTempDir('hub-fast-batch-err-');
  try {
    const goodPath = path.join(ws, 'good.txt');
    const binPath = path.join(ws, 'image.bin');
    const hugePath = path.join(ws, 'huge.txt');
    const missingPath = path.join(ws, 'missing.txt');

    fs.writeFileSync(goodPath, 'hello good\n', 'utf8');
    fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    fs.writeFileSync(hugePath, 'x'.repeat(2048), 'utf8');

    const res = await readWorkspaceFilesBatch({
      items: [
        { absPath: goodPath, displayPath: 'good.txt' },
        { absPath: binPath, displayPath: 'image.bin' },
        { absPath: missingPath, displayPath: 'missing.txt' },
        { absPath: hugePath, displayPath: 'huge.txt' },
      ],
      maxFileBytes: 512,
    });

    assert.equal(res.results.length, 4);
    assert.equal(res.truncated, false);

    assert.equal(res.results[0].ok, true);
    assert.equal(res.results[0].content, 'hello good\n');

    assert.equal(res.results[1].ok, false);
    assert.match(res.results[1].error ?? '', /binary/i);

    assert.equal(res.results[2].ok, false);
    assert.match(res.results[2].error ?? '', /not found/i);

    assert.equal(res.results[3].ok, false);
    assert.match(res.results[3].error ?? '', /exceeds/i);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('readWorkspaceFilesBatch enforces maxTotalBytes deterministically with UTF-8 safe truncation', async () => {
  const ws = makeTempDir('hub-fast-batch-cap-');
  try {
    const f1 = path.join(ws, 'f1.txt');
    const f2 = path.join(ws, 'f2.txt');
    const f3 = path.join(ws, 'f3.txt');

    fs.writeFileSync(f1, 'A'.repeat(40), 'utf8'); // 40 bytes
    // Multi-byte UTF-8 Vietnamese string (~3 bytes per accented char)
    fs.writeFileSync(f2, 'Tiếng Việt siêu nhanh và an toàn cho bộ đệm UTF-8', 'utf8');
    fs.writeFileSync(f3, 'C'.repeat(40), 'utf8');

    const res = await readWorkspaceFilesBatch({
      items: [
        { absPath: f1, displayPath: 'f1.txt' },
        { absPath: f2, displayPath: 'f2.txt' },
        { absPath: f3, displayPath: 'f3.txt' },
      ],
      maxTotalBytes: 50, // 40 bytes for f1 + up to 10 bytes for f2 + 0 for f3
      maxConcurrency: 3,
    });

    assert.equal(res.truncated, true);
    assert.ok(res.totalBytes <= 50, `Expected totalBytes <= 50, got ${res.totalBytes}`);

    // f1 fits completely
    assert.equal(res.results[0].ok, true);
    assert.equal(res.results[0].truncated, false);
    assert.equal(res.results[0].content, 'A'.repeat(40));

    // f2 is truncated cleanly without broken UTF-8 replacement characters
    assert.equal(res.results[1].ok, true);
    assert.equal(res.results[1].truncated, true);
    assert.ok(res.results[1].content && res.results[1].content.length > 0);
    assert.ok(!res.results[1].content.includes('\uFFFD'), 'UTF-8 truncation must not produce replacement chars');

    // f3 is skipped because byte budget is exhausted
    assert.equal(res.results[2].ok, false);
    assert.equal(res.results[2].truncated, true);
    assert.match(res.results[2].error ?? '', /maxTotalBytes/i);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('listWorkspaceFilesFast skips symlinked/junctioned directories cleanly on both node and rg engines', async () => {
  const ws = makeTempDir('hub-fast-sym-ws-');
  const outside = makeTempDir('hub-fast-sym-out-');
  const fakeBinDir = makeTempDir('hub-fast-sym-bin-');
  try {
    fs.writeFileSync(path.join(ws, 'inside.txt'), 'inside\n', 'utf8');
    fs.writeFileSync(path.join(outside, 'escaped.txt'), 'outside\n', 'utf8');

    const linkPath = path.join(ws, 'linked_outside');
    let createdLink = false;
    try {
      fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      createdLink = true;
    } catch {
      createdLink = false;
    }

    if (createdLink) {
      const nodeRes = await listWorkspaceFilesFast({
        targetDir: ws,
        baseForRel: ws,
        maxFiles: 50,
        skipDirNames: new Set<string>(),
        rgBinOverride: null,
      });
      assert.equal(nodeRes.engine, 'node');
      assert.deepEqual(nodeRes.files, ['inside.txt']);

      const rgBin = findRealRgBinary() ?? createCrossOsFakeRgBinary(fakeBinDir);
      if (rgBin) {
        const rgRes = await listWorkspaceFilesFast({
          targetDir: ws,
          baseForRel: ws,
          maxFiles: 50,
          skipDirNames: new Set<string>(),
          rgBinOverride: rgBin,
        });
        assert.equal(rgRes.engine, 'rg');
        assert.deepEqual(rgRes.files, ['inside.txt']);
      }
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }
});

test('readWorkspaceFilesBatch handles empty batch, startLine past EOF, custom redactFn, and 15-file parallel reads', async () => {
  const emptyRes = await readWorkspaceFilesBatch({ items: [] });
  assert.deepEqual(emptyRes.results, []);
  assert.equal(emptyRes.totalBytes, 0);
  assert.equal(emptyRes.truncated, false);
  assert.equal(emptyRes.cacheHits, 0);
  assert.equal(emptyRes.redactedCount, 0);

  const ws = makeTempDir('hub-fast-batch-par-');
  try {
    const items: Array<{ absPath: string; displayPath: string; startLine?: number; endLine?: number }> = [];
    for (let i = 0; i < 15; i++) {
      const p = path.join(ws, `file-${String(i).padStart(2, '0')}.txt`);
      fs.writeFileSync(p, `CUSTOM_TOKEN_${i}\nsecond line ${i}`, 'utf8');
      items.push({
        absPath: p,
        displayPath: `file-${String(i).padStart(2, '0')}.txt`,
        startLine: i === 14 ? 99 : undefined,
      });
    }

    const res = await readWorkspaceFilesBatch({
      items,
      maxConcurrency: 10,
      redactFn: text => {
        const replaced = text.replace(/CUSTOM_TOKEN_\d+/g, '[MASKED]');
        return { text: replaced, count: replaced === text ? 0 : 1 };
      },
    });

    assert.equal(res.results.length, 15);
    assert.equal(res.truncated, false);
    assert.equal(res.redactedCount, 14); // file-14 sliced past EOF -> empty content
    for (let i = 0; i < 14; i++) {
      assert.equal(res.results[i].ok, true);
      assert.equal(res.results[i].path, `file-${String(i).padStart(2, '0')}.txt`);
      assert.equal(res.results[i].content, `[MASKED]\nsecond line ${i}`);
    }
    assert.equal(res.results[14].ok, true);
    assert.equal(res.results[14].content, '');
    assert.equal(res.results[14].startLine, 99);
    assert.equal(res.results[14].endLine, 2);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
