import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_HUB_SHARED_CONFIG,
  addWorkspaceRoot,
  getDefaultHubConfigPath,
  readHubSharedConfig,
  removeWorkspaceRoot,
  writeHubSharedConfig,
} from './hubConfigStore.ts';
import {
  buildWindowsTaskSchedulerArgs,
  installUserService,
  isDaemonRunning,
  readDaemonPid,
  renderLaunchAgentPlist,
  renderSystemdUserUnit,
  startDaemonBackground,
  stopDaemon,
  uninstallUserService,
  writeDaemonPid,
} from './daemonService.ts';
import { GE_HUB_CLI_VERSION, parseCliArgs } from './geHubCli.ts';
import { HubAuthManager } from './hubSecurity.ts';

const EXTENSION_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_TS_PATH = path.join(EXTENSION_ROOT, 'src', 'geHubCli.ts');
const BUNDLED_DAEMON_PATH = path.join(EXTENSION_ROOT, 'out', 'ge-hub.mjs');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function removeTempDir(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 80 });
}

function runCliSync(
  args: string[],
  envExtra?: Record<string, string>,
  entry: string = CLI_TS_PATH,
): childProcess.SpawnSyncReturns<string> {
  const isTs = /\.ts$/i.test(entry);
  return childProcess.spawnSync(
    process.execPath,
    [...(isTs ? ['--experimental-strip-types'] : []), entry, ...args],
    {
      cwd: EXTENSION_ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      env: { ...process.env, ...envExtra },
    },
  );
}

function httpRequestJson(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; raw: string; json: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
        timeout: 5000,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            json = null;
          }
          resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, raw, json });
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('HTTP timeout'));
    });
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 1. hubConfigStore tests
// ---------------------------------------------------------------------------

