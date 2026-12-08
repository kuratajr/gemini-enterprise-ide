import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  DEFAULT_CORS_ALLOW_HEADERS,
  HubAuditLogger,
  HubAuthManager,
  UndoManager,
  applyGuardedCorsHeaders,
  atomicWriteFile,
  buildSafeSubprocessEnv,
  ensureEmptyGitHooksDir,
  evaluateOriginGuard,
  getSafeGitPrefixArgs,
  isHardlinkedFile,
  isSensitiveWorkspacePath,
  isSymlinkOrJunction,
  readBoundedJsonBody,
  redactSecrets,
  redactToolResult,
  validateRawPathHygiene,
} from './hubSecurity.ts';
import {
  ALLOWED_EXEC_TOOLS,
  HubJobQueue,
  buildAllowlistedExecCommand,
  execProcessBounded,
  killProcessTree,
  tryRipgrepSearch,
} from './hubExecAndJobs.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeReq(opts: {
  headers?: Record<string, string>;
  url?: string;
  remoteAddress?: string;
  body?: string | Buffer;
}): http.IncomingMessage {
  const stream = new Readable({
    read() {
      if (opts.body !== undefined) {
        this.push(opts.body);
      }
      this.push(null);
    },
  });
  const req = stream as unknown as http.IncomingMessage;
  req.headers = {};
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      req.headers[k.toLowerCase()] = v;
    }
  }
  req.url = opts.url ?? '/';
  req.socket = { remoteAddress: opts.remoteAddress ?? '127.0.0.1' } as http.IncomingMessage['socket'];
  return req;
}

function makeFakeRes(): { res: http.ServerResponse; headers: Map<string, string> } {
  const headers = new Map<string, string>();
  const res = {
    headersSent: false,
    setHeader(name: string, value: string | string[] | number) {
      headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
  } as unknown as http.ServerResponse;
  return { res, headers };
}

function findBundledRgBinary(): string | null {
  // Prefer a native rg binary already on PATH (avoiding .cmd/.bat shims on Windows).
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
      // ignore missing/unreadable candidate
    }
  }
  if (process.platform !== 'win32') return null;
  const bases = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code') : '',
    'C:\\Program Files\\Microsoft VS Code',
  ].filter(Boolean);
  const relCandidates = [
    path.join('resources', 'app', 'node_modules.asar.unpacked', '@vscode', 'ripgrep-universal', 'bin', 'win32-x64', 'rg.exe'),
    path.join('resources', 'app', 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', 'rg.exe'),
    path.join('resources', 'app', 'node_modules.asar.unpacked', '@microsoft', 'copilot-sdk-win32-x64', 'ripgrep', 'bin', 'win32-x64', 'rg.exe'),
    path.join('resources', 'app', 'extensions', 'copilot', 'node_modules', '@github', 'copilot', 'sdk', 'ripgrep', 'bin', 'win32-x64', 'rg.exe'),
  ];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    for (const rel of relCandidates) {
      const direct = path.join(base, rel);
      if (fs.existsSync(direct)) return direct;
    }
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const rel of relCandidates) {
          const nested = path.join(base, entry.name, rel);
          if (fs.existsSync(nested)) return nested;
        }
      }
    } catch {
      // ignore unreadable dirs
    }
  }
  return null;
}

function withPatchedPath<T>(newPath: string, fn: () => Promise<T>): Promise<T> {
  const origKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
  const origVal = process.env[origKey];
  process.env[origKey] = newPath;
  return fn().finally(() => {
    if (origVal === undefined) delete process.env[origKey];
    else process.env[origKey] = origVal;
  });
}

// ---------------------------------------------------------------------------
// 1. Origin guard, CORS & bounded JSON body
// ---------------------------------------------------------------------------

test('Origin guard blocks web origins with 403 and allows extension & headerless requests', () => {
  const noOrigin = evaluateOriginGuard(makeFakeReq({}));
  assert.deepEqual(noOrigin, { allowed: true, isExtensionOrigin: false, corsOrigin: null });

  for (const extOrigin of [
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    'moz-extension://12345678-1234-1234-1234-123456789abc',
    'safari-web-extension://com.example.ext_1',
  ]) {
    const res = evaluateOriginGuard(makeFakeReq({ headers: { origin: extOrigin } }));
    assert.deepEqual(res, { allowed: true, isExtensionOrigin: true, corsOrigin: extOrigin });
  }

  for (const badOrigin of [
    'https://evil.example.com',
    'http://localhost:8080',
    'http://127.0.0.1:3000',
    'null',
    'chrome-extension://bad/path',
    'chrome-extension://bad space',
  ]) {
    const res = evaluateOriginGuard(makeFakeReq({ headers: { origin: badOrigin } }));
    assert.equal(res.allowed, false, `Expected ${badOrigin} to be rejected`);
    assert.equal(res.statusCode, 403);
    assert.equal(res.corsOrigin, null);
    assert.equal(res.error, 'Cross-origin web requests to loopback MCP Hub are forbidden');
  }
});

