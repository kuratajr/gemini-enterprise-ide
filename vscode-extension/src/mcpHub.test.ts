import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { McpHubLeader, validateGitIdentifier, type McpHubStatus } from './mcpHub.ts';
import { McpAggregator, loadMergedMcpServerConfigs, sanitizeServerName } from './mcpAggregator.ts';
import {
  buildWindowsAutoSnapScript,
  clampChatSplitRatio,
  encodePowerShellCommand,
} from './helpers.ts';

function isIpv6LoopbackAvailable(): Promise<boolean> {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => {
      try {
        probe.close();
      } catch {
        // ignore
      }
      resolve(false);
    });
    probe.listen({ host: '::1', port: 0, ipv6Only: true }, () => {
      probe.close(() => resolve(true));
    });
  });
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface SseClient {
  endpoint: string;
  request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  notify: (method: string, params?: Record<string, unknown>) => Promise<void>;
  close: () => void;
}

async function connectSseClient(port: number, hostname = '127.0.0.1'): Promise<SseClient> {
  const urlHost = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname,
        port,
        path: '/sse',
        headers: { Accept: 'text/event-stream' },
      },
      res => {
        if (res.statusCode !== 200) {
          reject(new Error(`GET /sse returned HTTP ${res.statusCode}`));
          return;
        }
        assert.equal(res.headers['access-control-allow-origin'], '*');
        assert.match(String(res.headers['content-type'] || ''), /text\/event-stream/i);

        let buffer = '';
        let endpointResolved = false;
        let endpointPath = '';
        let nextId = 1;
        const pending = new Map<
          number,
          {
            resolve: (val: Record<string, unknown>) => void;
            reject: (err: Error) => void;
          }
        >();

        const handleEventBlock = (block: string) => {
          const lines = block.split(/\r?\n/);
          let eventType = 'message';
          const dataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith('event:')) {
              eventType = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          const data = dataLines.join('\n');
          if (!data) return;

          if (eventType === 'endpoint' && !endpointResolved) {
            endpointResolved = true;
            endpointPath = data;
            resolve({
              endpoint: endpointPath,
              request: async (method: string, params: Record<string, unknown> = {}) => {
                const id = nextId++;
                const waitPromise = new Promise<Record<string, unknown>>((resP, rejP) => {
                  const timer = setTimeout(() => {
                    pending.delete(id);
                    rejP(new Error(`Timeout waiting for SSE response to ${method} (id=${id})`));
                  }, 10000);
                  pending.set(id, {
                    resolve: val => {
                      clearTimeout(timer);
                      resP(val);
                    },
                    reject: err => {
                      clearTimeout(timer);
                      rejP(err);
                    },
                  });
                });

                const postRes = await fetch(`http://${urlHost}:${port}${endpointPath}`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
                });
                if (!postRes.ok) {
                  const text = await postRes.text();
                  pending.delete(id);
                  throw new Error(`POST ${endpointPath} failed (${postRes.status}): ${text}`);
                }
                return waitPromise;
              },
              notify: async (method: string, params: Record<string, unknown> = {}) => {
                const postRes = await fetch(`http://${urlHost}:${port}${endpointPath}`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ jsonrpc: '2.0', method, params }),
                });
                if (!postRes.ok) {
                  const text = await postRes.text();
                  throw new Error(`POST notify ${method} failed (${postRes.status}): ${text}`);
                }
              },
              close: () => {
                req.destroy();
                res.destroy();
              },
            });
            return;
          }

          if (eventType === 'message') {
            const msg = JSON.parse(data) as {
              id?: number;
              result?: Record<string, unknown>;
              error?: { code: number; message: string };
            };
            if (msg.id !== undefined && pending.has(msg.id)) {
              const entry = pending.get(msg.id)!;
              pending.delete(msg.id);
              if (msg.error) {
                entry.reject(new Error(`JSON-RPC ${msg.error.code}: ${msg.error.message}`));
              } else {
                entry.resolve(msg.result ?? {});
              }
            }
          }
        };

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let sepIdx: number;
          while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            if (block.trim()) handleEventBlock(block);
          }
        });
      },
    );

    req.on('error', err => reject(err));
  });
}