test('hubConfigStore returns defaults when missing, validates atomic patches, and manages workspaces', async t => {
  const dir = makeTempDir('ge-cfg-');
  const wsA = path.join(dir, 'repo-a');
  const wsB = path.join(dir, 'repo-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  const cfgPath = path.join(dir, 'nested', 'config.json');

  t.after(() => removeTempDir(dir));

  // Missing file -> defaults
  const initial = readHubSharedConfig(cfgPath);
  assert.deepEqual(initial, { ...DEFAULT_HUB_SHARED_CONFIG, workspaces: [], autoScanRoots: [] });

  // GEMINI_IDE_CONFIG override respected by getDefaultHubConfigPath
  const prevEnv = process.env.GEMINI_IDE_CONFIG;
  process.env.GEMINI_IDE_CONFIG = cfgPath;
  try {
    assert.equal(getDefaultHubConfigPath(), path.resolve(cfgPath));
  } finally {
    if (prevEnv === undefined) delete process.env.GEMINI_IDE_CONFIG;
    else process.env.GEMINI_IDE_CONFIG = prevEnv;
  }

  // Atomic patch
  const patched = await writeHubSharedConfig(
    { port: 4123, editor: 'nvim', nvimSocket: '\\\\.\\pipe\\nvim-test', enableTmuxObserver: false },
    cfgPath,
  );
  assert.equal(patched.port, 4123);
  assert.equal(patched.editor, 'nvim');
  assert.equal(patched.nvimSocket, '\\\\.\\pipe\\nvim-test');
  assert.equal(patched.enableTmuxObserver, false);
  assert.equal(readHubSharedConfig(cfgPath).port, 4123);

  // Invalid patches rejected with 400
  await assert.rejects(
    writeHubSharedConfig({ port: 80 }, cfgPath),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );
  await assert.rejects(
    writeHubSharedConfig({ editor: 'emacs' as never }, cfgPath),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );
  await assert.rejects(
    writeHubSharedConfig({ chatUrl: 'file:///etc/passwd' }, cfgPath),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );

  // Add/dedupe/remove workspaces
  const afterA = await addWorkspaceRoot(wsA, cfgPath);
  assert.equal(afterA.workspaces.length, 1);
  const afterDup = await addWorkspaceRoot(wsA, cfgPath);
  assert.equal(afterDup.workspaces.length, 1);
  const afterB = await addWorkspaceRoot(wsB, cfgPath);
  assert.equal(afterB.workspaces.length, 2);

  await assert.rejects(
    addWorkspaceRoot(path.join(dir, 'missing-dir'), cfgPath),
    (err: Error & { statusCode?: number }) => err.statusCode === 400,
  );

  const afterRm = await removeWorkspaceRoot(wsA, cfgPath);
  assert.equal(afterRm.workspaces.length, 1);
  assert.equal(path.basename(afterRm.workspaces[0]), 'repo-b');
});

// ---------------------------------------------------------------------------
// 2. daemonService OS service descriptor & PID tests
// ---------------------------------------------------------------------------

test('daemonService renders valid macOS LaunchAgent plist, Linux systemd unit, Windows Task args, and PID lifecycle', async t => {
  const dir = makeTempDir('ge-svc-');
  t.after(() => removeTempDir(dir));

  const plist = renderLaunchAgentPlist({
    nodeExe: '/usr/local/bin/node',
    cliEntry: '/Users/dev/.local/share/gemini-enterprise-ide/ge-hub.mjs',
    configPath: '/Users/dev/.gemini-enterprise-ide/config.json',
    logDir: '/Users/dev/.gemini-enterprise-ide',
  });
  assert.ok(plist.includes('<plist version="1.0">'));
  assert.ok(plist.includes('<string>com.gemini-enterprise-ide.hub</string>'));
  assert.ok(plist.includes('<key>RunAtLoad</key>'));
  assert.ok(plist.includes('<key>KeepAlive</key>'));
  assert.ok(plist.includes('<string>--config</string>'));

  const unit = renderSystemdUserUnit({
    nodeExe: '/usr/bin/node',
    cliEntry: '/home/dev/.local/share/gemini-enterprise-ide/ge-hub.mjs',
    configPath: '/home/dev/.gemini-enterprise-ide/config.json',
    logDir: '/home/dev/.gemini-enterprise-ide',
  });
  assert.ok(unit.includes('[Unit]'));
  assert.ok(unit.includes('[Service]'));
  assert.ok(unit.includes('ExecStart="/usr/bin/node" "/home/dev/.local/share/gemini-enterprise-ide/ge-hub.mjs" run --config "/home/dev/.gemini-enterprise-ide/config.json"'));
  assert.ok(unit.includes('Restart=on-failure'));
  assert.ok(unit.includes('[Install]'));
  assert.ok(unit.includes('WantedBy=default.target'));

  const winTask = buildWindowsTaskSchedulerArgs({
    nodeExe: 'C:\\Program Files\\nodejs\\node.exe',
    cliEntry: 'C:\\Users\\dev\\AppData\\Local\\GeminiEnterpriseIDE\\ge-hub.mjs',
    configPath: 'C:\\Users\\dev\\.gemini-enterprise-ide\\config.json',
    launcherCmdPath: 'C:\\Users\\dev\\.gemini-enterprise-ide\\ge-hub-service.cmd',
  });
  assert.equal(winTask.taskName, 'GeminiEnterpriseIDE-Hub');
  assert.ok(winTask.createArgs.includes('/Create'));
  assert.ok(winTask.createArgs.includes('ONLOGON'));
  assert.ok(winTask.deleteArgs.includes('/Delete'));

  // Dry-run install/uninstall across all 3 platforms
  for (const plat of ['darwin', 'linux', 'win32'] as const) {
    const inst = await installUserService({ platform: plat, dryRun: true, stateDir: dir, configPath: path.join(dir, 'config.json') });
    assert.equal(inst.ok, true);
    const uninst = await uninstallUserService({ platform: plat, dryRun: true, stateDir: dir });
    assert.equal(uninst.ok, true);
  }

  // PID file liveness check
  const pidPath = path.join(dir, 'daemon.pid');
  assert.deepEqual(isDaemonRunning(pidPath), { running: false, pid: null });
  await writeDaemonPid({ pid: process.pid, port: 4567, startedAt: Date.now() }, pidPath);
  assert.deepEqual(readDaemonPid(pidPath)?.pid, process.pid);
  assert.deepEqual(isDaemonRunning(pidPath), { running: true, pid: process.pid, port: 4567 });
  await writeDaemonPid({ pid: 999_999_999, port: 4567 }, pidPath);
  assert.deepEqual(isDaemonRunning(pidPath), { running: false, pid: null });
});

// ---------------------------------------------------------------------------
// 3. CLI argument parsing & subcommands (workspace, config, doctor, version, rotate-token)
// ---------------------------------------------------------------------------

test('geHubCli executes --version, workspace add/list/remove, config set/get, rotate-token, extension-path, and doctor', async t => {
  const dir = makeTempDir('ge-cli-');
  const ws = path.join(dir, 'my-project');
  fs.mkdirSync(ws, { recursive: true });
  const cfgPath = path.join(dir, 'config.json');
  const env = { GEMINI_IDE_CONFIG: cfgPath, GEMINI_IDE_STATE_DIR: dir };

  t.after(() => removeTempDir(dir));

  // parseCliArgs pure test
  const parsed = parseCliArgs(['run', '--port', '3010', '--no-auth', '--config=foo.json']);
  assert.deepEqual(parsed.positionals, ['run']);
  assert.equal(parsed.flags.get('port'), '3010');
  assert.equal(parsed.flags.get('no-auth'), true);
  assert.equal(parsed.flags.get('config'), 'foo.json');

  // --version
  const ver = runCliSync(['--version'], env);
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.stdout.trim(), GE_HUB_CLI_VERSION);

  // workspace add / list / remove
  const addRes = runCliSync(['workspace', 'add', ws, '--json'], env);
  assert.equal(addRes.status, 0, addRes.stderr);
  assert.equal((JSON.parse(addRes.stdout) as { workspaces: string[] }).workspaces.length, 1);

  const listRes = runCliSync(['workspace', 'list', '--json'], env);
  assert.equal(listRes.status, 0, listRes.stderr);
  assert.equal((JSON.parse(listRes.stdout) as { workspaces: string[] }).workspaces.length, 1);

  const rmRes = runCliSync(['workspace', 'remove', ws, '--json'], env);
  assert.equal(rmRes.status, 0, rmRes.stderr);
  assert.equal((JSON.parse(rmRes.stdout) as { workspaces: string[] }).workspaces.length, 0);

  // config set / get / invalid key
  const setPort = runCliSync(['config', 'set', 'port', '3999'], env);
  assert.equal(setPort.status, 0, setPort.stderr);
  assert.equal(setPort.stdout.trim(), 'port=3999');

  const setEditor = runCliSync(['config', 'set', 'editor', 'cursor'], env);
  assert.equal(setEditor.status, 0, setEditor.stderr);

  const getEditor = runCliSync(['config', 'get', 'editor'], env);
  assert.equal(getEditor.status, 0, getEditor.stderr);
  assert.equal(getEditor.stdout.trim(), 'cursor');

  const badKey = runCliSync(['config', 'get', 'nonexistentKey'], env);
  assert.notEqual(badKey.status, 0);

  // rotate-token inside isolated GEMINI_IDE_STATE_DIR
  const rot = runCliSync(['rotate-token', '--json'], env);
  assert.equal(rot.status, 0, rot.stderr);
  const rotJson = JSON.parse(rot.stdout) as { ok: boolean; tokenFilePath: string };
  assert.equal(rotJson.ok, true);
  assert.equal(path.dirname(rotJson.tokenFilePath), path.resolve(dir));
  assert.match(fs.readFileSync(rotJson.tokenFilePath, 'utf8').trim(), /^[0-9a-f]{64}$/);

  // extension-path (--firefox & chrome)
  const extChrome = runCliSync(['extension-path', '--json'], env);
  assert.equal(extChrome.status, 0, extChrome.stderr);
  assert.equal(typeof (JSON.parse(extChrome.stdout) as { path: string }).path, 'string');

  const extFf = runCliSync(['extension-path', '--firefox', '--json'], env);
  assert.equal(extFf.status, 0, extFf.stderr);
  assert.equal((JSON.parse(extFf.stdout) as { firefox: boolean }).firefox, true);

  // doctor --json
  const doc = runCliSync(['doctor', '--json'], env);
  assert.equal(doc.status, 0, doc.stderr);
  const docJson = JSON.parse(doc.stdout) as {
    ok: boolean;
    cliVersion: string;
    nodeSupported: boolean;
    platform: string;
    arch: string;
    tools: Record<string, unknown>;
  };
  assert.equal(docJson.ok, true);
  assert.equal(docJson.cliVersion, GE_HUB_CLI_VERSION);
  assert.equal(docJson.nodeSupported, true);
  assert.equal(docJson.platform, process.platform);
  assert.equal(docJson.arch, process.arch);
  assert.ok('git' in docJson.tools && 'rg' in docJson.tools && 'nvim' in docJson.tools);
});