test('applyGuardedCorsHeaders reflects only extension origin (never *) and sanitizes requested headers', () => {
  assert.ok(DEFAULT_CORS_ALLOW_HEADERS.includes('authorization'));

  const extOrigin = 'chrome-extension://abcdefghijklmnop';
  const req = makeFakeReq({
    headers: {
      origin: extOrigin,
      'access-control-request-headers': 'X-Custom-Header, bad\r\nheader, x-trace-id, invalid header!',
    },
  });
  const guard = evaluateOriginGuard(req);
  const { res, headers } = makeFakeRes();
  applyGuardedCorsHeaders(req, res, guard);

  assert.equal(headers.get('access-control-allow-origin'), extOrigin);
  assert.notEqual(headers.get('access-control-allow-origin'), '*');
  assert.equal(headers.get('vary'), 'Origin');
  assert.equal(headers.get('access-control-allow-private-network'), 'true');
  assert.equal(headers.get('access-control-expose-headers'), 'mcp-session-id, mcp-protocol-version');
  const allowHdrs = headers.get('access-control-allow-headers') ?? '';
  assert.ok(allowHdrs.includes('x-custom-header'));
  assert.ok(allowHdrs.includes('x-trace-id'));
  assert.ok(!allowHdrs.includes('invalid'));
  assert.ok(!allowHdrs.includes('\r'));

  // Blocked origin never gets ACAO
  const blockedReq = makeFakeReq({ headers: { origin: 'https://evil.example' } });
  const blockedRes = makeFakeRes();
  applyGuardedCorsHeaders(blockedReq, blockedRes.res, evaluateOriginGuard(blockedReq));
  assert.equal(blockedRes.headers.get('vary'), 'Origin');
  assert.equal(blockedRes.headers.get('access-control-allow-origin'), undefined);
});

test('readBoundedJsonBody enforces JSON validity (400) and byte cap (413)', async () => {
  const ok = await readBoundedJsonBody(makeFakeReq({ body: '{"hello":"world"}' }), 1024);
  assert.deepEqual(ok.parsed, { hello: 'world' });
  assert.equal(ok.raw, '{"hello":"world"}');

  await assert.rejects(
    readBoundedJsonBody(makeFakeReq({ body: '{not json' }), 1024),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );

  // Streaming overflow without content-length
  await assert.rejects(
    readBoundedJsonBody(makeFakeReq({ body: JSON.stringify({ data: 'x'.repeat(2048) }) }), 512),
    (err: Error & { statusCode?: number }) => err.statusCode === 413,
  );

  // Declared content-length overflow
  await assert.rejects(
    readBoundedJsonBody(makeFakeReq({ headers: { 'content-length': '999999' }, body: '{}' }), 512),
    (err: Error & { statusCode?: number }) => err.statusCode === 413,
  );
});

// ---------------------------------------------------------------------------
// 2. HubAuthManager: Bearer 401/429, SSE query token, rotation, loopback
// ---------------------------------------------------------------------------