test('SSE MCP Hub serves /health, /sse -> /message, all 10 tools, Bearer bridge, and path-jailed repo_write_file', async () => {
  const baseDir = makeTempDir('mcp-hub-e2e-');
  const workspaceDir = path.join(baseDir, 'workspace');
  const siblingEvilDir = path.join(baseDir, 'workspace-evil');
  const autoScanDir = path.join(baseDir, 'scan-root');
  const regDir = path.join(baseDir, 'registry');

  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(siblingEvilDir, { recursive: true });
  fs.mkdirSync(path.join(autoScanDir, 'extra-repo', '.git'), { recursive: true });
  fs.mkdirSync(regDir, { recursive: true });

  const realWorkspaceDir = fs.realpathSync(workspaceDir);
  const realSiblingEvilDir = fs.realpathSync(siblingEvilDir);
  const realAutoScanDir = fs.realpathSync(autoScanDir);

  const sampleFile = path.join(realWorkspaceDir, 'index.ts');
  fs.writeFileSync(sampleFile, 'export const version = "0.2.0";\n', 'utf8');
  fs.writeFileSync(
    path.join(realAutoScanDir, 'extra-repo', 'readme.txt'),
    'hello from extra-repo\n',
    'utf8',
  );

  const token = 'hub-test-token-abcdef0123456789';
  const instanceId = 'vscode-win-1';

  // Mock Bearer-protected VS Code Bridge HTTP server
  const mockBridge = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : null;

      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            id: instanceId,
            pid: process.pid,
            folders: [{ name: path.basename(realWorkspaceDir), path: realWorkspaceDir }],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/state') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: instanceId,
            focused: true,
            folders: [{ name: path.basename(realWorkspaceDir), path: realWorkspaceDir }],
            activeEditor: {
              path: sampleFile,
              languageId: 'typescript',
              lineCount: 1,
              selection: {
                startLine: 1,
                endLine: 1,
                startCol: 1,
                endCol: 31,
                text: 'export const version = "0.2.0";',
              },
              contextSnippet: 'export const version = "0.2.0";',
            },
            openTabs: [sampleFile],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/apply-edit') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, applied: true, oldText: body?.oldText }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
  });

  await new Promise<void>(resolve => mockBridge.listen(0, '127.0.0.1', resolve));
  const bridgeAddr = mockBridge.address() as { port: number };

  const registryPath = path.join(regDir, 'registry.json');
  fs.writeFileSync(
    registryPath,
    JSON.stringify({
      version: 1,
      instances: {
        [instanceId]: {
          id: instanceId,
          pid: process.pid,
          port: bridgeAddr.port,
          token,
          folders: [{ name: path.basename(realWorkspaceDir), path: realWorkspaceDir }],
          activeFile: sampleFile,
          focused: true,
          updatedAt: Date.now(),
        },
      },
    }),
    'utf8',
  );

  const hub = new McpHubLeader({
    port: 0,
    registryPath,
    getAutoScanRoots: () => [realAutoScanDir],
    retryIntervalMs: 100,
  });

  let client: SseClient | null = null;

  try {
    const status = await hub.start();
    assert.equal(status.role, 'leader');
    assert.ok(status.port > 0);

    // Check OPTIONS CORS preflight
    const optRes = await fetch(`http://127.0.0.1:${status.port}/sse`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    // Check GET /health
    const healthRes = await fetch(`http://127.0.0.1:${status.port}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.version, '0.3.2');
    assert.equal(healthJson.role, 'leader');
    assert.equal(healthJson.builtInTools, 13);
    assert.equal(healthJson.aggregatedTools, 0);
    assert.equal(healthJson.tools, 13);
    assert.deepEqual(healthJson.extraServers, []);

    // Unknown sessionId returns 404
    const badMsgRes = await fetch(`http://127.0.0.1:${status.port}/message?sessionId=does-not-exist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }),
    });
    assert.equal(badMsgRes.status, 404);

    // Connect real SSE client
    client = await connectSseClient(status.port);
    assert.match(client.endpoint, /^\/message\?sessionId=/);

    // 1. initialize
    const initRes = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'hub-test-client', version: '1.0.0' },
    });
    assert.equal((initRes.serverInfo as { name: string }).name, 'gemini-enterprise-ide');
    await client.notify('notifications/initialized');

    // 2. resources/list
    const resourcesRes = await client.request('resources/list');
    assert.deepEqual(resourcesRes.resources, []);

    // 3. tools/list -> all 13 built-in tools
    const listRes = await client.request('tools/list');
    const toolNames = (listRes.tools as Array<{ name: string }>).map(t => t.name).sort();
    assert.deepEqual(toolNames, [
      'repo_list_files',
      'repo_read_file',
      'repo_run_command',
      'repo_search_text',
      'repo_worktree_manage',
      'repo_write_file',
      'swarm_dispatch_cli',
      'vscode_apply_edit',
      'vscode_get_active_selection',
      'vscode_get_diagnostics',
      'vscode_get_open_tabs',
      'vscode_list_workspaces',
      'vscode_open_file',
    ]);

    // 4. vscode_list_workspaces (never exposes token)
    const wsCall = await client.request('tools/call', {
      name: 'vscode_list_workspaces',
      arguments: {},
    });
    assert.ok(!wsCall.isError);
    const wsData = JSON.parse((wsCall.content as Array<{ text: string }>)[0].text) as {
      liveInstances: Array<Record<string, unknown>>;
      autoDiscoveredRepos: Array<{ name: string }>;
    };
    assert.equal(wsData.liveInstances.length, 1);
    assert.equal(wsData.liveInstances[0].id, instanceId);
    assert.equal('token' in wsData.liveInstances[0], false);
    assert.ok(wsData.autoDiscoveredRepos.some(r => r.name === 'extra-repo'));

    // 5. vscode_get_active_selection
    const selCall = await client.request('tools/call', {
      name: 'vscode_get_active_selection',
      arguments: {},
    });
    assert.ok(!selCall.isError);
    const selData = JSON.parse((selCall.content as Array<{ text: string }>)[0].text) as {
      activeEditor: { languageId: string; selection: { text: string } };
    };
    assert.equal(selData.activeEditor.languageId, 'typescript');
    assert.equal(selData.activeEditor.selection.text, 'export const version = "0.2.0";');

    // 6. vscode_apply_edit with folder-name workspaceId + conflict rejection
    const editCall = await client.request('tools/call', {
      name: 'vscode_apply_edit',
      arguments: {
        path: 'index.ts',
        oldText: '0.2.0',
        newText: '0.2.1',
        workspaceId: path.basename(realWorkspaceDir).toUpperCase(),
      },
    });
    assert.ok(!editCall.isError);
    const conflictEdit = await client.request('tools/call', {
      name: 'vscode_apply_edit',
      arguments: {
        path: 'index.ts',
        oldText: '0.2.0',
        startLine: 1,
        endLine: 1,
        newText: '0.2.1',
      },
    });
    assert.equal(conflictEdit.isError, true);

    // 7. repo_write_file creates nested file inside allowed root
    const writeCall = await client.request('tools/call', {
      name: 'repo_write_file',
      arguments: {
        path: path.join('nested', 'created.txt'),
        content: 'line one\nsecret-needle-42\n',
      },
    });
    assert.ok(!writeCall.isError);
    const writeData = JSON.parse((writeCall.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      path: string;
    };
    assert.equal(writeData.ok, true);
    assert.equal(fs.readFileSync(writeData.path, 'utf8'), 'line one\nsecret-needle-42\n');

    // 8. repo_write_file rejects traversal ../evil.txt and sibling-prefix root-evil
    const traversalWrite = await client.request('tools/call', {
      name: 'repo_write_file',
      arguments: {
        path: path.join('..', 'evil.txt'),
        content: 'nope',
      },
    });
    assert.equal(traversalWrite.isError, true);
    assert.match((traversalWrite.content as Array<{ text: string }>)[0].text, /Access denied/);

    const siblingWrite = await client.request('tools/call', {
      name: 'repo_write_file',
      arguments: {
        path: path.join(realSiblingEvilDir, 'escape.txt'),
        content: 'nope',
      },
    });
    assert.equal(siblingWrite.isError, true);
    assert.match((siblingWrite.content as Array<{ text: string }>)[0].text, /Access denied/);
    assert.equal(fs.existsSync(path.join(realSiblingEvilDir, 'escape.txt')), false);

    // 9. repo_read_file reads created file
    const readCall = await client.request('tools/call', {
      name: 'repo_read_file',
      arguments: { path: path.join('nested', 'created.txt'), startLine: 1, endLine: 2 },
    });
    assert.ok(!readCall.isError);
    const readData = JSON.parse((readCall.content as Array<{ text: string }>)[0].text) as {
      content: string;
    };
    assert.equal(readData.content, 'line one\nsecret-needle-42');

    // 10. repo_search_text finds needle
    const searchCall = await client.request('tools/call', {
      name: 'repo_search_text',
      arguments: { query: 'SECRET-NEEDLE-42' },
    });
    assert.ok(!searchCall.isError);
    const searchData = JSON.parse((searchCall.content as Array<{ text: string }>)[0].text) as {
      matchCount: number;
      matches: Array<{ path: string; line: number }>;
    };
    assert.equal(searchData.matchCount, 1);
    assert.equal(searchData.matches[0].path, 'nested/created.txt');
    assert.equal(searchData.matches[0].line, 2);
  } finally {
    client?.close();
    await hub.stop();
    await new Promise<void>(resolve => mockBridge.close(() => resolve()));
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('multi-window leader election: hub2 starts standby and promotes when hub1 stops', async () => {
  const hub1 = new McpHubLeader({
    port: 0,
    getAutoScanRoots: () => [],
    retryIntervalMs: 80,
  });

  let hub2: McpHubLeader | null = null;

  try {
    const s1 = await hub1.start();
    assert.equal(s1.role, 'leader');
    const port = s1.port;
    assert.ok(port > 0);

    const hub2Transitions: McpHubStatus['role'][] = [];
    hub2 = new McpHubLeader({
      port,
      getAutoScanRoots: () => [],
      retryIntervalMs: 80,
      onStateChange: st => hub2Transitions.push(st.role),
    });

    const s2 = await hub2.start();
    assert.equal(s2.role, 'standby');
    assert.equal(s2.port, port);
    assert.equal(s2.lastError, null);

    // Stop hub1 -> port is released -> hub2 automatically promotes to leader
    await hub1.stop();
    assert.equal(hub1.getStatus().role, 'stopped');

    const deadline = Date.now() + 3000;
    while (hub2.getStatus().role !== 'leader' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }

    assert.equal(hub2.getStatus().role, 'leader');
    assert.ok(hub2Transitions.includes('standby'));
    assert.ok(hub2Transitions.includes('leader'));

    // Verify hub2 answers GET /health on the same port (IPv4 and localhost)
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; role: string; port: number; tools: number };
    assert.equal(health.ok, true);
    assert.equal(health.role, 'leader');
    assert.equal(health.port, port);
    assert.equal(health.tools, 13);

    const localhostHealthRes = await fetch(`http://localhost:${port}/health`);
    assert.equal(localhostHealthRes.status, 200);
    const localhostHealth = (await localhostHealthRes.json()) as { ok: boolean; role: string; port: number; tools: number };
    assert.equal(localhostHealth.ok, true);
    assert.equal(localhostHealth.role, 'leader');
    assert.equal(localhostHealth.port, port);
    assert.equal(localhostHealth.tools, 13);
  } finally {
    await hub1.stop();
    if (hub2) await hub2.stop();
  }
});