// ---------------------------------------------------------------------------
// 4. Live `ge-hub run --port 0` Daemon E2E (/health + authenticated POST /mcp)
// ---------------------------------------------------------------------------

test('ge-hub run --port 0 boots standalone daemon, serves /health & authenticated POST /mcp, and shuts down cleanly', async t => {
  const dir = makeTempDir('ge-daemon-e2e-');
  const ws = path.join(dir, 'sample-ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'hello.txt'), 'daemon-works-across-os\n', 'utf8');

  const cfgPath = path.join(dir, 'config.json');
  await writeHubSharedConfig({ workspaces: [ws], requireHubAuth: true, editor: 'nvim' }, cfgPath);

  const entryToRun = fs.existsSync(BUNDLED_DAEMON_PATH) ? BUNDLED_DAEMON_PATH : CLI_TS_PATH;
  const isTs = /\.ts$/i.test(entryToRun);
  const child = childProcess.spawn(
    process.execPath,
    [...(isTs ? ['--experimental-strip-types'] : []), entryToRun, 'run', '--port', '0', '--config', cfgPath],
    {
      cwd: EXTENSION_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, GEMINI_IDE_CONFIG: cfgPath, GEMINI_IDE_STATE_DIR: dir },
    },
  );

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => {
    stdout += d.toString('utf8');
  });
  child.stderr.on('data', (d: Buffer) => {
    stderr += d.toString('utf8');
  });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 2500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await removeTempDir(dir);
  });

  // Wait for bound port announcement in stdout
  const boundPort = await new Promise<number>((resolve, reject) => {
    const deadline = setTimeout(() => {
      reject(new Error(`Daemon did not bind within 8s. stdout=${stdout} stderr=${stderr}`));
    }, 8000);
    const check = (): void => {
      const m = /Listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
      if (m) {
        clearTimeout(deadline);
        resolve(Number.parseInt(m[1], 10));
      }
    };
    child.stdout.on('data', check);
    child.once('exit', code => {
      clearTimeout(deadline);
      reject(new Error(`Daemon exited early (${code}). stdout=${stdout} stderr=${stderr}`));
    });
    check();
  });

  assert.ok(boundPort > 0);

  // Verify PID file recorded exact pid & bound port
  const pidRec = readDaemonPid(path.join(dir, 'daemon.pid'));
  assert.equal(pidRec?.pid, child.pid);
  assert.equal(pidRec?.port, boundPort);

  // GET /health works
  const healthRes = await httpRequestJson({ port: boundPort, method: 'GET', path: '/health' });
  assert.equal(healthRes.statusCode, 200);
  assert.equal(healthRes.json?.ok, true);
  assert.equal(healthRes.json?.port, boundPort);

  // Unauthenticated POST /mcp rejected with 401
  const unauthRes = await httpRequestJson({
    port: boundPort,
    method: 'POST',
    path: '/mcp',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(unauthRes.statusCode, 401);

  // Read token created by daemon in isolated dir and call POST /mcp initialize + tools/list + repo_read_file
  const token = new HubAuthManager({ tokenFilePath: path.join(dir, 'hub-token'), enabled: true }).getToken();
  const authHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
  };

  const initRes = await httpRequestJson({
    port: boundPort,
    method: 'POST',
    path: '/mcp',
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'daemon-test', version: '1.0' } },
    }),
  });
  assert.equal(initRes.statusCode, 200);
  const sessionId = String(initRes.headers['mcp-session-id'] || '');
  assert.ok(sessionId.length > 0);

  const listRes = await httpRequestJson({
    port: boundPort,
    method: 'POST',
    path: '/mcp',
    headers: { ...authHeaders, 'Mcp-Session-Id': sessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });
  assert.equal(listRes.statusCode, 200);
  const tools = (listRes.json?.result as { tools?: Array<{ name: string }> })?.tools ?? [];
  assert.ok(tools.some(tool => tool.name === 'repo_read_file'));

  const readRes = await httpRequestJson({
    port: boundPort,
    method: 'POST',
    path: '/mcp',
    headers: { ...authHeaders, 'Mcp-Session-Id': sessionId },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'repo_read_file', arguments: { path: 'hello.txt' } },
    }),
  });
  assert.equal(readRes.statusCode, 200);
  const textContent = ((readRes.json?.result as { content?: Array<{ text?: string }> })?.content ?? [])[0]?.text ?? '';
  assert.ok(textContent.includes('daemon-works-across-os'), `Got tool output: ${textContent}`);
});