test('HubAuthManager persists 64-hex token, validates Bearer & query token, and rate-limits 10 failures to 429', () => {
  const dir = makeTempDir('hub-auth-');
  try {
    const tokenFile = path.join(dir, 'hub-token');
    const auth = new HubAuthManager({ tokenFilePath: tokenFile, enabled: true });
    const tok = auth.getToken();
    assert.match(tok, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(tokenFile, 'utf8').trim(), tok);

    // Reload picks up persisted token
    const auth2 = new HubAuthManager({ tokenFilePath: tokenFile, enabled: true });
    assert.equal(auth2.getToken(), tok);

    // Loopback detection
    assert.equal(auth.isLoopbackRemote(makeFakeReq({ remoteAddress: '127.0.0.1' })), true);
    assert.equal(auth.isLoopbackRemote(makeFakeReq({ remoteAddress: '::1' })), true);
    assert.equal(auth.isLoopbackRemote(makeFakeReq({ remoteAddress: '::ffff:127.0.0.1' })), true);
    assert.equal(auth.isLoopbackRemote(makeFakeReq({ remoteAddress: '192.168.1.50' })), false);

    // Valid Bearer header & SSE query token
    assert.deepEqual(auth.verifyRequest(makeFakeReq({ headers: { authorization: `Bearer ${tok}` } })), { ok: true });
    assert.deepEqual(auth.verifyRequest(makeFakeReq({ url: `/sse?token=${tok}` })), { ok: true });

    // Missing token -> 401
    const missing = auth.verifyRequest(makeFakeReq({ remoteAddress: '127.0.0.2' }));
    assert.equal(missing.ok, false);
    assert.equal(missing.statusCode, 401);

    // 10 failures from a fresh IP -> 401 x10, 11th -> 429
    const attackerIp = '10.0.0.99';
    for (let i = 0; i < 10; i++) {
      const r = auth.verifyRequest(makeFakeReq({ remoteAddress: attackerIp, headers: { authorization: 'Bearer wrong' } }));
      assert.equal(r.ok, false);
      assert.equal(r.statusCode, 401, `Attempt ${i + 1} should be 401`);
    }
    const blocked = auth.verifyRequest(makeFakeReq({ remoteAddress: attackerIp, headers: { authorization: `Bearer ${tok}` } }));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.statusCode, 429);

    // Rotate clears failures & generates new token
    const rotated = auth.rotateToken();
    assert.match(rotated, /^[0-9a-f]{64}$/);
    assert.notEqual(rotated, tok);
    assert.deepEqual(
      auth.verifyRequest(makeFakeReq({ remoteAddress: attackerIp, headers: { authorization: `Bearer ${rotated}` } })),
      { ok: true },
    );

    // Disabled bypass
    auth.setEnabled(false);
    assert.equal(auth.isEnabled(), false);
    assert.deepEqual(auth.verifyRequest(makeFakeReq({})), { ok: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Path hygiene, ADS, symlinks/junctions, hardlinks, sensitive paths, atomic write, git hooks & safe env
// ---------------------------------------------------------------------------

test('Path jail helpers block ADS colons, NUL, trailing dots/spaces, hardlinks, junctions, and sensitive paths', async () => {
  const dir = makeTempDir('hub-path-');
  try {
    // Valid paths including Windows drive letter
    assert.equal(validateRawPathHygiene('src/app.ts'), 'src/app.ts');
    assert.equal(validateRawPathHygiene('C:\\Users\\dev\\repo\\file.ts'), 'C:\\Users\\dev\\repo\\file.ts');

    // Rejected raw paths
    for (const bad of [
      'foo\0bar.txt',
      'file.txt:hiddenstream',
      'C:\\repo\\file.txt:$DATA',
      'sub/dir./file.txt',
      'sub/file.txt ',
      'sub/file.txt.',
      'bad\nname.txt',
    ]) {
      assert.throws(() => validateRawPathHygiene(bad), `Expected rejection for ${JSON.stringify(bad)}`);
    }

    // Sensitive workspace paths
    for (const rel of [
      '.env',
      '.env.local',
      'config/.env.production',
      'certs/server.pem',
      'certs/private.key',
      'certs/cert.p12',
      'certs/cert.pfx',
      'ssh/id_rsa',
      'ssh/id_ed25519.pub',
      '.git',
      '.git/config',
      'sub/.git/hooks/pre-commit',
      'credentials.json',
      '.npmrc',
      '.pypirc',
      'secrets.yaml',
      'api.secret',
    ]) {
      assert.equal(
        isSensitiveWorkspacePath(path.join(dir, rel), rel),
        true,
        `Expected ${rel} to be sensitive`,
      );
    }
    assert.equal(isSensitiveWorkspacePath(path.join(dir, 'src/envHelper.ts'), 'src/envHelper.ts'), false);
    assert.equal(isSensitiveWorkspacePath(path.join(dir, 'README.md'), 'README.md'), false);

    // Hardlink detection (nlink > 1)
    const origFile = path.join(dir, 'orig.txt');
    const linkFile = path.join(dir, 'hardlink.txt');
    await atomicWriteFile(origFile, 'hello-atomic');
    assert.equal(fs.readFileSync(origFile, 'utf8'), 'hello-atomic');
    assert.equal(isHardlinkedFile(fs.statSync(origFile)), false);
    fs.linkSync(origFile, linkFile);
    assert.equal(isHardlinkedFile(fs.statSync(origFile)), true);
    assert.equal(isHardlinkedFile(fs.statSync(linkFile)), true);

    // Directory junction / symlink detection
    const targetDir = path.join(dir, 'real-dir');
    const junctionDir = path.join(dir, 'junction-dir');
    fs.mkdirSync(targetDir);
    fs.symlinkSync(targetDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(await isSymlinkOrJunction(targetDir), false);
    assert.equal(await isSymlinkOrJunction(junctionDir), true);

    // Empty git hooks dir + safe git prefix args
    const hooksDir = ensureEmptyGitHooksDir(dir);
    assert.ok(fs.statSync(hooksDir).isDirectory());
    const gitPrefix = getSafeGitPrefixArgs(hooksDir);
    assert.ok(gitPrefix.includes('core.fsmonitor=false'));
    assert.ok(gitPrefix.includes('core.sshCommand=false'));
    assert.ok(gitPrefix.some(a => a.startsWith('core.hooksPath=')));

    // Safe subprocess env strips non-allowlisted secret env vars
    const origSecret = process.env.TEST_HUB_SECRET_KEY;
    process.env.TEST_HUB_SECRET_KEY = 'super-secret-value';
    try {
      const safeEnv = buildSafeSubprocessEnv({ EXTRA_FLAG: '1' });
      assert.equal(safeEnv.TEST_HUB_SECRET_KEY, undefined);
      assert.equal(safeEnv.EXTRA_FLAG, '1');
      assert.ok(safeEnv.PATH !== undefined || safeEnv.Path !== undefined);
    } finally {
      if (origSecret === undefined) delete process.env.TEST_HUB_SECRET_KEY;
      else process.env.TEST_HUB_SECRET_KEY = origSecret;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Secret redaction & audit logger
// ---------------------------------------------------------------------------

test('redactSecrets and redactToolResult strip PEM blocks, API keys, URI creds, and extra secrets', () => {
  const fakeGoogleKey = `AIza${'A1b2C3d4E5'.repeat(3)}12345`;
  const fakeGhToken = `ghp_${'aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0'}`;
  const fakeSk = `sk-${'proj_1234567890abcdefghij'}`;
  const fakeAws = `AKIA${'1234567890ABCDEF'}`;
  const fakeSlack = 'xoxb-1234567890-abcdef123456';
  const fakeGe = 'ge_sec_0123456789abcdef';
  const fakeCustom = 'my-hub-runtime-token-123456';
  const pemBlock = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\nline2\n-----END RSA PRIVATE KEY-----';
  const truncatedPem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF';

  const input = [
    `pem=${pemBlock}`,
    `google=${fakeGoogleKey}`,
    `gh=${fakeGhToken}`,
    `openai=${fakeSk}`,
    `aws=${fakeAws}`,
    `slack=${fakeSlack}`,
    `ge=${fakeGe}`,
    `uri=https://alice:s3cr3tpass@db.internal:5432/app`,
    `custom=${fakeCustom}`,
    `short=short123`,
  ].join('\n');

  const redacted = redactSecrets(input, [fakeCustom, 'short123']);
  assert.ok(redacted.count >= 9, `Expected >=9 redactions, got ${redacted.count}`);
  for (const leak of [fakeGoogleKey, fakeGhToken, fakeSk, fakeAws, fakeSlack, fakeGe, fakeCustom, 's3cr3tpass', 'MIIEpAIBAAKCAQEAtest']) {
    assert.ok(!redacted.text.includes(leak), `Leaked secret: ${leak}`);
  }
  assert.ok(redacted.text.includes('short=short123'), 'Secrets < 12 chars must not be matched');

  // Truncated PEM without END marker is still fully redacted
  const truncRes = redactSecrets(`prefix\n${truncatedPem}`);
  assert.equal(truncRes.count, 1);
  assert.ok(!truncRes.text.includes('MIIEvQIBADANBgkqhkiG9w0BAQEF'));

  // redactToolResult preserves non-text blocks and redacts text blocks
  const toolRes = redactToolResult(
    {
      content: [
        { type: 'image', data: 'base64data', mimeType: 'image/png' },
        { type: 'text', text: `key=${fakeGoogleKey}` },
      ],
    },
    [fakeCustom],
  );
  assert.equal(toolRes.redactedCount, 1);
  assert.equal(toolRes.result.content[0].data, 'base64data');
  assert.ok(!String(toolRes.result.content[1].text).includes(fakeGoogleKey));
});

test('HubAuditLogger tracks metrics, redacts entries, and rotates log files', async () => {
  const dir = makeTempDir('hub-audit-');
  try {
    const logger = new HubAuditLogger({ logDir: dir, maxBytes: 4096, maxFiles: 3 });
    logger.incBlockedOrigin();
    logger.incBlockedAuth();
    logger.incBlockedPath();
    logger.addRedactedSecrets(4);
    assert.deepEqual(logger.getMetrics(), {
      blockedOrigins: 1,
      blockedAuth: 1,
      blockedPaths: 1,
      redactedSecrets: 4,
    });

    const leak = `AKIA${'ABCDEF0123456789'}`;
    for (let i = 0; i < 40; i++) {
      logger.record('tool_call', { i, pad: 'x'.repeat(120), secret: leak });
    }
    await logger.flush();

    const recent = logger.getRecent(5);
    assert.equal(recent.length, 5);
    assert.ok(!JSON.stringify(recent).includes(leak));

    const files = fs.readdirSync(dir);
    assert.ok(files.includes('hub-audit.log'));
    assert.ok(files.includes('hub-audit.log.1'), `Expected rotated log file in ${files.join(', ')}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. UndoManager: restore existing, delete newly created, evict oldest
// ---------------------------------------------------------------------------

test('UndoManager captures, restores existing files, deletes newly created files, and evicts oldest snapshots', async () => {
  const dir = makeTempDir('hub-undo-');
  try {
    const undo = new UndoManager({ maxSnapshots: 2, snapshotDir: path.join(dir, 'snaps') });

    // Existing file capture + mutation + restore
    const existing = path.join(dir, 'existing.txt');
    fs.writeFileSync(existing, 'v1-original', 'utf8');
    const snap1 = await undo.captureBeforeMutation(existing);
    assert.equal(snap1.existedBefore, true);
    assert.equal(snap1.sizeBytes, Buffer.byteLength('v1-original'));
    fs.writeFileSync(existing, 'v2-mutated', 'utf8');

    const restored = await undo.undo(snap1.undoId);
    assert.deepEqual(restored, { ok: true, path: existing, restoredAction: 'restored' });
    assert.equal(fs.readFileSync(existing, 'utf8'), 'v1-original');

    // Newly created file capture + create + delete on undo
    const created = path.join(dir, 'brand-new.txt');
    const snap2 = await undo.captureBeforeMutation(created);
    assert.equal(snap2.existedBefore, false);
    fs.writeFileSync(created, 'new-content', 'utf8');
    const deleted = await undo.undo(snap2.undoId);
    assert.deepEqual(deleted, { ok: true, path: created, restoredAction: 'deleted' });
    assert.equal(fs.existsSync(created), false);

    // Eviction beyond maxSnapshots = 2
    const sA = await undo.captureBeforeMutation(existing);
    const sB = await undo.captureBeforeMutation(existing);
    const sC = await undo.captureBeforeMutation(existing);
    assert.equal(undo.count(), 2);
    assert.deepEqual(
      undo.list().map(s => s.undoId),
      [sB.undoId, sC.undoId],
    );
    await assert.rejects(
      undo.undo(sA.undoId),
      (err: Error & { statusCode?: number }) => err.statusCode === 404,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. execProcessBounded: 5 MB stdout O(1)-RAM cap + timeout process-tree kill
// ---------------------------------------------------------------------------

test('execProcessBounded caps 5 MB stdout in O(1) RAM preserving 1/3 head + 2/3 tail', async () => {
  const maxStreamBytes = 65_536; // 64 KiB cap for crisp verification
  const script = [
    "process.stdout.write('HEAD_SENTINEL_0001\\n');",
    "const chunk = 'M'.repeat(65536);",
    'for (let i = 0; i < 80; i++) process.stdout.write(chunk);', // 5 MiB middle payload
    "process.stdout.write('\\nTAIL_SENTINEL_9999\\n');",
  ].join('');

  const res = await execProcessBounded(process.execPath, ['-e', script], {
    cwd: os.tmpdir(),
    timeoutMs: 15_000,
    maxStreamBytes,
  });

  assert.equal(res.exitCode, 0);
  assert.equal(res.timedOut, false);
  assert.equal(res.truncated, true);
  assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= maxStreamBytes, `stdout exceeded cap: ${Buffer.byteLength(res.stdout, 'utf8')}`);
  assert.ok(res.stdout.startsWith('HEAD_SENTINEL_0001\n'), 'Head sentinel missing');
  assert.ok(res.stdout.endsWith('\nTAIL_SENTINEL_9999\n'), 'Tail sentinel missing');
  assert.match(res.stdout, /\.\.\. \[truncated \d+ bytes\] \.\.\./);
});

test('execProcessBounded hard timeout triggers killProcessTree and terminates quickly', async () => {
  let spawnedPid = 0;
  const t0 = Date.now();
  const res = await execProcessBounded(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    cwd: os.tmpdir(),
    timeoutMs: 250,
    onSpawn: pid => {
      spawnedPid = pid;
    },
  });
  const elapsed = Date.now() - t0;

  assert.ok(spawnedPid > 0);
  assert.equal(res.timedOut, true);
  assert.ok(elapsed < 5000, `Timeout kill took too long: ${elapsed}ms`);
  // Process must no longer be alive
  assert.throws(() => process.kill(spawnedPid, 0));
  // Calling killProcessTree on an already-exited or invalid pid is a safe no-op
  killProcessTree(spawnedPid);
  killProcessTree(-1);
});

// ---------------------------------------------------------------------------
// 7. buildAllowlistedExecCommand: git/rg flag validation & PATH-excluding-CWD
// ---------------------------------------------------------------------------

test('buildAllowlistedExecCommand validates git/rg flags, rejects disallowed tools, and excludes CWD binaries', async () => {
  assert.ok(ALLOWED_EXEC_TOOLS.includes('git'));
  assert.ok(ALLOWED_EXEC_TOOLS.includes('rg'));
  assert.ok(ALLOWED_EXEC_TOOLS.includes('cargo_check'));

  const dir = makeTempDir('hub-exec-');
  try {
    // Disallowed tool
    assert.throws(() => buildAllowlistedExecCommand('powershell', ['-c', 'echo hi'], dir));
    // Arg count > 64
    assert.throws(() => buildAllowlistedExecCommand('git', ['status', ...Array(65).fill('-s')], dir));
    // Control char in arg
    assert.throws(() => buildAllowlistedExecCommand('git', ['status', 'a\0b'], dir));

    // Git safe subcommand gets safe prefix args
    const gitCmd = buildAllowlistedExecCommand('git', ['status', '--short'], dir);
    assert.ok(gitCmd.args.includes('core.fsmonitor=false'));
    assert.ok(gitCmd.args.includes('core.sshCommand=false'));
    assert.ok(gitCmd.args.some(a => a.startsWith('core.hooksPath=')));
    assert.equal(gitCmd.args[gitCmd.args.length - 2], 'status');

    // Git forbidden subcommands & flags
    assert.throws(() => buildAllowlistedExecCommand('git', ['push', 'origin', 'main'], dir));
    assert.throws(() => buildAllowlistedExecCommand('git', ['-c', 'core.pager=evil', 'status'], dir));
    assert.throws(() => buildAllowlistedExecCommand('git', ['diff', '--ext-diff'], dir));
    assert.throws(() => buildAllowlistedExecCommand('git', ['diff', '--textconv'], dir));
    assert.throws(() => buildAllowlistedExecCommand('git', ['log', '--config-env=foo=BAR'], dir));
    assert.throws(() => buildAllowlistedExecCommand('git', ['show', '--upload-pack=evil'], dir));
    assert.throws(() => buildAllowlistedExecCommand('git', ['show', '--receive-pack=evil'], dir));
    assert.throws(() => buildAllowlistedExecCommand('git', ['diff', '--exec=evil'], dir));

    // CWD binary shadowing attack: place fake tsc binary inside CWD & put CWD on PATH
    const fakeName = process.platform === 'win32' ? 'tsc.exe' : 'tsc';
    const fakeInCwd = path.join(dir, fakeName);
    fs.writeFileSync(fakeInCwd, 'not-a-real-binary');
    if (process.platform !== 'win32') fs.chmodSync(fakeInCwd, 0o755);

    await withPatchedPath(dir, async () => {
      assert.throws(
        () => buildAllowlistedExecCommand('tsc', ['--noEmit'], dir),
        /not found on PATH/,
      );
    });

    // rg dangerous flags blocked even when rg is on PATH
    const fakeBinDir = makeTempDir('hub-rg-bin-');
    try {
      const rgStub = path.join(fakeBinDir, process.platform === 'win32' ? 'rg.exe' : 'rg');
      fs.writeFileSync(rgStub, 'stub');
      if (process.platform !== 'win32') fs.chmodSync(rgStub, 0o755);

      await withPatchedPath(fakeBinDir, async () => {
        const okRg = buildAllowlistedExecCommand('rg', ['-n', 'needle', 'src'], dir);
        assert.equal(okRg.command, rgStub);
        for (const badArgs of [
          ['--pre', 'sh', 'needle'],
          ['--pre-glob=*.txt', 'needle'],
          ['-z', 'needle'],
          ['-iz', 'needle'],
          ['--search-zip', 'needle'],
        ]) {
          assert.throws(() => buildAllowlistedExecCommand('rg', badArgs, dir), `Expected rg reject: ${badArgs.join(' ')}`);
        }
      });
    } finally {
      fs.rmSync(fakeBinDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. HubJobQueue: FIFO submit/wait/cancel, redaction, persistence & reload recovery
// ---------------------------------------------------------------------------

test('HubJobQueue runs FIFO jobs, wakes wait() immediately, cancels queued/running jobs, and recovers stale state', async () => {
  const dir = makeTempDir('hub-jobs-');
  const binDir = makeTempDir('hub-jobs-bin-');
  try {
    // Create a portable helper binary named pytest on a non-CWD temp PATH so we can control sleep & secrets deterministically
    const helperJs = path.join(binDir, 'helper.mjs');
    fs.writeFileSync(
      helperJs,
      [
        'const mode = process.argv[2] || "fast";',
        'const delay = Number(process.argv[3] || 0);',
        'setTimeout(() => {',
        '  if (mode === "secret") {',
        '    console.log("token=AKIA1234567890ABCDEF");',
        '  } else {',
        '    console.log("job_out:" + mode);',
        '  }',
        '}, delay);',
      ].join('\n'),
      'utf8',
    );
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(binDir, 'pytest.cmd'), `@echo off\r\n"${process.execPath}" "${helperJs}" %*\r\n`, 'utf8');
    } else {
      const sh = path.join(binDir, 'pytest');
      fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${helperJs}" "$@"\n`, { mode: 0o755 });
    }

    const statePath = path.join(dir, 'jobs.json');
    // Seed a stale 'running' job to verify reload marks it failed
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        jobs: [
          {
            jobId: 'job_stale_1',
            tool: 'git',
            args: ['status'],
            cwd: dir,
            status: 'running',
            pid: 999999,
            exitCode: null,
            stdout: '',
            stderr: '',
            truncated: false,
            error: null,
            createdAt: Date.now() - 5000,
            startedAt: Date.now() - 4000,
            finishedAt: null,
            timeoutSec: 60,
          },
        ],
      }),
      'utf8',
    );

    let totalRedacted = 0;
    const queue = new HubJobQueue({
      statePath,
      maxWorkers: 1,
      maxQueue: 2,
      onRedacted: n => {
        totalRedacted += n;
      },
    });

    // Stale job recovered as failed
    const stale = queue.get('job_stale_1');
    assert.ok(stale);
    assert.equal(stale.job.status, 'failed');
    assert.equal(stale.job.pid, null);

    await withPatchedPath(binDir, async () => {
      // 1) Fast job with secret redaction: wait() must wake quickly (< 5s, not full 15s waitSec)
      const t0 = Date.now();
      const j1 = queue.submit({ tool: 'pytest', args: ['secret', '20'], cwd: dir, timeoutSec: 15 });
      const w1 = await queue.wait(j1.jobId, 15);
      assert.equal(w1.completed, true);
      assert.equal(w1.job.status, 'succeeded');
      assert.ok(!w1.job.stdout.includes('AKIA1234567890ABCDEF'), 'Job stdout leaked AWS key');
      assert.ok(w1.job.stdout.includes('[REDACTED_SECRET]'));
      assert.ok(totalRedacted >= 1);
      assert.ok(Date.now() - t0 < 5000, 'wait() should wake immediately on completion');

      // 2) FIFO ordering + maxQueue enforcement + cancel running & queued
      const slow1 = queue.submit({ tool: 'pytest', args: ['slow1', '5000'], cwd: dir, timeoutSec: 20 });
      const queued2 = queue.submit({ tool: 'pytest', args: ['queued2', '20'], cwd: dir, timeoutSec: 20 });
      const queued3 = queue.submit({ tool: 'pytest', args: ['queued3', '20'], cwd: dir, timeoutSec: 20 });

      // Queue is now full (maxQueue = 2) -> 4th throws 429
      assert.throws(
        () => queue.submit({ tool: 'pytest', args: ['overflow', '10'], cwd: dir }),
        (err: Error & { statusCode?: number }) => err.statusCode === 429,
      );

      assert.equal(queue.get(queued2.jobId)?.queuePosition, 1);
      assert.equal(queue.get(queued3.jobId)?.queuePosition, 2);

      // Cancel queued2 -> queued3 shifts to position 1
      const c2 = queue.cancel(queued2.jobId);
      assert.equal(c2?.status, 'cancelled');
      assert.equal(queue.get(queued3.jobId)?.queuePosition, 1);

      // Cancel running slow1 -> frees worker so queued3 runs & succeeds
      const c1 = queue.cancel(slow1.jobId);
      assert.equal(c1?.status, 'cancelled');

      const w3 = await queue.wait(queued3.jobId, 10);
      assert.equal(w3.completed, true);
      assert.equal(w3.job.status, 'succeeded');
      assert.ok(w3.job.stdout.includes('job_out:queued3'));

      const summary = queue.getSummary();
      assert.equal(summary.queued, 0);
      assert.equal(summary.running, 0);
      assert.ok(summary.total >= 5);
    });

    await queue.stopAll();
    const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { jobs: Array<{ jobId: string }> };
    assert.ok(persisted.jobs.length >= 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. tryRipgrepSearch: missing rg -> null, real rg + 32 KiB line-length guard
// ---------------------------------------------------------------------------

test('tryRipgrepSearch returns null when rg is absent from PATH', async () => {
  const dir = makeTempDir('hub-rg-miss-');
  const emptyBin = makeTempDir('hub-rg-empty-');
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello needle\n', 'utf8');
    await withPatchedPath(emptyBin, async () => {
      const res = await tryRipgrepSearch({
        targetPath: dir,
        baseForRel: dir,
        query: 'needle',
        caseSensitive: false,
        maxMatches: 10,
        skipDirNames: new Set(['node_modules']),
      });
      assert.equal(res, null);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(emptyBin, { recursive: true, force: true });
  }
});

test('tryRipgrepSearch searches with sensitivity filtering, skipDirNames, and O(1)-RAM 32 KiB line guard', async () => {
  const workspace = makeTempDir('hub-rg-ws-');
  const binDir = makeTempDir('hub-rg-tool-');
  try {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, 'src', 'app.ts'),
      'const x = "FindMeToken";\nconst y = "việt FindMeToken";\n',
      'utf8',
    );
    fs.writeFileSync(path.join(workspace, 'src', 'minified.js'), `${'a'.repeat(45_000)}FindMeToken${'b'.repeat(45_000)}\n`, 'utf8');
    fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=FindMeToken\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'node_modules', 'pkg', 'index.js'), 'FindMeToken\n', 'utf8');

    const bundledRg = findBundledRgBinary();
    let rgPathDir = binDir;
    if (bundledRg) {
      rgPathDir = path.dirname(bundledRg);
    } else {
      // Portable fallback fake rg emitting real ripgrep --json events (including a >64 KiB line)
      const fakeRgJs = path.join(binDir, 'fake-rg.mjs');
      fs.writeFileSync(
        fakeRgJs,
        [
          'import fs from "node:fs"; import path from "node:path";',
          'const target = process.argv[process.argv.length - 1];',
          'const query = process.argv[process.argv.length - 2] ?? "";',
          'const ci = process.argv.includes("-i");',
          'const needle = ci ? query.toLowerCase() : query;',
          'const emit = o => process.stdout.write(JSON.stringify(o) + "\\n");',
          'const files = ["src/app.ts", "src/minified.js", ".env", "node_modules/pkg/index.js"];',
          'for (const rel of files) {',
          '  const abs = path.join(target, rel);',
          '  if (!fs.existsSync(abs)) continue;',
          '  const lines = fs.readFileSync(abs, "utf8").split(/\\r?\\n/);',
          '  lines.forEach((ln, idx) => {',
          '    const hay = ci ? ln.toLowerCase() : ln;',
          '    const pos = needle.length > 0 ? hay.indexOf(needle) : -1;',
          '    if (pos !== -1) {',
          '      const byteStart = Buffer.byteLength(ln.slice(0, pos), "utf8");',
          '      const byteEnd = byteStart + Buffer.byteLength(needle, "utf8");',
          '      emit({ type: "match", data: { path: { text: abs }, lines: { text: ln + "\\n" }, line_number: idx + 1, submatches: [{ start: byteStart, end: byteEnd }] } });',
          '    }',
          '  });',
          '}',
          'emit({ type: "summary", data: { stats: { searches: files.length } } });',
        ].join('\n'),
        'utf8',
      );
      if (process.platform === 'win32') {
        // Compile a tiny native .exe shim via built-in .NET csc.exe so spawnSafe
        // runs it directly without cmd.exe metacharacter restrictions on `!` globs.
        const cscCandidates = [
          path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
          path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
        ];
        const cscBin = cscCandidates.find(p => fs.existsSync(p));
        let compiledExe = false;
        if (cscBin) {
          const shimCs = path.join(binDir, 'rg-shim.cs');
          const shimExe = path.join(binDir, 'rg.exe');
          const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
          fs.writeFileSync(
            shimCs,
            [
              'using System; using System.Diagnostics; using System.Text;',
              'class Program {',
              '  static string Q(string a) {',
              '    var sb = new StringBuilder(); sb.Append("\\"");',
              '    int bs = 0;',
              '    foreach (char c in a) {',
              '      if (c == \'\\\\\') { bs++; }',
              '      else if (c == \'"\') { sb.Append(\'\\\\\', bs * 2 + 1); sb.Append(\'"\'); bs = 0; }',
              '      else { sb.Append(\'\\\\\', bs); bs = 0; sb.Append(c); }',
              '    }',
              '    sb.Append(\'\\\\\', bs * 2); sb.Append("\\""); return sb.ToString();',
              '  }',
              '  static int Main(string[] args) {',
              '    var sb = new StringBuilder();',
              `    sb.Append(Q("${esc(fakeRgJs)}"));`,
              '    foreach (var a in args) { sb.Append(" "); sb.Append(Q(a)); }',
              `    var psi = new ProcessStartInfo("${esc(process.execPath)}", sb.ToString());`,
              '    psi.UseShellExecute = false;',
              '    var p = Process.Start(psi); p.WaitForExit(); return p.ExitCode;',
              '  }',
              '}',
            ].join('\n'),
            'utf8',
          );
          const buildRes = childProcess.spawnSync(cscBin, ['/nologo', '/optimize+', `/out:${shimExe}`, shimCs], {
            windowsHide: true,
            timeout: 15_000,
          });
          compiledExe = !buildRes.error && buildRes.status === 0 && fs.existsSync(shimExe);
        }
        if (!compiledExe) {
          fs.writeFileSync(path.join(binDir, 'rg.cmd'), `@echo off\r\n"${process.execPath}" "${fakeRgJs}" %*\r\n`, 'utf8');
        }
      } else {
        fs.writeFileSync(path.join(binDir, 'rg'), `#!/bin/sh\nexec "${process.execPath}" "${fakeRgJs}" "$@"\n`, { mode: 0o755 });
      }
    }

    await withPatchedPath(rgPathDir, async () => {
      const res = await tryRipgrepSearch({
        targetPath: workspace,
        baseForRel: workspace,
        query: 'FindMeToken',
        caseSensitive: false,
        maxMatches: 20,
        skipDirNames: new Set(['node_modules']),
        allowSensitiveRead: false,
      });

      assert.ok(res !== null, 'Expected ripgrep search result');
      // Only the 2 matches from src/app.ts survive: .env blocked, node_modules skipped, >32 KiB minified.js JSON line dropped!
      assert.equal(res.matches.length, 2, `Unexpected matches: ${JSON.stringify(res.matches)}`);
      assert.ok(res.matches.every(m => m.path === 'src/app.ts'));
      assert.equal(res.matches[0].line, 1);
      assert.equal(res.matches[0].column, 12);
      assert.equal(res.matches[1].line, 2);
      assert.equal(res.matches[1].column, 17); // UTF-16 1-based column after multi-byte "việt "
      assert.ok(res.skippedLargeOrBinary >= 1, 'Expected oversized >32 KiB JSON line to be safely dropped');

      // Case-sensitive search returns only lines matching exact case (both lines match "FindMeToken"; add lowercase check via query)
      const lowerRes = await tryRipgrepSearch({
        targetPath: workspace,
        baseForRel: workspace,
        query: 'findmetoken',
        caseSensitive: true,
        maxMatches: 20,
        skipDirNames: new Set(['node_modules']),
        allowSensitiveRead: false,
      });
      assert.ok(lowerRes !== null);
      assert.equal(lowerRes.matches.length, 0);

      // maxMatches=1 truncates cleanly
      const truncRes = await tryRipgrepSearch({
        targetPath: workspace,
        baseForRel: workspace,
        query: 'FindMeToken',
        caseSensitive: false,
        maxMatches: 1,
        skipDirNames: new Set(['node_modules']),
        allowSensitiveRead: false,
      });
      assert.ok(truncRes !== null);
      assert.equal(truncRes.matches.length, 1);
      assert.equal(truncRes.truncated, true);
    });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