test('dual-stack loopback: /health and /sse work on 127.0.0.1, localhost, and [::1]', async () => {
  const ipv6Available = await isIpv6LoopbackAvailable();
  const hub = new McpHubLeader({
    port: 0,
    getAutoScanRoots: () => [],
    retryIntervalMs: 100,
  });

  let localhostClient: SseClient | null = null;
  let ipv6Client: SseClient | null = null;

  try {
    const status = await hub.start();
    assert.equal(status.role, 'leader');
    const port = status.port;
    assert.ok(port > 0);

    const checkHealth = async (url: string) => {
      const res = await fetch(url);
      assert.equal(res.status, 200, `GET ${url} should return 200`);
      const body = (await res.json()) as { ok: boolean; version: string; role: string; port: number; tools: number };
      assert.equal(body.ok, true);
      assert.equal(body.version, '0.3.2');
      assert.equal(body.role, 'leader');
      assert.equal(body.port, port);
      assert.equal(body.tools, 13);
    };

    await checkHealth(`http://127.0.0.1:${port}/health`);
    await checkHealth(`http://localhost:${port}/health`);
    if (ipv6Available) {
      await checkHealth(`http://[::1]:${port}/health`);
    }

    // Verify GET http://localhost:${port}/sse opens cleanly and serves MCP initialize
    localhostClient = await connectSseClient(port, 'localhost');
    assert.match(localhostClient.endpoint, /^\/message\?sessionId=/);
    const localhostInit = await localhostClient.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'dual-stack-localhost-client', version: '1.0.0' },
    });
    assert.equal((localhostInit.serverInfo as { name: string; version: string }).name, 'gemini-enterprise-ide');
    assert.equal((localhostInit.serverInfo as { name: string; version: string }).version, '0.3.2');
    localhostClient.close();
    localhostClient = null;

    if (ipv6Available) {
      ipv6Client = await connectSseClient(port, '::1');
      assert.match(ipv6Client.endpoint, /^\/message\?sessionId=/);
      const ipv6Init = await ipv6Client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'dual-stack-ipv6-client', version: '1.0.0' },
      });
      assert.equal((ipv6Init.serverInfo as { name: string; version: string }).name, 'gemini-enterprise-ide');
      assert.equal((ipv6Init.serverInfo as { name: string; version: string }).version, '0.3.2');
      ipv6Client.close();
      ipv6Client = null;
    }
  } finally {
    if (localhostClient) localhostClient.close();
    if (ipv6Client) ipv6Client.close();
    await hub.stop();
  }
});