// ---------------------------------------------------------------------------
// 5. Background startDaemonBackground + stopDaemon + bundled out/ge-hub.mjs smoke
// ---------------------------------------------------------------------------

test('startDaemonBackground and stopDaemon manage detached bundled out/ge-hub.mjs lifecycle cleanly', async t => {
  if (!fs.existsSync(BUNDLED_DAEMON_PATH)) {
    t.skip('out/ge-hub.mjs not built yet');
    return;
  }

  const dir = makeTempDir('ge-bg-');
  const cfgPath = path.join(dir, 'config.json');
  await writeHubSharedConfig({ requireHubAuth: false }, cfgPath);

  // Pick a guaranteed free ephemeral port first
  const freePort = await new Promise<number>((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });

  t.after(async () => {
    await stopDaemon({ pidPath: path.join(dir, 'daemon.pid') }).catch(() => undefined);
    await removeTempDir(dir);
  });

  const started = await startDaemonBackground({
    cliEntry: BUNDLED_DAEMON_PATH,
    port: freePort,
    configPath: cfgPath,
    stateDir: dir,
    waitMs: 8000,
  });
  assert.equal(started.started, true);
  assert.equal(started.alreadyRunning, false);
  assert.equal(started.port, freePort);
  assert.ok(started.pid > 0);

  // Second start sees alreadyRunning=true
  const dup = await startDaemonBackground({
    cliEntry: BUNDLED_DAEMON_PATH,
    port: freePort,
    configPath: cfgPath,
    stateDir: dir,
  });
  assert.equal(dup.alreadyRunning, true);
  assert.equal(dup.pid, started.pid);

  const health = await httpRequestJson({ port: freePort, method: 'GET', path: '/health' });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json?.ok, true);

  const stopped = await stopDaemon({ pidPath: path.join(dir, 'daemon.pid') });
  assert.equal(stopped.wasRunning, true);
  assert.equal(stopped.stopped, true);
  assert.deepEqual(isDaemonRunning(path.join(dir, 'daemon.pid')), { running: false, pid: null });
});