test('CORS preflight reflects mcp-protocol-version and allows Private Network Access', async () => {
  const hub = new McpHubLeader({
    port: 0,
    getAutoScanRoots: () => [],
    retryIntervalMs: 100,
  });

  try {
    const status = await hub.start();
    assert.equal(status.role, 'leader');
    const port = status.port;

    const preflightRes = await fetch(`http://127.0.0.1:${port}/message?sessionId=test`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'chrome-extension://abcdef',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, mcp-protocol-version',
        'Access-Control-Request-Private-Network': 'true',
      },
    });

    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(preflightRes.headers.get('access-control-allow-private-network'), 'true');
    assert.match(preflightRes.headers.get('access-control-allow-methods') || '', /\bPOST\b/);
    assert.match(preflightRes.headers.get('access-control-allow-methods') || '', /\bDELETE\b/);
    assert.match(
      (preflightRes.headers.get('access-control-allow-headers') || '').toLowerCase(),
      /mcp-protocol-version/,
    );
    assert.match(
      (preflightRes.headers.get('access-control-expose-headers') || '').toLowerCase(),
      /mcp-session-id/,
    );
    assert.match(
      (preflightRes.headers.get('access-control-expose-headers') || '').toLowerCase(),
      /mcp-protocol-version/,
    );

    // Without Access-Control-Request-Headers, fallback list still includes mcp-protocol-version
    const defaultPreflight = await fetch(`http://127.0.0.1:${port}/message?sessionId=test`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'chrome-extension://abcdef',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(defaultPreflight.status, 204);
    assert.match(
      (defaultPreflight.headers.get('access-control-allow-headers') || '').toLowerCase(),
      /mcp-protocol-version/,
    );
    assert.match(
      (defaultPreflight.headers.get('access-control-allow-headers') || '').toLowerCase(),
      /mcp-session-id/,
    );
  } finally {
    await hub.stop();
  }
});

test('buildWindowsAutoSnapScript produces pure ASCII PS 5.1, excludes tabbed browsers, and pulses z-order', () => {
  assert.equal(clampChatSplitRatio(undefined), 0.35);
  assert.equal(clampChatSplitRatio(Number.NaN), 0.35);
  assert.equal(clampChatSplitRatio(0.1), 0.25);
  assert.equal(clampChatSplitRatio(0.9), 0.55);
  assert.equal(clampChatSplitRatio(0.4), 0.4);

  const maliciousHint = "my-repo'; Start-Process calc.exe; # $(whoami) `id`";
  const script = buildWindowsAutoSnapScript(0.35, maliciousHint);

  // Pure ASCII check
  assert.equal(/[^\x00-\x7F]/.test(script), false);
  // Security: workspaceHint must NEVER appear in the generated PowerShell source
  assert.equal(script.includes(maliciousHint), false);
  assert.equal(script.includes('calc.exe'), false);
  assert.match(script, /\$env:GEMINI_IDE_SNAP_HINT/);
  assert.match(script, /\$chatRatio = 0\.3500/);

  // Snap-only: PowerShell does NOT launch browsers anymore
  assert.equal(script.includes('GEMINI_IDE_LAUNCH_IF_MISSING'), false);

  // Excludes tabbed Edge/Chrome windows & strips zero-width space (\u200B)
  assert.match(script, /Microsoft Edge/);
  assert.match(script, /Google Chrome/);
  assert.match(script, /- Edge/);
  assert.match(script, /\\u200B/);
  assert.match(script, /Gemini Enterprise/);
  assert.match(script, /business\.gemini\.google/);

  // Pulses HWND_TOPMOST -> HWND_NOTOPMOST to defeat Windows Foreground Lock
  assert.match(script, /HWND_TOPMOST/);
  assert.match(script, /HWND_NOTOPMOST/);
  assert.match(script, /SWP_NOMOVE \| SWP_NOSIZE \| SWP_SHOWWINDOW/);

  // Ratio clamping embedded properly
  assert.match(buildWindowsAutoSnapScript(0.1, 'a'), /\$chatRatio = 0\.2500/);
  assert.match(buildWindowsAutoSnapScript(0.9, 'a'), /\$chatRatio = 0\.5500/);

  // UTF-16LE base64 encoding round-trips cleanly
  const encoded = encodePowerShellCommand(script);
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), script);
});

test('McpAggregator connects local stdio mock server, namespaces mock.ping, isolates faults, and reports in /health', async () => {
  const tempDir = makeTempDir('mcp-aggregator-test-');
  const mockServerScript = path.join(tempDir, 'mock-stdio-mcp.mjs');
  const configFile = path.join(tempDir, 'mcp-servers.json');

  fs.writeFileSync(
    mockServerScript,
    [
      "import readline from 'node:readline';",
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      "const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const req = JSON.parse(line);',
      "  if (req.method === 'initialize') {",
      "    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: req.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-stdio', version: '1.0.0' } } });",
      "  } else if (req.method === 'tools/list') {",
      "    send({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'ping', description: 'Return pong', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } }] } });",
      "  } else if (req.method === 'tools/call') {",
      "    const message = req.params?.arguments?.message ?? '';",
      "    send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify({ pong: message }) }] } });",
      '  } else if (req.id !== undefined) {',
      "    send({ jsonrpc: '2.0', id: req.id, result: {} });",
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );

  // Verify config merge & server name sanitization
  assert.equal(sanitizeServerName('my-server! 01'), 'my-server_01');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      mcpServers: {
        mock: { command: process.execPath, args: [mockServerScript] },
        broken_url: { type: 'http', url: 'file:///etc/passwd' },
      },
    }),
    'utf8',
  );
  const merged = loadMergedMcpServerConfigs({}, configFile);
  assert.ok('mock' in merged);
  assert.ok('broken_url' in merged);

  const hub = new McpHubLeader({
    port: 0,
    getAutoScanRoots: () => [],
    getExtraMcpServers: () => ({}),
    getExtraMcpConfigPath: () => configFile,
    retryIntervalMs: 100,
  });

  let client: SseClient | null = null;

  try {
    const st = await hub.start();
    assert.equal(st.role, 'leader');

    // Verify GET /health reports both connected mock server and isolated fault on broken_url
    const healthRes = await fetch(`http://127.0.0.1:${st.port}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      version: string;
      builtInTools: number;
      aggregatedTools: number;
      tools: number;
      extraServers: Array<{ name: string; transport: string; status: string; toolCount: number; lastError: string | null }>;
    };
    assert.equal(health.ok, true);
    assert.equal(health.version, '0.3.2');
    assert.equal(health.builtInTools, 13);
    assert.equal(health.aggregatedTools, 1);
    assert.equal(health.tools, 14);

    const mockStatus = health.extraServers.find(s => s.name === 'mock');
    assert.ok(mockStatus);
    assert.equal(mockStatus.transport, 'stdio');
    assert.equal(mockStatus.status, 'connected');
    assert.equal(mockStatus.toolCount, 1);
    assert.equal(mockStatus.lastError, null);

    const brokenStatus = health.extraServers.find(s => s.name === 'broken_url');
    assert.ok(brokenStatus);
    assert.equal(brokenStatus.status, 'error');
    assert.match(brokenStatus.lastError || '', /protocol/i);

    // Connect SSE client -> verify mock.ping in tools/list and routes cleanly in tools/call
    client = await connectSseClient(st.port);
    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'agg-test', version: '1.0.0' },
    });
    await client.notify('notifications/initialized');

    const toolsRes = await client.request('tools/list');
    const names = (toolsRes.tools as Array<{ name: string }>).map(t => t.name);
    assert.ok(names.includes('mock.ping'), 'mock.ping should be listed in aggregated tools/list');

    const pingCall = await client.request('tools/call', {
      name: 'mock.ping',
      arguments: { message: 'hello-v030' },
    });
    assert.ok(!pingCall.isError);
    const payload = JSON.parse((pingCall.content as Array<{ text: string }>)[0].text) as { pong: string };
    assert.equal(payload.pong, 'hello-v030');

    // Regression (#140): errored server retries cleanly on syncConfig even with identical config fingerprint
    const delayedScript = path.join(tempDir, 'delayed-stdio-mcp.mjs');
    const retryAgg = new McpAggregator({ connectTimeoutMs: 3000 });
    try {
      const retryCfg = { delayed: { command: process.execPath, args: [delayedScript] } };
      await retryAgg.syncConfig(retryCfg);
      assert.equal(retryAgg.getServerStatuses()[0]?.status, 'error');

      // Now materialize the script and call syncConfig again with the exact same config
      fs.copyFileSync(mockServerScript, delayedScript);
      await retryAgg.syncConfig(retryCfg);
      const afterRetry = retryAgg.getServerStatuses()[0];
      assert.equal(afterRetry?.status, 'connected');
      assert.equal(afterRetry?.toolCount, 1);
      assert.equal(afterRetry?.lastError, null);
    } finally {
      await retryAgg.stopAll();
    }
  } finally {
    if (client) client.close();
    await hub.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('repo_worktree_manage validates git identifiers and manages isolated .worktrees lifecycle', async () => {
  // Direct pure validator checks
  assert.throws(() => validateGitIdentifier('../evil', 'branchName'), /disallowed|only/i);
  assert.throws(() => validateGitIdentifier('-flag', 'branchName'), /disallowed/i);
  assert.throws(() => validateGitIdentifier('foo..bar', 'dirName'), /disallowed/i);
  assert.throws(() => validateGitIdentifier('bad name;rm', 'dirName'), /only/i);
  assert.equal(validateGitIdentifier('feat/agent-1', 'branchName'), 'feat/agent-1');

  const tempDir = makeTempDir('mcp-worktree-test-');
  const repoDir = path.join(tempDir, 'sample-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const realRepoDir = fs.realpathSync(repoDir);

  // Initialize tiny real git repo with 1 commit
  childProcess.execFileSync('git', ['init'], { cwd: realRepoDir, stdio: 'ignore' });
  childProcess.execFileSync('git', ['config', 'user.email', 'test@example.local'], { cwd: realRepoDir, stdio: 'ignore' });
  childProcess.execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: realRepoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(realRepoDir, 'README.md'), 'hello\n', 'utf8');
  childProcess.execFileSync('git', ['add', 'README.md'], { cwd: realRepoDir, stdio: 'ignore' });
  childProcess.execFileSync('git', ['commit', '-m', 'init'], { cwd: realRepoDir, stdio: 'ignore' });

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(tempDir, 'empty-registry.json'),
    getAutoScanRoots: () => [tempDir],
    retryIntervalMs: 100,
  });

  let client: SseClient | null = null;

  try {
    const st = await hub.start();
    client = await connectSseClient(st.port);
    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'wt-test', version: '1.0.0' },
    });
    await client.notify('notifications/initialized');

    // Reject malicious branchName & dirName via MCP tool
    const badBranch = await client.request('tools/call', {
      name: 'repo_worktree_manage',
      arguments: { action: 'create', repoPath: realRepoDir, branchName: '../escape' },
    });
    assert.equal(badBranch.isError, true);

    const badFlag = await client.request('tools/call', {
      name: 'repo_worktree_manage',
      arguments: { action: 'create', repoPath: realRepoDir, branchName: '-c' },
    });
    assert.equal(badFlag.isError, true);

    const badDir = await client.request('tools/call', {
      name: 'repo_worktree_manage',
      arguments: { action: 'remove', repoPath: realRepoDir, dirName: '../outside' },
    });
    assert.equal(badDir.isError, true);

    // Create isolated worktree under <repo>/.worktrees/worker-a
    const createRes = await client.request('tools/call', {
      name: 'repo_worktree_manage',
      arguments: {
        action: 'create',
        repoPath: realRepoDir,
        branchName: 'feat/worker-a',
        dirName: 'worker-a',
      },
    });
    assert.ok(!createRes.isError);
    const created = JSON.parse((createRes.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      worktreePath: string;
    };
    assert.equal(created.ok, true);
    assert.ok(fs.existsSync(path.join(realRepoDir, '.worktrees', 'worker-a', 'README.md')));

    // List worktrees -> 2 entries
    const listRes = await client.request('tools/call', {
      name: 'repo_worktree_manage',
      arguments: { action: 'list', repoPath: realRepoDir },
    });
    assert.ok(!listRes.isError);
    const listed = JSON.parse((listRes.content as Array<{ text: string }>)[0].text) as {
      worktrees: Array<{ branch: string | null }>;
    };
    assert.equal(listed.worktrees.length, 2);
    assert.ok(listed.worktrees.some(w => w.branch === 'feat/worker-a'));

    // Remove worktree cleanly
    const removeRes = await client.request('tools/call', {
      name: 'repo_worktree_manage',
      arguments: { action: 'remove', repoPath: realRepoDir, dirName: 'worker-a' },
    });
    assert.ok(!removeRes.isError);
    assert.equal(fs.existsSync(path.join(realRepoDir, '.worktrees', 'worker-a')), false);
  } finally {
    if (client) client.close();
    await hub.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('opt-in guards: repo_run_command and swarm_dispatch_cli reject when disabled and run safely when enabled', async () => {
  const tempDir = makeTempDir('mcp-optin-test-');
  const workspaceDir = path.join(tempDir, 'ws');
  const outsideDir = path.join(tempDir, 'outside');
  fs.mkdirSync(path.join(workspaceDir, '.git'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const realWorkspaceDir = fs.realpathSync(workspaceDir);
  const realOutsideDir = fs.realpathSync(outsideDir);

  let shellEnabled = false;
  let cliEnabled = false;

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(tempDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realWorkspaceDir],
    isShellToolEnabled: () => shellEnabled,
    isCliWorkersEnabled: () => cliEnabled,
    retryIntervalMs: 100,
  });

  let client: SseClient | null = null;

  try {
    const st = await hub.start();
    client = await connectSseClient(st.port);
    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'optin-test', version: '1.0.0' },
    });
    await client.notify('notifications/initialized');

    // Disabled by default -> both reject with clear settings instructions
    const disabledShell = await client.request('tools/call', {
      name: 'repo_run_command',
      arguments: { command: process.execPath, args: ['-e', 'console.log(1)'], cwd: realWorkspaceDir },
    });
    assert.equal(disabledShell.isError, true);
    assert.match((disabledShell.content as Array<{ text: string }>)[0].text, /geminiIde\.enableShellTool/);

    const disabledCli = await client.request('tools/call', {
      name: 'swarm_dispatch_cli',
      arguments: { agent: 'claude', prompt: 'say hi', cwd: realWorkspaceDir },
    });
    assert.equal(disabledCli.isError, true);
    assert.match((disabledCli.content as Array<{ text: string }>)[0].text, /geminiIde\.enableCliWorkers/);

    // Enable shell tool -> executes cleanly inside path-jailed workspace
    shellEnabled = true;
    const enabledShell = await client.request('tools/call', {
      name: 'repo_run_command',
      arguments: {
        command: process.execPath,
        args: ['-e', 'console.log("ok-shell-v030")'],
        cwd: realWorkspaceDir,
      },
    });
    assert.ok(!enabledShell.isError);
    const shellOut = JSON.parse((enabledShell.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      exitCode: number;
      stdout: string;
    };
    assert.equal(shellOut.ok, true);
    assert.equal(shellOut.exitCode, 0);
    assert.equal(shellOut.stdout.trim(), 'ok-shell-v030');

    // Path jail still blocks cwd outside allowed roots
    const jailedShell = await client.request('tools/call', {
      name: 'repo_run_command',
      arguments: {
        command: process.execPath,
        args: ['-e', 'console.log(1)'],
        cwd: realOutsideDir,
      },
    });
    assert.equal(jailedShell.isError, true);

    // Enable CLI workers -> invalid agent name is still strictly rejected
    cliEnabled = true;
    const badAgent = await client.request('tools/call', {
      name: 'swarm_dispatch_cli',
      arguments: { agent: 'bash', prompt: 'whoami', cwd: realWorkspaceDir },
    });
    assert.equal(badAgent.isError, true);
    assert.match((badAgent.content as Array<{ text: string }>)[0].text, /claude.*codex.*agy/i);
  } finally {
    if (client) client.close();
    await hub.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('v0.3.2 perf: async repo_search_text pre-skips binary extensions, supports Vietnamese UTF-8, and busts registry cache on mtime change', async () => {
  const baseDir = makeTempDir('mcp-hub-perf-v032-');
  const wsA = path.join(baseDir, 'ws-a');
  const wsB = path.join(baseDir, 'ws-b');
  const regDir = path.join(baseDir, 'reg');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(regDir, { recursive: true });

  const realWsA = fs.realpathSync(wsA);
  const realWsB = fs.realpathSync(wsB);

  // Create binary-extension file containing the needle bytes (must be skipped without opening)
  fs.writeFileSync(path.join(realWsA, 'fake.png'), 'NEEDLE_SKIP_ME Quy Trình Nội Bộ\n', 'utf8');
  fs.writeFileSync(path.join(realWsA, 'doc.md'), 'Tài liệu Quy Trình Nội Bộ YKB\nHello MIXEDcase_Token\n', 'utf8');
  fs.writeFileSync(path.join(realWsB, 'b.txt'), 'from workspace B\n', 'utf8');

  const registryPath = path.join(regDir, 'instances.json');
  const writeReg = (folders: Array<{ name: string; path: string }>, updatedAt: number) => {
    fs.writeFileSync(
      registryPath,
      JSON.stringify({
        version: 1,
        instances: {
          'win-perf': {
            id: 'win-perf',
            pid: process.pid,
            port: 1,
            token: 'perf-tok',
            folders,
            activeFile: null,
            focused: true,
            updatedAt,
          },
        },
      }),
      'utf8',
    );
  };
  writeReg([{ name: 'ws-a', path: realWsA }], Date.now());

  const hub = new McpHubLeader({
    port: 0,
    registryPath,
    getAutoScanRoots: () => [],
    retryIntervalMs: 100,
  });

  let client: SseClient | null = null;
  try {
    const status = await hub.start();
    client = await connectSseClient(status.port);
    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'perf-test', version: '1.0.0' },
    });
    await client.notify('notifications/initialized');

    // 1. ASCII case-insensitive search finds doc.md and skips fake.png
    const asciiRes = await client.request('tools/call', {
      name: 'repo_search_text',
      arguments: { query: 'mixedcase_token' },
    });
    assert.ok(!asciiRes.isError);
    const asciiData = JSON.parse((asciiRes.content as Array<{ text: string }>)[0].text) as {
      searchedFiles: number;
      skippedLargeOrBinary: number;
      matchCount: number;
      matches: Array<{ path: string; line: number }>;
    };
    assert.equal(asciiData.searchedFiles, 1);
    assert.equal(asciiData.skippedLargeOrBinary, 1);
    assert.equal(asciiData.matchCount, 1);
    assert.equal(asciiData.matches[0].path, 'doc.md');
    assert.equal(asciiData.matches[0].line, 2);

    // 2. Vietnamese UTF-8 case-insensitive search works accurately
    const vnRes = await client.request('tools/call', {
      name: 'repo_search_text',
      arguments: { query: 'quy trình nội bộ' },
    });
    assert.ok(!vnRes.isError);
    const vnData = JSON.parse((vnRes.content as Array<{ text: string }>)[0].text) as {
      matchCount: number;
      matches: Array<{ path: string; line: number }>;
    };
    assert.equal(vnData.matchCount, 1);
    assert.equal(vnData.matches[0].path, 'doc.md');
    assert.equal(vnData.matches[0].line, 1);

    // 3. Before registry update, ws-b is denied
    const deniedBefore = await client.request('tools/call', {
      name: 'repo_read_file',
      arguments: { path: path.join(realWsB, 'b.txt') },
    });
    assert.equal(deniedBefore.isError, true);

    // 4. Update registry.json immediately (changes size + mtime) -> cache must bust immediately
    writeReg(
      [
        { name: 'ws-a', path: realWsA },
        { name: 'ws-b', path: realWsB },
      ],
      Date.now() + 1000,
    );

    const allowedAfter = await client.request('tools/call', {
      name: 'repo_read_file',
      arguments: { path: path.join(realWsB, 'b.txt') },
    });
    assert.ok(!allowedAfter.isError, `Expected registry cache bust on change: ${JSON.stringify(allowedAfter)}`);
    const bData = JSON.parse((allowedAfter.content as Array<{ text: string }>)[0].text) as { content: string };
    assert.equal(bData.content.trim(), 'from workspace B');
  } finally {
    if (client) client.close();
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
