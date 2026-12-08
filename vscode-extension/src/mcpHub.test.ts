import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpHubLeader, validateGitIdentifier, type McpHubStatus } from './mcpHub.ts';
import { addWorkspaceRoot, writeHubSharedConfig } from './hubConfigStore.ts';
import { McpAggregator, loadMergedMcpServerConfigs, sanitizeServerName } from './mcpAggregator.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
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
        assert.equal(res.headers['access-control-allow-origin'], undefined);
        assert.equal(res.headers['vary'], 'Origin');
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
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  let client: SseClient | null = null;

  try {
    const status = await hub.start();
    assert.equal(status.role, 'leader');
    assert.ok(status.port > 0);

    // Check OPTIONS CORS preflight (no Origin -> no wildcard ACAO, Vary: Origin set)
    const optRes = await fetch(`http://127.0.0.1:${status.port}/sse`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), null);
    assert.equal(optRes.headers.get('vary'), 'Origin');

    // Check GET /health
    const healthRes = await fetch(`http://127.0.0.1:${status.port}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.version, '0.11.0');
    assert.equal(healthJson.role, 'leader');
    assert.equal(healthJson.builtInTools, 40);
    assert.equal(healthJson.aggregatedTools, 0);
    assert.equal(healthJson.tools, 40);
    assert.equal(healthJson.platform, process.platform);
    assert.equal(healthJson.arch, process.arch);
    assert.equal(healthJson.hostMode, 'vscode');
    assert.equal(healthJson.activeEditor, 'vscode');
    assert.equal(healthJson.streamableHttp, true);
    assert.equal(healthJson.authRequired, false);
    assert.equal(healthJson.undoCount, 0);
    assert.ok(healthJson.security && typeof healthJson.security === 'object');
    assert.ok(healthJson.jobs && typeof healthJson.jobs === 'object');
    assert.ok(healthJson.terminals && typeof healthJson.terminals === 'object');
    assert.ok(healthJson.swarmAgents && typeof healthJson.swarmAgents === 'object');
    assert.ok(healthJson.fastCache && typeof healthJson.fastCache === 'object');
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

    // 3. tools/list -> all 40 built-in tools with MCP annotations
    const listRes = await client.request('tools/list');
    const listedTools = listRes.tools as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    const toolNames = listedTools.map(t => t.name).sort();
    assert.deepEqual(toolNames, [
      'editor_open_file',
      'exec_tool',
      'job_cancel',
      'job_list',
      'job_status',
      'job_submit',
      'job_wait',
      'project_diagnostics',
      'repo_delete',
      'repo_list_files',
      'repo_move',
      'repo_patch_file',
      'repo_read_file',
      'repo_read_files',
      'repo_read_image',
      'repo_run_command',
      'repo_search_text',
      'repo_stat',
      'repo_undo_edit',
      'repo_worktree_manage',
      'repo_write_file',
      'swarm_cli_cancel',
      'swarm_cli_logs',
      'swarm_cli_spawn',
      'swarm_cli_status',
      'swarm_cli_wait',
      'swarm_dispatch_cli',
      'swarm_worktree_merge',
      'terminal_close',
      'terminal_list',
      'terminal_open',
      'terminal_read_output',
      'terminal_run',
      'terminal_send_input',
      'vscode_apply_edit',
      'vscode_get_active_selection',
      'vscode_get_diagnostics',
      'vscode_get_open_tabs',
      'vscode_list_workspaces',
      'vscode_open_file',
    ]);
    for (const tool of listedTools) {
      assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name} missing readOnlyHint`);
    }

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
    persistSecurityState: false,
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
      persistSecurityState: false,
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
    assert.equal(health.tools, 40);

    const localhostHealthRes = await fetch(`http://localhost:${port}/health`);
    assert.equal(localhostHealthRes.status, 200);
    const localhostHealth = (await localhostHealthRes.json()) as { ok: boolean; role: string; port: number; tools: number };
    assert.equal(localhostHealth.ok, true);
    assert.equal(localhostHealth.role, 'leader');
    assert.equal(localhostHealth.port, port);
    assert.equal(localhostHealth.tools, 40);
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
    persistSecurityState: false,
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
      assert.equal(body.version, '0.11.0');
      assert.equal(body.role, 'leader');
      assert.equal(body.port, port);
      assert.equal(body.tools, 40);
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
    assert.equal((localhostInit.serverInfo as { name: string; version: string }).version, '0.11.0');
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
      assert.equal((ipv6Init.serverInfo as { name: string; version: string }).version, '0.11.0');
      ipv6Client.close();
      ipv6Client = null;
    }
  } finally {
    if (localhostClient) localhostClient.close();
    if (ipv6Client) ipv6Client.close();
    await hub.stop();
  }
});

test('CORS preflight reflects mcp-protocol-version and echoes extension Origin without wildcard', async () => {
  const hub = new McpHubLeader({
    port: 0,
    getAutoScanRoots: () => [],
    persistSecurityState: false,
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
    assert.equal(preflightRes.headers.get('access-control-allow-origin'), 'chrome-extension://abcdef');
    assert.equal(preflightRes.headers.get('vary'), 'Origin');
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
      "    send({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'ping', description: 'Return pong', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }, inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } }] } });",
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
    persistSecurityState: false,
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
    assert.equal(health.version, '0.11.0');
    assert.equal(health.builtInTools, 40);
    assert.equal(health.aggregatedTools, 1);
    assert.equal(health.tools, 41);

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
    const listedTools = toolsRes.tools as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    const mockPingTool = listedTools.find(t => t.name === 'mock.ping');
    assert.ok(mockPingTool, 'mock.ping should be listed in aggregated tools/list');
    assert.equal(mockPingTool.annotations?.readOnlyHint, true);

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
    persistSecurityState: false,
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
    persistSecurityState: false,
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
    persistSecurityState: false,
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
      engine?: string;
      searchedFiles: number;
      skippedLargeOrBinary: number;
      matchCount: number;
      matches: Array<{ path: string; line: number }>;
    };
    assert.equal(asciiData.searchedFiles, 1);
    if (asciiData.engine !== 'ripgrep') {
      assert.equal(asciiData.skippedLargeOrBinary, 1);
    }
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


test('v0.4.0 Streamable HTTP POST /mcp & DELETE /mcp E2E (SDK Client + batch + SSE + 202/405)', async () => {
  const baseDir = makeTempDir('mcp-streamable-v040-');
  const wsDir = path.join(baseDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);
  fs.writeFileSync(path.join(realWsDir, 'hello.txt'), 'streamable-ok\n', 'utf8');

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realWsDir],
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  let sdkClient: Client | null = null;
  let sdkTransport: StreamableHTTPClientTransport | null = null;

  try {
    const st = await hub.start();
    const mcpUrl = new URL(`http://127.0.0.1:${st.port}/mcp`);

    // 1. Official @modelcontextprotocol/sdk Client + StreamableHTTPClientTransport roundtrip
    sdkTransport = new StreamableHTTPClientTransport(mcpUrl);
    sdkClient = new Client(
      { name: 'v040-sdk-streamable-test', version: '0.4.0' },
      { capabilities: {} },
    );
    await sdkClient.connect(sdkTransport);

    assert.ok(sdkTransport.sessionId, 'StreamableHTTPClientTransport should receive Mcp-Session-Id');
    const listed = await sdkClient.listTools();
    assert.equal(listed.tools.length, 40);
    const statTool = listed.tools.find(t => t.name === 'repo_stat');
    assert.equal(statTool?.annotations?.readOnlyHint, true);

    const readRes = await sdkClient.callTool({
      name: 'repo_read_file',
      arguments: { path: 'hello.txt' },
    });
    assert.ok(!readRes.isError);
    const readJson = JSON.parse((readRes.content as Array<{ text: string }>)[0].text) as {
      content: string;
    };
    assert.equal(readJson.content.trim(), 'streamable-ok');

    // Explicit DELETE /mcp via SDK terminateSession() -> 204 & session cleared
    await sdkTransport.terminateSession();
    assert.equal(sdkTransport.sessionId, undefined);
    await sdkClient.close();
    sdkClient = null;
    sdkTransport = null;

    // 2. Notification-only POST returns HTTP 202 empty body
    const notifRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);
    assert.equal(await notifRes.text(), '');

    // 3. JSON-RPC batch over POST /mcp
    const batchRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 'b1', method: 'ping' },
        { jsonrpc: '2.0', id: 'b2', method: 'resources/list' },
      ]),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = (await batchRes.json()) as Array<{ id: string; result?: unknown }>;
    assert.equal(batchJson.length, 2);
    assert.equal(batchJson[0].id, 'b1');
    assert.equal(batchJson[1].id, 'b2');

    // 4. Accept: text/event-stream (without application/json) frames response as SSE
    const sseFrameRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'ping' }),
    });
    assert.equal(sseFrameRes.status, 200);
    assert.match(sseFrameRes.headers.get('content-type') || '', /text\/event-stream/i);
    const sseText = await sseFrameRes.text();
    assert.match(sseText, /^event: message\ndata: /m);
    assert.ok(sseText.includes('"id":77'));

    // 5. GET /mcp returns 405 Method Not Allowed with Allow header
    const getRes = await fetch(mcpUrl, { method: 'GET', headers: { Accept: 'text/event-stream' } });
    assert.equal(getRes.status, 405);
    assert.match(getRes.headers.get('allow') || '', /POST/);

    // 6. Oversized body triggers bounded JSON body 413 check -> invalid JSON returns 400
    const badJsonRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(badJsonRes.status, 400);
  } finally {
    if (sdkClient) await sdkClient.close().catch(() => undefined);
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.4.0 5-Layer HTTP Security: Host guard, Origin CSRF 403, /v1/pair, Bearer auth 401 -> 200, /v1/bridge/info', async () => {
  const baseDir = makeTempDir('mcp-sec-http-v040-');
  const wsDir = path.join(baseDir, 'ws');
  const stateDir = path.join(baseDir, 'sec-state');
  fs.mkdirSync(wsDir, { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realWsDir],
    requireBearerAuth: true,
    securityStateDir: stateDir,
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  try {
    const st = await hub.start();
    const base = `http://127.0.0.1:${st.port}`;

    // 1. Web Origin CSRF (https://evil.example and null) blocked with 403
    const evilOriginRes = await fetch(`${base}/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOriginRes.status, 403);
    const nullOriginRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Origin: 'null', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(nullOriginRes.status, 403);

    // 2. Non-loopback Host header (DNS rebinding) rejected with 403
    const badHostRes = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: st.port,
          path: '/health',
          method: 'GET',
          headers: { Host: 'attacker.example:3006' },
        },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', c => chunks.push(c as Buffer));
          res.on('end', () =>
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostRes.statusCode, 403);

    // 3. Unauthenticated /v1/bridge/info, /mcp, and /sse return 401 when requireBearerAuth=true
    const unauthInfo = await fetch(`${base}/v1/bridge/info`);
    assert.equal(unauthInfo.status, 401);
    assert.match(unauthInfo.headers.get('www-authenticate') || '', /Bearer/i);

    const unauthMcp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauthMcp.status, 401);

    const unauthSse = await fetch(`${base}/sse`);
    assert.equal(unauthSse.status, 401);

    // 4. GET /v1/pair refuses non-extension callers (403) and grants token to chrome-extension:// Origin (200)
    const pairNoOrigin = await fetch(`${base}/v1/pair`);
    assert.equal(pairNoOrigin.status, 403);

    const extOrigin = 'chrome-extension://testpairabcdef12345';
    const pairExt = await fetch(`${base}/v1/pair`, {
      headers: { Origin: extOrigin },
    });
    assert.equal(pairExt.status, 200);
    assert.equal(pairExt.headers.get('access-control-allow-origin'), extOrigin);
    const pairJson = (await pairExt.json()) as {
      ok: boolean;
      token: string;
      version: string;
      port: number;
      authRequired: boolean;
    };
    assert.equal(pairJson.ok, true);
    assert.match(pairJson.token, /^[0-9a-f]{64}$/);
    assert.equal(pairJson.version, '0.11.0');
    assert.equal(pairJson.port, st.port);
    assert.equal(pairJson.authRequired, true);

    // 5. Authenticated GET /v1/bridge/info returns 40 tools with readOnly/destructive/annotations + security counters
    const infoRes = await fetch(`${base}/v1/bridge/info`, {
      headers: { Origin: extOrigin, Authorization: `Bearer ${pairJson.token}` },
    });
    assert.equal(infoRes.status, 200);
    const infoJson = (await infoRes.json()) as {
      ok: boolean;
      version?: string;
      platform?: string;
      arch?: string;
      hostMode?: string;
      activeEditor?: string;
      builtInTools?: number;
      toolCount: number;
      tools: Array<{ name: string; readOnly?: boolean; destructive?: boolean }>;
      security: { blockedOrigins: number; blockedAuth: number };
    };
    assert.equal(infoJson.ok, true);
    assert.equal(infoJson.version, '0.11.0');
    assert.equal(infoJson.platform, process.platform);
    assert.equal(infoJson.arch, process.arch);
    assert.equal(infoJson.hostMode, 'vscode');
    assert.equal(infoJson.activeEditor, 'vscode');
    assert.equal(infoJson.builtInTools, 40);
    assert.equal(infoJson.toolCount, 40);
    const readTool = infoJson.tools.find(t => t.name === 'repo_read_file');
    const delTool = infoJson.tools.find(t => t.name === 'repo_delete');
    assert.equal(readTool?.readOnly, true);
    assert.equal(delTool?.readOnly, false);
    assert.equal(delTool?.destructive, true);
    assert.ok(infoJson.security.blockedOrigins >= 3);
    assert.ok(infoJson.security.blockedAuth >= 4);

    // 6. Wrong Bearer token returns 401 and authenticated POST /mcp succeeds with 200
    const badBearer = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token-0000',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(badBearer.status, 401);

    const okMcp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        Origin: extOrigin,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pairJson.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    assert.equal(okMcp.status, 200);
    assert.equal(okMcp.headers.get('access-control-allow-origin'), extOrigin);
  } finally {
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.4.0 File security: .env/sensitive gate, always-blocked writes, hardlink block, and Layer 4 secret redaction', async () => {
  const baseDir = makeTempDir('mcp-filesec-v040-');
  const wsDir = path.join(baseDir, 'ws');
  const outsideDir = path.join(baseDir, 'outside');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);
  const realOutsideDir = fs.realpathSync(outsideDir);

  fs.writeFileSync(path.join(realWsDir, '.env'), 'DB_PASSWORD=supersecret_123\n', 'utf8');
  fs.writeFileSync(path.join(realWsDir, 'normal.txt'), 'safe content\n', 'utf8');
  fs.writeFileSync(
    path.join(realWsDir, 'leaks.txt'),
    [
      'GITHUB=ghp_1234567890abcdefghij123456',
      'GCP=AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namWX5123',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAtestprivatekeybody',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n'),
    'utf8',
  );

  // Create a hardlinked file inside workspace pointing to an outside secret (does not require admin on NTFS)
  const outsideSecret = path.join(realOutsideDir, 'outside-secret.txt');
  const hardlinkInside = path.join(realWsDir, 'hardlinked.txt');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_DATA\n', 'utf8');
  fs.linkSync(outsideSecret, hardlinkInside);

  let allowSensitive = false;
  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realWsDir],
    isSensitiveReadAllowed: () => allowSensitive,
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  let client: Client | null = null;
  try {
    const st = await hub.start();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${st.port}/mcp`));
    client = new Client({ name: 'filesec-test', version: '0.4.0' }, { capabilities: {} });
    await client.connect(transport);

    // 1. Sensitive .env is hidden from repo_list_files and denied on repo_read_file by default
    const listRes1 = await client.callTool({ name: 'repo_list_files', arguments: {} });
    const listData1 = JSON.parse((listRes1.content as Array<{ text: string }>)[0].text) as {
      entries: Array<{ path: string }>;
    };
    assert.equal(listData1.entries.some(e => e.path === '.env'), false);

    const readEnvBlocked = await client.callTool({ name: 'repo_read_file', arguments: { path: '.env' } });
    assert.equal(readEnvBlocked.isError, true);
    assert.match((readEnvBlocked.content as Array<{ text: string }>)[0].text, /allowSensitiveRead|protected/i);

    // 2. Hardlinked file (nlink > 1) is blocked
    const readHardlink = await client.callTool({
      name: 'repo_read_file',
      arguments: { path: 'hardlinked.txt' },
    });
    assert.equal(readHardlink.isError, true);
    assert.match((readHardlink.content as Array<{ text: string }>)[0].text, /hardlink/i);

    // 3. Toggling allowSensitive = true permits reading .env, while writing .env remains ALWAYS blocked
    allowSensitive = true;
    const readEnvAllowed = await client.callTool({ name: 'repo_read_file', arguments: { path: '.env' } });
    assert.ok(!readEnvAllowed.isError);
    assert.match((readEnvAllowed.content as Array<{ text: string }>)[0].text, /DB_PASSWORD=supersecret_123/);

    const writeEnvAlwaysBlocked = await client.callTool({
      name: 'repo_write_file',
      arguments: { path: '.env', content: 'HACKED=1\n' },
    });
    assert.equal(writeEnvAlwaysBlocked.isError, true);
    assert.match((writeEnvAlwaysBlocked.content as Array<{ text: string }>)[0].text, /always blocked|Access denied/i);

    // 4. Layer 4 Secret Redaction redacts GitHub PAT, Google API key, and PEM blocks from tool outputs
    const readLeaks = await client.callTool({ name: 'repo_read_file', arguments: { path: 'leaks.txt' } });
    assert.ok(!readLeaks.isError);
    const leakedOut = (readLeaks.content as Array<{ text: string }>)[0].text;
    assert.equal(leakedOut.includes('ghp_1234567890abcdefghij123456'), false);
    assert.equal(leakedOut.includes('AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namWX5123'), false);
    assert.equal(leakedOut.includes('MIIEowIBAAKCAQEAtestprivatekeybody'), false);
    assert.match(leakedOut, /\[REDACTED_SECRET\]/);

    const healthAfter = await (await fetch(`http://127.0.0.1:${st.port}/health`)).json() as {
      security: { blockedPaths: number; redactedSecrets: number };
    };
    assert.ok(healthAfter.security.blockedPaths >= 3);
    assert.ok(healthAfter.security.redactedSecrets >= 3);
  } finally {
    if (client) await client.close().catch(() => undefined);
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.4.0 New file tools: repo_stat, repo_read_image, repo_patch_file, repo_move, repo_delete, and repo_undo_edit', async () => {
  const baseDir = makeTempDir('mcp-newtools-v040-');
  const wsDir = path.join(baseDir, 'ws');
  fs.mkdirSync(path.join(wsDir, 'sub', 'empty'), { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);

  fs.writeFileSync(path.join(realWsDir, 'notes.txt'), 'alpha\nbeta\nalpha\n', 'utf8');
  // Valid minimal PNG header (signature + IHDR chunk with 2x3 dimensions)
  const pngHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x02,
    0x00, 0x00, 0x00, 0x03,
    0x08, 0x06, 0x00, 0x00, 0x00,
  ]);
  fs.writeFileSync(path.join(realWsDir, 'tiny.png'), pngHeader);
  fs.writeFileSync(path.join(realWsDir, 'spoofed.png'), 'not a real png file', 'utf8');

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realWsDir],
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  let client: Client | null = null;
  try {
    const st = await hub.start();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${st.port}/mcp`));
    client = new Client({ name: 'new-tools-test', version: '0.4.0' }, { capabilities: {} });
    await client.connect(transport);

    // 1. repo_stat (existing file + missing file + directory)
    const statFile = await client.callTool({ name: 'repo_stat', arguments: { path: 'notes.txt' } });
    assert.ok(!statFile.isError);
    const statData = JSON.parse((statFile.content as Array<{ text: string }>)[0].text) as {
      exists: boolean;
      type: string;
      lineCount: number;
      isBinary: boolean;
    };
    assert.equal(statData.exists, true);
    assert.equal(statData.type, 'file');
    assert.equal(statData.isBinary, false);
    assert.equal(statData.lineCount, 4);

    const statMissing = await client.callTool({ name: 'repo_stat', arguments: { path: 'missing.txt' } });
    assert.equal(JSON.parse((statMissing.content as Array<{ text: string }>)[0].text).exists, false);

    // 2. repo_read_image (valid PNG returns multimodal image content; spoofed .png rejected)
    const imgRes = await client.callTool({ name: 'repo_read_image', arguments: { path: 'tiny.png' } });
    assert.ok(!imgRes.isError);
    const imgContent = imgRes.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    assert.equal(imgContent[0].type, 'image');
    assert.equal(imgContent[0].mimeType, 'image/png');
    assert.equal(imgContent[0].data, pngHeader.toString('base64'));
    const imgMeta = JSON.parse(imgContent[1].text || '{}') as { width: number; height: number };
    assert.equal(imgMeta.width, 2);
    assert.equal(imgMeta.height, 3);

    const badImg = await client.callTool({ name: 'repo_read_image', arguments: { path: 'spoofed.png' } });
    assert.equal(badImg.isError, true);
    assert.match((badImg.content as Array<{ text: string }>)[0].text, /magic/i);

    // 3. repo_patch_file rejects ambiguous target unless replaceAll: true, then returns undoId
    const ambigPatch = await client.callTool({
      name: 'repo_patch_file',
      arguments: { path: 'notes.txt', edits: [{ target: 'alpha', replacement: 'omega' }] },
    });
    assert.equal(ambigPatch.isError, true);
    assert.match((ambigPatch.content as Array<{ text: string }>)[0].text, /ambiguous/i);

    const okPatch = await client.callTool({
      name: 'repo_patch_file',
      arguments: {
        path: 'notes.txt',
        edits: [
          { target: 'beta', replacement: 'BETA' },
          { target: 'alpha', replacement: 'omega', replaceAll: true },
        ],
      },
    });
    assert.ok(!okPatch.isError);
    const patchJson = JSON.parse((okPatch.content as Array<{ text: string }>)[0].text) as {
      replacements: number;
      undoId: string;
    };
    assert.equal(patchJson.replacements, 3);
    assert.equal(fs.readFileSync(path.join(realWsDir, 'notes.txt'), 'utf8'), 'omega\nBETA\nomega\n');

    // 4. repo_undo_edit reverts repo_patch_file cleanly
    const undoPatch = await client.callTool({
      name: 'repo_undo_edit',
      arguments: { undoId: patchJson.undoId },
    });
    assert.ok(!undoPatch.isError);
    assert.equal(fs.readFileSync(path.join(realWsDir, 'notes.txt'), 'utf8'), 'alpha\nbeta\nalpha\n');

    // 5. repo_move moves file and refuses moving directory into itself
    const moveRes = await client.callTool({
      name: 'repo_move',
      arguments: { src: 'notes.txt', dst: path.join('sub', 'moved.txt') },
    });
    assert.ok(!moveRes.isError);
    assert.equal(fs.existsSync(path.join(realWsDir, 'notes.txt')), false);
    assert.equal(fs.readFileSync(path.join(realWsDir, 'sub', 'moved.txt'), 'utf8'), 'alpha\nbeta\nalpha\n');

    const selfMove = await client.callTool({
      name: 'repo_move',
      arguments: { src: 'sub', dst: path.join('sub', 'nested') },
    });
    assert.equal(selfMove.isError, true);

    // 6. repo_delete deletes file with undoId, refuses non-empty dir, removes empty dir with allowEmptyDir
    const delFile = await client.callTool({
      name: 'repo_delete',
      arguments: { path: path.join('sub', 'moved.txt') },
    });
    assert.ok(!delFile.isError);
    const delFileJson = JSON.parse((delFile.content as Array<{ text: string }>)[0].text) as { undoId: string };
    assert.equal(fs.existsSync(path.join(realWsDir, 'sub', 'moved.txt')), false);

    const undoDelete = await client.callTool({
      name: 'repo_undo_edit',
      arguments: { undoId: delFileJson.undoId },
    });
    assert.ok(!undoDelete.isError);
    assert.equal(fs.readFileSync(path.join(realWsDir, 'sub', 'moved.txt'), 'utf8'), 'alpha\nbeta\nalpha\n');

    const nonEmptyDirDel = await client.callTool({
      name: 'repo_delete',
      arguments: { path: 'sub', allowEmptyDir: true },
    });
    assert.equal(nonEmptyDirDel.isError, true);

    const emptyDirDel = await client.callTool({
      name: 'repo_delete',
      arguments: { path: path.join('sub', 'empty'), allowEmptyDir: true },
    });
    assert.ok(!emptyDirDel.isError);
    assert.equal(fs.existsSync(path.join(realWsDir, 'sub', 'empty')), false);
  } finally {
    if (client) await client.close().catch(() => undefined);
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.4.0 exec_tool allowlist & Async FIFO Job Queue: job_submit, job_wait, job_status, job_list, job_cancel', async () => {
  const baseDir = makeTempDir('mcp-exec-jobs-v040-');
  const repoDir = path.join(baseDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const realRepoDir = fs.realpathSync(repoDir);

  childProcess.execFileSync('git', ['init'], { cwd: realRepoDir, stdio: 'ignore' });
  childProcess.execFileSync('git', ['config', 'user.email', 'ci@example.local'], { cwd: realRepoDir, stdio: 'ignore' });
  childProcess.execFileSync('git', ['config', 'user.name', 'CI'], { cwd: realRepoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(realRepoDir, 'a.txt'), 'init\n', 'utf8');
  childProcess.execFileSync('git', ['add', 'a.txt'], { cwd: realRepoDir, stdio: 'ignore' });
  childProcess.execFileSync('git', ['commit', '-m', 'initial-commit-msg'], { cwd: realRepoDir, stdio: 'ignore' });

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realRepoDir],
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  let client: Client | null = null;
  try {
    const st = await hub.start();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${st.port}/mcp`));
    client = new Client({ name: 'exec-jobs-test', version: '0.4.0' }, { capabilities: {} });
    await client.connect(transport);

    // 1. exec_tool runs allowlisted git status cleanly and rejects dangerous `-c` injection flag
    const gitStatus = await client.callTool({
      name: 'exec_tool',
      arguments: { tool: 'git', args: ['status', '--short'], cwd: realRepoDir },
    });
    assert.ok(!gitStatus.isError, `exec_tool git status failed: ${JSON.stringify(gitStatus)}`);
    const statusJson = JSON.parse((gitStatus.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      exitCode: number;
    };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.exitCode, 0);

    const badGitFlag = await client.callTool({
      name: 'exec_tool',
      arguments: { tool: 'git', args: ['-c', 'core.fsmonitor=whoami', 'status'], cwd: realRepoDir },
    });
    assert.equal(badGitFlag.isError, true);

    // 2. job_submit + job_wait + job_status + job_list + job_cancel
    const submitRes = await client.callTool({
      name: 'job_submit',
      arguments: { tool: 'git', args: ['log', '-n', '1', '--oneline'], cwd: realRepoDir },
    });
    assert.ok(!submitRes.isError);
    const submitted = JSON.parse((submitRes.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      job: { jobId: string };
    };
    assert.equal(submitted.ok, true);
    const jobId = submitted.job.jobId;

    const waitRes = await client.callTool({
      name: 'job_wait',
      arguments: { jobId, waitSec: 15 },
    });
    assert.ok(!waitRes.isError);
    const waited = JSON.parse((waitRes.content as Array<{ text: string }>)[0].text) as {
      completed: boolean;
      job: { status: string; stdout: string };
    };
    assert.equal(waited.completed, true);
    assert.equal(waited.job.status, 'succeeded');
    assert.match(waited.job.stdout, /initial-commit-msg/);

    const statusCall = await client.callTool({ name: 'job_status', arguments: { jobId } });
    assert.equal(JSON.parse((statusCall.content as Array<{ text: string }>)[0].text).job.jobId, jobId);

    const listCall = await client.callTool({ name: 'job_list', arguments: { limit: 10 } });
    const listData = JSON.parse((listCall.content as Array<{ text: string }>)[0].text) as {
      jobs: Array<{ jobId: string }>;
    };
    assert.ok(listData.jobs.some(j => j.jobId === jobId));

    const cancelCall = await client.callTool({ name: 'job_cancel', arguments: { jobId } });
    assert.ok(!cancelCall.isError);
  } finally {
    if (client) await client.close().catch(() => undefined);
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.4.0 updatePort restart lifecycle preserves HubJobQueue and live setRequireBearerAuth toggle', async () => {
  const baseDir = makeTempDir('mcp-restart-v040-');
  const wsDir = path.join(baseDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);
  childProcess.execFileSync('git', ['init'], { cwd: realWsDir, stdio: 'ignore' });

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realWsDir],
    requireBearerAuth: true,
    securityStateDir: path.join(baseDir, 'sec'),
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  try {
    const s1 = await hub.start();
    assert.equal(s1.role, 'leader');
    assert.equal(s1.authRequired, true);

    // Restart hub via updatePort(0) -> fresh HubJobQueue must accept jobs & live auth toggle must work
    const s2 = await hub.updatePort(0);
    assert.equal(s2.role, 'leader');
    assert.equal((await fetch(`http://127.0.0.1:${s2.port}/mcp`, { method: 'POST', body: '{}' })).status, 401);

    hub.setRequireBearerAuth(false);
    assert.equal(hub.getStatus().authRequired, false);

    const jobSubmit = await fetch(`http://127.0.0.1:${s2.port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'job_submit', arguments: { tool: 'git', args: ['status'], cwd: realWsDir } },
      }),
    });
    assert.equal(jobSubmit.status, 200);
    const body = (await jobSubmit.json()) as {
      result?: { isError?: boolean; content: Array<{ text: string }> };
    };
    assert.ok(!body.result?.isError, `Expected job_submit to succeed after updatePort: ${JSON.stringify(body)}`);
  } finally {
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});


test('v0.5.0 Interactive Terminals lifecycle over POST /mcp: open -> persistent run -> read_output sinceOffset -> send_input -> list -> close', async () => {
  const baseDir = makeTempDir('mcp-term-v050-');
  const wsDir = path.join(baseDir, 'ws');
  const subDir = path.join(wsDir, 'sub');
  fs.mkdirSync(subDir, { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);
  const realSubDir = fs.realpathSync(subDir);

  const openedEvents: string[] = [];
  const outputChunks: string[] = [];
  const exitedEvents: Array<{ id: string; code: number | null }> = [];

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realWsDir],
    persistSecurityState: false,
    retryIntervalMs: 100,
    onManagedTerminalOpen: info => openedEvents.push(info.id),
    onManagedTerminalOutput: (_id, chunk) => outputChunks.push(chunk),
    onManagedTerminalExit: (id, code) => exitedEvents.push({ id, code }),
  });

  let client: Client | null = null;
  try {
    const st = await hub.start();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${st.port}/mcp`));
    client = new Client({ name: 'v050-term-lifecycle', version: '0.5.0' }, { capabilities: {} });
    await client.connect(transport);

    // 1. terminal_open inside allowed workspace
    const openRes = await client.callTool({
      name: 'terminal_open',
      arguments: { name: 'Worker Shell', cwd: realWsDir, shell: 'auto' },
    });
    assert.ok(!openRes.isError, `terminal_open failed: ${JSON.stringify(openRes)}`);
    const openData = JSON.parse((openRes.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      terminal: { id: string; kind: string; status: string; name: string };
    };
    assert.equal(openData.ok, true);
    assert.equal(openData.terminal.kind, 'managed');
    assert.equal(openData.terminal.status, 'running');
    assert.equal(openData.terminal.name, 'Worker Shell');
    const termId = openData.terminal.id;
    assert.ok(openedEvents.includes(termId));

    // 2. terminal_run persists cd & env var across subsequent calls + returns exact exitCode
    const nodeCmdPrefix =
      process.platform === 'win32' ? `& "${process.execPath}"` : `"${process.execPath}"`;
    const cmd1 =
      process.platform === 'win32'
        ? `$env:GE_V050_TOKEN='alive_99'; Set-Location '${realSubDir}'; ${nodeCmdPrefix} -e "console.log('step1:'+process.cwd())"`
        : `export GE_V050_TOKEN='alive_99'; cd '${realSubDir}'; ${nodeCmdPrefix} -e "console.log('step1:'+process.cwd())"`;
    const run1 = await client.callTool({
      name: 'terminal_run',
      arguments: { terminalId: termId, command: cmd1, waitMs: 10_000 },
    });
    assert.ok(!run1.isError, `run1 error: ${JSON.stringify(run1)}`);
    const run1Data = JSON.parse((run1.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      completed: boolean;
      exitCode: number | null;
      output: string;
      nextOffset: number;
    };
    assert.equal(run1Data.completed, true);
    assert.equal(run1Data.exitCode, 0);
    assert.match(run1Data.output, /step1:/);
    assert.ok(run1Data.output.toLowerCase().includes(path.basename(realSubDir).toLowerCase()));
    const offsetAfterRun1 = run1Data.nextOffset;

    const cmd2 = `${nodeCmdPrefix} -e "console.log('env='+process.env.GE_V050_TOKEN); process.exit(7)"`;
    const run2 = await client.callTool({
      name: 'terminal_run',
      arguments: { terminalId: termId, command: cmd2, waitMs: 10_000 },
    });
    assert.ok(!run2.isError);
    const run2Data = JSON.parse((run2.content as Array<{ text: string }>)[0].text) as {
      completed: boolean;
      exitCode: number | null;
      output: string;
    };
    assert.equal(run2Data.completed, true);
    assert.equal(run2Data.exitCode, 7);
    assert.match(run2Data.output, /env=alive_99/);

    // 3. terminal_read_output with sinceOffset returns incremental output slice
    const readRes = await client.callTool({
      name: 'terminal_read_output',
      arguments: { terminalId: termId, sinceOffset: offsetAfterRun1 },
    });
    assert.ok(!readRes.isError);
    const readData = JSON.parse((readRes.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      output: string;
      nextOffset: number;
    };
    assert.equal(readData.ok, true);
    assert.match(readData.output, /env=alive_99/);
    assert.ok(readData.nextOffset >= offsetAfterRun1);

    // 4. terminal_run without terminalId reuses existing terminal for realWsDir and supports interactive sendInput
    const interactiveScript = path.join(realWsDir, 'prompt-reader.js');
    fs.writeFileSync(
      interactiveScript,
      [
        "const rl = require('node:readline').createInterface({ input: process.stdin });",
        "console.log('PROMPT_READY');",
        "rl.once('line', line => { console.log('GOT_REPLY:' + line.trim()); rl.close(); process.exit(0); });",
      ].join('\n'),
      'utf8',
    );
    const runPrompt = await client.callTool({
      name: 'terminal_run',
      arguments: {
        command: `${nodeCmdPrefix} "${interactiveScript}"`,
        waitMs: 10_000,
        waitForPattern: 'PROMPT_READY',
      },
    });
    assert.ok(!runPrompt.isError);
    const runPromptData = JSON.parse((runPrompt.content as Array<{ text: string }>)[0].text) as {
      terminalId: string;
      matchedPattern?: boolean;
      output: string;
    };
    assert.equal(runPromptData.terminalId, termId);
    assert.match(runPromptData.output, /PROMPT_READY/);

    const sendRes = await client.callTool({
      name: 'terminal_send_input',
      arguments: { terminalId: termId, text: 'hello-interactive', appendNewline: true, waitMs: 2500 },
    });
    assert.ok(!sendRes.isError, `sendInput failed: ${JSON.stringify(sendRes)}`);
    const readAfterSend = await client.callTool({
      name: 'terminal_read_output',
      arguments: { terminalId: termId, waitMs: 3000, waitForPattern: 'GOT_REPLY:hello-interactive' },
    });
    assert.ok(!readAfterSend.isError);
    const afterSendData = JSON.parse((readAfterSend.content as Array<{ text: string }>)[0].text) as {
      output: string;
    };
    assert.match(afterSendData.output, /GOT_REPLY:hello-interactive/);

    // 5. terminal_list + GET /health summary expose live managed terminal
    const listRes = await client.callTool({ name: 'terminal_list', arguments: {} });
    assert.ok(!listRes.isError);
    const listData = JSON.parse((listRes.content as Array<{ text: string }>)[0].text) as {
      managedCount: number;
      terminals: Array<{ id: string; kind: string; status: string }>;
    };
    assert.equal(listData.managedCount, 1);
    assert.ok(listData.terminals.some(t => t.id === termId && t.kind === 'managed' && t.status === 'running'));

    const healthJson = (await (await fetch(`http://127.0.0.1:${st.port}/health`)).json()) as {
      terminals: { managed: number; running: number; total: number; items: Array<{ id: string }> };
    };
    assert.equal(healthJson.terminals.managed, 1);
    assert.equal(healthJson.terminals.running, 1);
    assert.ok(healthJson.terminals.items.some(i => i.id === termId));

    // 6. terminal_close terminates session cleanly
    const closeRes = await client.callTool({
      name: 'terminal_close',
      arguments: { terminalId: termId },
    });
    assert.ok(!closeRes.isError);
    const closeData = JSON.parse((closeRes.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      closed: boolean;
    };
    assert.equal(closeData.ok, true);
    assert.equal(closeData.closed, true);
    assert.ok(outputChunks.length > 0);
    assert.ok(exitedEvents.some(e => e.id === termId));
  } finally {
    if (client) await client.close().catch(() => undefined);
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.5.0 Terminal policies: terminalReadOnly allows list/read & blocks writes, enableTerminalControl=false blocks all, cwd jailed, secrets redacted', async () => {
  const baseDir = makeTempDir('mcp-term-sec-v050-');
  const wsDir = path.join(baseDir, 'ws');
  const outsideDir = path.join(baseDir, 'outside');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);
  const realOutsideDir = fs.realpathSync(outsideDir);

  let controlEnabled = true;
  let readOnly = false;

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realWsDir],
    isTerminalControlEnabled: () => controlEnabled,
    isTerminalReadOnly: () => readOnly,
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  let client: Client | null = null;
  try {
    const st = await hub.start();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${st.port}/mcp`));
    client = new Client({ name: 'v050-term-policy', version: '0.5.0' }, { capabilities: {} });
    await client.connect(transport);

    // 1. Path jail blocks cwd outside workspace on terminal_open and terminal_run
    const outsideOpen = await client.callTool({
      name: 'terminal_open',
      arguments: { cwd: realOutsideDir },
    });
    assert.equal(outsideOpen.isError, true);
    assert.match((outsideOpen.content as Array<{ text: string }>)[0].text, /Access denied/i);

    const outsideRun = await client.callTool({
      name: 'terminal_run',
      arguments: { command: 'echo hi', cwd: realOutsideDir },
    });
    assert.equal(outsideRun.isError, true);
    assert.match((outsideRun.content as Array<{ text: string }>)[0].text, /Access denied/i);

    // 2. Open valid terminal & verify Layer 4 secret redaction on stdout
    const openOk = await client.callTool({
      name: 'terminal_open',
      arguments: { cwd: realWsDir },
    });
    assert.ok(!openOk.isError);
    const termId = (
      JSON.parse((openOk.content as Array<{ text: string }>)[0].text) as {
        terminal: { id: string };
      }
    ).terminal.id;

    const nodeCmdPrefix =
      process.platform === 'win32' ? `& "${process.execPath}"` : `"${process.execPath}"`;
    const secretCmd = `${nodeCmdPrefix} -e "console.log('LEAK=' + 'ghp_' + '1234567890abcdefghij123456')"`;
    const runSecret = await client.callTool({
      name: 'terminal_run',
      arguments: { terminalId: termId, command: secretCmd, waitMs: 8_000 },
    });
    assert.ok(!runSecret.isError);
    const secretText = (runSecret.content as Array<{ text: string }>)[0].text;
    assert.equal(secretText.includes('ghp_1234567890abcdefghij123456'), false);
    assert.match(secretText, /\[REDACTED_SECRET\]/);

    // 3. terminalReadOnly = true permits terminal_list & terminal_read_output, rejects open/run/send_input/close
    readOnly = true;
    const roList = await client.callTool({ name: 'terminal_list', arguments: {} });
    assert.ok(!roList.isError);

    const roRead = await client.callTool({
      name: 'terminal_read_output',
      arguments: { terminalId: termId },
    });
    assert.ok(!roRead.isError);
    assert.equal((roRead.content as Array<{ text: string }>)[0].text.includes('ghp_1234567890abcdefghij123456'), false);

    for (const [toolName, args] of [
      ['terminal_open', { cwd: realWsDir }],
      ['terminal_run', { terminalId: termId, command: 'echo blocked' }],
      ['terminal_send_input', { terminalId: termId, text: 'hi' }],
      ['terminal_close', { terminalId: termId }],
    ] as const) {
      const blockedRes = await client.callTool({
        name: toolName,
        arguments: args as Record<string, unknown>,
      });
      assert.equal(blockedRes.isError, true, `${toolName} should fail when terminalReadOnly=true`);
      assert.match((blockedRes.content as Array<{ text: string }>)[0].text, /terminalReadOnly/i);
    }

    // 4. controlEnabled = false blocks all 6 terminal tools including read operations
    readOnly = false;
    controlEnabled = false;
    const disabledList = await client.callTool({ name: 'terminal_list', arguments: {} });
    assert.equal(disabledList.isError, true);
    assert.match((disabledList.content as Array<{ text: string }>)[0].text, /enableTerminalControl/i);

    const disabledRead = await client.callTool({
      name: 'terminal_read_output',
      arguments: { terminalId: termId },
    });
    assert.equal(disabledRead.isError, true);

    controlEnabled = true;
    await client.callTool({ name: 'terminal_close', arguments: { terminalId: termId } });
  } finally {
    if (client) await client.close().catch(() => undefined);
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.5.0 VS Code User Terminal Bridge integration (vsc-term-1 routing over /terminals*)', async () => {
  const baseDir = makeTempDir('mcp-vsc-term-v050-');
  const wsDir = path.join(baseDir, 'ws');
  const regDir = path.join(baseDir, 'reg');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(regDir, { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);

  const token = 'bridge-vsc-term-secret-token-123456';
  const instanceId = 'vscode-term-win-1';
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];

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
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      calls.push({ method: req.method || 'GET', url: url.pathname, body });

      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, folders: [{ name: 'ws', path: realWsDir }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/terminals') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            terminals: [
              {
                id: 'vsc-term-1',
                kind: 'vscode',
                name: 'pwsh',
                shell: 'powershell',
                cwd: realWsDir,
                pid: 4242,
                status: 'running',
                exitCode: null,
                active: true,
                hasShellIntegration: true,
                lastCommand: 'npm run dev',
                bufferedBytes: 128,
                nextOffset: 128,
                createdAt: Date.now() - 1000,
                lastActivityAt: Date.now(),
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/terminals/run') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            terminalId: body?.terminalId,
            kind: 'vscode',
            command: body?.command,
            completed: true,
            exitCode: 0,
            output: 'All tests passed via shell integration\n',
            nextOffset: 170,
            truncated: false,
            durationMs: 42,
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/terminals/send') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, terminalId: body?.terminalId, sent: body?.signal ?? body?.text }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/terminals/read') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            terminalId: body?.terminalId,
            kind: 'vscode',
            status: 'running',
            exitCode: null,
            output: 'buffered vsc output\n',
            startOffset: Number(body?.sinceOffset ?? 0),
            nextOffset: 190,
            truncated: false,
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/terminals/close') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, terminalId: body?.terminalId, closed: true }));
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
          folders: [{ name: 'ws', path: realWsDir }],
          activeFile: null,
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
    getAutoScanRoots: () => [realWsDir],
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  let client: Client | null = null;
  try {
    const st = await hub.start();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${st.port}/mcp`));
    client = new Client({ name: 'vsc-term-test', version: '0.5.0' }, { capabilities: {} });
    await client.connect(transport);

    const listRes = await client.callTool({ name: 'terminal_list', arguments: {} });
    assert.ok(!listRes.isError);
    const listData = JSON.parse((listRes.content as Array<{ text: string }>)[0].text) as {
      vscodeCount: number;
      terminals: Array<{ id: string; workspaceId?: string; hasShellIntegration?: boolean }>;
    };
    assert.equal(listData.vscodeCount, 1);
    const vscTerm = listData.terminals.find(t => t.id === 'vsc-term-1');
    assert.ok(vscTerm);
    assert.equal(vscTerm.workspaceId, instanceId);
    assert.equal(vscTerm.hasShellIntegration, true);

    const runRes = await client.callTool({
      name: 'terminal_run',
      arguments: { terminalId: 'vsc-term-1', command: 'npm test' },
    });
    assert.ok(!runRes.isError);
    const runData = JSON.parse((runRes.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      output: string;
      workspaceId: string;
    };
    assert.equal(runData.ok, true);
    assert.equal(runData.workspaceId, instanceId);
    assert.match(runData.output, /All tests passed/);

    const sendRes = await client.callTool({
      name: 'terminal_send_input',
      arguments: { terminalId: 'vsc-term-1', signal: 'ctrl+c' },
    });
    assert.ok(!sendRes.isError);

    const readRes = await client.callTool({
      name: 'terminal_read_output',
      arguments: { terminalId: 'vsc-term-1', sinceOffset: 0 },
    });
    assert.ok(!readRes.isError);
    assert.match((readRes.content as Array<{ text: string }>)[0].text, /buffered vsc output/);

    const closeRes = await client.callTool({
      name: 'terminal_close',
      arguments: { terminalId: 'vsc-term-1' },
    });
    assert.ok(!closeRes.isError);

    assert.ok(calls.some(c => c.url === '/terminals/run' && c.body?.command === 'npm test'));
    assert.ok(calls.some(c => c.url === '/terminals/send' && c.body?.signal === 'ctrl+c'));
    assert.ok(calls.some(c => c.url === '/terminals/read' && c.body?.sinceOffset === 0));
    assert.ok(calls.some(c => c.url === '/terminals/close' && c.body?.terminalId === 'vsc-term-1'));
  } finally {
    if (client) await client.close().catch(() => undefined);
    await hub.stop();
    await new Promise<void>(resolve => mockBridge.close(() => resolve()));
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.5.0 updatePort restart lifecycle recreates TerminalSessionManager cleanly', async () => {
  const baseDir = makeTempDir('mcp-term-restart-v050-');
  const wsDir = path.join(baseDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realWsDir],
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  try {
    await hub.start();
    const s2 = await hub.updatePort(0);
    assert.equal(s2.role, 'leader');

    const runRes = await fetch(`http://127.0.0.1:${s2.port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'terminal_run',
          arguments: { command: 'echo v050-restarted', cwd: realWsDir, waitMs: 8_000 },
        },
      }),
    });
    assert.equal(runRes.status, 200);
    const body = (await runRes.json()) as {
      result?: { isError?: boolean; content: Array<{ text: string }> };
    };
    assert.ok(!body.result?.isError, `Expected terminal_run after updatePort to succeed: ${JSON.stringify(body)}`);
    assert.match(body.result!.content[0].text, /v050-restarted/);
  } finally {
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.6.0 daemon hostMode, shared config.json hot-reload, project_diagnostics & vscode_get_diagnostics CLI fallback, and editor_open_file over POST /mcp', async () => {
  const extRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const realTscJs = path.join(extRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  assert.ok(fs.existsSync(realTscJs), 'extension node_modules/typescript/bin/tsc must exist');

  const baseDir = makeTempDir('mcp-v060-e2e-');
  const wsDir = path.join(baseDir, 'ts-project');
  const outsideFile = path.join(baseDir, 'secret-outside.txt');
  const configPath = path.join(baseDir, 'config.json');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'do-not-read', 'utf8');
  const realWsDir = fs.realpathSync(wsDir);

  fs.mkdirSync(path.join(realWsDir, 'node_modules', 'typescript', 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(realWsDir, 'node_modules', 'typescript', 'bin', 'tsc'),
    `require(${JSON.stringify(realTscJs)});\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(realWsDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' },
      include: ['*.ts'],
      exclude: ['node_modules'],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(realWsDir, 'broken.ts'), 'export const badCount: number = "wrong";\n', 'utf8');
  fs.writeFileSync(path.join(realWsDir, 'note.txt'), 'v0.6.0 hot-reloaded workspace\n', 'utf8');

  // Start config.json with zero workspaces and explicit editor='none'
  await writeHubSharedConfig(
    {
      workspaces: [],
      autoScanRoots: [],
      editor: 'nvim',
      nvimSocket: path.join(baseDir, 'missing-nvim.sock'),
      enableTmuxObserver: false,
    },
    configPath,
  );

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [],
    hostMode: 'daemon',
    getSharedConfigPath: () => configPath,
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  const callMcpTool = async (port: number, name: string, args: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 10000),
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      result?: { isError?: boolean; content: Array<{ text: string }> };
    };
    assert.ok(body.result, `Expected JSON-RPC result for ${name}: ${JSON.stringify(body)}`);
    return body.result!;
  };

  try {
    const status = await hub.start();
    assert.equal(status.role, 'leader');
    assert.equal(status.version, '0.11.0');
    assert.equal(status.hostMode, 'daemon');
    assert.equal(status.platform, process.platform);
    assert.equal(status.arch, process.arch);

    // 1. GET /health & GET /v1/bridge/info expose v0.11.0 daemon metadata
    const health = (await (await fetch(`http://127.0.0.1:${status.port}/health`)).json()) as Record<string, unknown>;
    assert.equal(health.version, '0.11.0');
    assert.equal(health.builtInTools, 40);
    assert.equal(health.platform, process.platform);
    assert.equal(health.arch, process.arch);
    assert.equal(health.hostMode, 'daemon');
    assert.equal(health.activeEditor, 'nvim');

    const info = (await (await fetch(`http://127.0.0.1:${status.port}/v1/bridge/info`)).json()) as Record<string, unknown>;
    assert.equal(info.version, '0.11.0');
    assert.equal(info.builtInTools, 40);
    assert.equal(info.toolCount, 40);
    assert.equal(info.platform, process.platform);
    assert.equal(info.arch, process.arch);
    assert.equal(info.hostMode, 'daemon');
    assert.equal(info.activeEditor, 'nvim');

    // 2. Before config.json workspace add, repo_read_file is denied (empty roots)
    const beforeAdd = await callMcpTool(status.port, 'repo_read_file', { path: 'note.txt' });
    assert.equal(beforeAdd.isError, true);

    // 3. Hot-reload workspace via addWorkspaceRoot (mtimeMs check, zero Hub restart!)
    await addWorkspaceRoot(realWsDir, configPath);
    const readAfter = await callMcpTool(status.port, 'repo_read_file', { path: 'note.txt' });
    assert.ok(!readAfter.isError, `Expected hot-reloaded workspace read to work: ${readAfter.content[0].text}`);
    assert.match(readAfter.content[0].text, /v0\.6\.0 hot-reloaded workspace/);

    // 4. project_diagnostics falls through dead nvimSocket to live tsc CLI diagnostics without VS Code!
    const diagRes = await callMcpTool(status.port, 'project_diagnostics', { path: 'broken.ts', tool: 'auto' });
    assert.ok(!diagRes.isError, `Expected project_diagnostics CLI fallback to succeed: ${diagRes.content[0].text}`);
    const diagJson = JSON.parse(diagRes.content[0].text) as {
      ok: boolean;
      source: string;
      runner: string;
      totalCount: number;
      diagnostics: Array<{ file: string; code?: string; severity: string }>;
    };
    assert.equal(diagJson.ok, true);
    assert.equal(diagJson.source, 'cli');
    assert.equal(diagJson.runner, 'tsc');
    assert.ok(diagJson.totalCount >= 1);
    assert.ok(diagJson.diagnostics.some(d => d.code === 'TS2322'), `Expected TS2322 in ${diagRes.content[0].text}`);

    // 5. vscode_get_diagnostics also falls back gracefully to CLI diagnostics when VS Code is absent
    const vscDiagRes = await callMcpTool(status.port, 'vscode_get_diagnostics', {
      path: 'broken.ts',
      severity: 'error',
    });
    assert.ok(!vscDiagRes.isError, `Expected vscode_get_diagnostics fallback: ${vscDiagRes.content[0].text}`);
    const vscDiagJson = JSON.parse(vscDiagRes.content[0].text) as {
      fallback: boolean;
      source: string;
      runner: string;
      total: number;
      items: Array<{ code?: string }>;
    };
    assert.equal(vscDiagJson.fallback, true);
    assert.equal(vscDiagJson.source, 'cli');
    assert.equal(vscDiagJson.runner, 'tsc');
    assert.ok(vscDiagJson.total >= 1);
    assert.ok(vscDiagJson.items.some(d => d.code === 'TS2322'));

    // 6. project_diagnostics & editor_open_file reject path traversal
    const diagEscape = await callMcpTool(status.port, 'project_diagnostics', { path: '../secret-outside.txt' });
    assert.equal(diagEscape.isError, true);

    const openEscape = await callMcpTool(status.port, 'editor_open_file', {
      path: '../secret-outside.txt',
      editor: 'none',
    });
    assert.equal(openEscape.isError, true);

    // 7. editor_open_file with editor='none' + vscode_open_file fallback when shared config sets editor='none'
    const openNone = await callMcpTool(status.port, 'editor_open_file', {
      path: 'broken.ts',
      line: 1,
      editor: 'none',
    });
    assert.ok(!openNone.isError, openNone.content[0].text);
    const openNoneJson = JSON.parse(openNone.content[0].text) as {
      ok: boolean;
      editor: string;
      opened: boolean;
      path: string;
      line?: number;
    };
    assert.equal(openNoneJson.ok, true);
    assert.equal(openNoneJson.editor, 'none');
    assert.equal(openNoneJson.opened, false);
    assert.equal(openNoneJson.line, 1);

    await writeHubSharedConfig({ editor: 'none' }, configPath);
    // Sync config into workspace/health cache and verify vscode_open_file uses editor='none' fallback cleanly
    const vscOpenFallback = await callMcpTool(status.port, 'vscode_open_file', { path: 'broken.ts', line: 1 });
    assert.ok(!vscOpenFallback.isError, vscOpenFallback.content[0].text);
    const vscOpenJson = JSON.parse(vscOpenFallback.content[0].text) as {
      fallback: boolean;
      ok: boolean;
      editor: string;
      opened: boolean;
    };
    assert.equal(vscOpenJson.fallback, true);
    assert.equal(vscOpenJson.ok, true);
    assert.equal(vscOpenJson.editor, 'none');
    assert.equal(vscOpenJson.opened, false);

    // 8. terminal_list & tmux-%0 ID validation checks
    const termList = await callMcpTool(status.port, 'terminal_list', {});
    assert.ok(!termList.isError);
    const termListJson = JSON.parse(termList.content[0].text) as {
      ok: boolean;
      tmuxCount: number;
      terminals: unknown[];
    };
    assert.equal(termListJson.ok, true);
    assert.equal(termListJson.tmuxCount, 0);

    const tmuxCloseRes = await callMcpTool(status.port, 'terminal_close', { terminalId: 'tmux-%0' });
    assert.equal(tmuxCloseRes.isError, true);
    assert.match(tmuxCloseRes.content[0].text, /Cannot close external tmux pane/);
  } finally {
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.7.0 HubSwarmAgentPool: swarm_cli_status/spawn/wait/logs/cancel & auth-guarded /swarm/agents REST over Streamable HTTP', async () => {
  const baseDir = makeTempDir('mcp-swarm-v070-');
  const wsDir = path.join(baseDir, 'ws');
  const outsideDir = path.join(baseDir, 'outside');
  const stateDir = path.join(baseDir, 'state');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);
  const realOutsideDir = fs.realpathSync(outsideDir);

  // Initialize git repo in realWsDir so worktree: true review/merge can be exercised end-to-end
  childProcess.execFileSync('git', ['init'], { cwd: realWsDir, stdio: 'ignore' });
  childProcess.execFileSync('git', ['config', 'user.email', 'test@example.local'], { cwd: realWsDir, stdio: 'ignore' });
  childProcess.execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: realWsDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(realWsDir, 'base.txt'), 'base-v070\n', 'utf8');
  childProcess.execFileSync('git', ['add', 'base.txt'], { cwd: realWsDir, stdio: 'ignore' });
  childProcess.execFileSync('git', ['commit', '-m', 'init base'], { cwd: realWsDir, stdio: 'ignore' });

  let cliEnabled = false;
  let maxWorkers = 4;

  // Deterministic cross-OS mock CLI engine resolver (zero external CLI dependency in CI)
  const mockResolveCli = (engine: 'claude' | 'codex' | 'gemini' | 'agy', prompt: string, model?: string) => {
    if (prompt === 'SLEEP_FOREVER') {
      return {
        command: process.execPath,
        args: ['-e', 'console.log("sleeping-worker"); setInterval(() => {}, 1000);'],
      };
    }
    if (prompt === 'WRITE_WT_FILE') {
      return {
        command: process.execPath,
        args: [
          '-e',
          'const fs = require("node:fs"); fs.writeFileSync("wt-feature.txt", "from-worktree-v070\\n", "utf8"); console.log("wrote-wt-feature");',
        ],
      };
    }
    const script = [
      `console.log(${JSON.stringify(`engine=${engine} model=${model ?? 'default'} prompt=${prompt}`)});`,
      'console.log("secret=" + "ghp_" + "1234567890abcdefghij1234567890abcdef");',
      'console.log("line-done");',
    ].join('\n');
    return { command: process.execPath, args: ['-e', script] };
  };

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    securityStateDir: stateDir,
    persistSecurityState: true,
    requireBearerAuth: true,
    getAutoScanRoots: () => [realWsDir],
    isCliWorkersEnabled: () => cliEnabled,
    getMaxCliSwarmWorkers: () => maxWorkers,
    swarmResolveCliCommand: mockResolveCli,
    retryIntervalMs: 100,
  });

  const extOrigin = 'chrome-extension://v070swarmtest12345678';

  const callMcp = async (port: number, token: string, name: string, args: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 100000),
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      result?: { isError?: boolean; content: Array<{ text: string }> };
    };
    assert.ok(body.result, `Expected JSON-RPC result for ${name}`);
    return body.result!;
  };

  try {
    const st = await hub.start();
    assert.equal(st.role, 'leader');
    assert.equal(st.version, '0.11.0');
    const base = `http://127.0.0.1:${st.port}`;

    // 1. Pair to obtain Bearer token & verify unauthenticated REST /swarm/agents is blocked (401)
    const unauthAgents = await fetch(`${base}/swarm/agents`);
    assert.equal(unauthAgents.status, 401);

    const pairRes = await fetch(`${base}/v1/pair`, { headers: { Origin: extOrigin } });
    assert.equal(pairRes.status, 200);
    const pairJson = (await pairRes.json()) as { ok: boolean; token: string; version: string };
    assert.equal(pairJson.ok, true);
    assert.equal(pairJson.version, '0.11.0');
    const authHeaders = { Authorization: `Bearer ${pairJson.token}` };

    // 2. GET /health includes swarmAgents summary
    const healthJson = (await (await fetch(`${base}/health`)).json()) as {
      version: string;
      builtInTools: number;
      swarmAgents: { maxConcurrent: number; queued: number; running: number; completed: number; total: number };
    };
    assert.equal(healthJson.version, '0.11.0');
    assert.equal(healthJson.builtInTools, 40);
    assert.equal(healthJson.swarmAgents.maxConcurrent, 4);
    assert.equal(healthJson.swarmAgents.total, 0);

    // 3. swarm_cli_status via POST /mcp returns pool summary + installedEngines
    const statusCall = await callMcp(st.port, pairJson.token, 'swarm_cli_status', { limit: 10 });
    assert.ok(!statusCall.isError, statusCall.content[0].text);
    const statusData = JSON.parse(statusCall.content[0].text) as {
      ok: boolean;
      cliWorkersEnabled: boolean;
      maxConcurrent: number;
      total: number;
      installedEngines: Array<{ engine: string; installed: boolean; path: string | null }>;
    };
    assert.equal(statusData.ok, true);
    assert.equal(statusData.cliWorkersEnabled, false);
    assert.equal(statusData.maxConcurrent, 4);
    assert.deepEqual(
      statusData.installedEngines.map(e => e.engine).sort(),
      ['agy', 'claude', 'codex', 'gemini'],
    );

    // 4. Disabled by default: both MCP swarm_cli_spawn and REST POST /swarm/agents/spawn reject cleanly
    const disabledSpawn = await callMcp(st.port, pairJson.token, 'swarm_cli_spawn', {
      workers: [{ name: 'w1', engine: 'claude', prompt: 'hello' }],
    });
    assert.equal(disabledSpawn.isError, true);
    assert.match(disabledSpawn.content[0].text, /geminiIde\.enableCliWorkers/);

    const disabledRest = await fetch(`${base}/swarm/agents/spawn`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workers: [{ name: 'w1', engine: 'gemini', prompt: 'hello' }] }),
    });
    assert.equal(disabledRest.status, 403);

    // 5. Enable CLI workers -> path jail still blocks outside cwd
    cliEnabled = true;
    const jailedSpawn = await callMcp(st.port, pairJson.token, 'swarm_cli_spawn', {
      workers: [{ name: 'escape', engine: 'gemini', prompt: 'hi', cwd: realOutsideDir }],
    });
    assert.equal(jailedSpawn.isError, true);

    // 6. Spawn 2 parallel CLI workers via MCP swarm_cli_spawn -> wait -> logs -> REST GET /swarm/agents
    const spawnCall = await callMcp(st.port, pairJson.token, 'swarm_cli_spawn', {
      workers: [
        { name: 'alpha', role: 'coder', engine: 'claude', model: 'sonnet', prompt: 'task-alpha', cwd: realWsDir },
        { name: 'beta', role: 'reviewer', engine: 'gemini', prompt: 'task-beta', cwd: realWsDir },
      ],
    });
    assert.ok(!spawnCall.isError, spawnCall.content[0].text);
    const spawnJson = JSON.parse(spawnCall.content[0].text) as {
      ok: boolean;
      spawnedCount: number;
      runs: Array<{ runId: string; name: string; engine: string; status: string }>;
    };
    assert.equal(spawnJson.ok, true);
    assert.equal(spawnJson.spawnedCount, 2);
    const runIds = spawnJson.runs.map(r => r.runId);
    assert.equal(runIds.length, 2);

    const waitCall = await callMcp(st.port, pairJson.token, 'swarm_cli_wait', {
      runIds,
      waitFor: 'all',
      timeoutSec: 15,
    });
    assert.ok(!waitCall.isError, waitCall.content[0].text);
    const waitJson = JSON.parse(waitCall.content[0].text) as {
      ok: boolean;
      settled: boolean;
      completedCount: number;
      activeCount: number;
      runs: Array<{ runId: string; status: string; exitCode: number | null }>;
    };
    assert.equal(waitJson.ok, true);
    assert.equal(waitJson.settled, true);
    assert.equal(waitJson.activeCount, 0);
    assert.equal(waitJson.completedCount, 2);
    for (const r of waitJson.runs) {
      assert.equal(r.status, 'succeeded');
      assert.equal(r.exitCode, 0);
    }

    // Read logs via MCP swarm_cli_logs -> verify output and secret redaction
    const logsCall = await callMcp(st.port, pairJson.token, 'swarm_cli_logs', {
      runId: runIds[0],
      lastLines: 50,
    });
    assert.ok(!logsCall.isError, logsCall.content[0].text);
    const logsJson = JSON.parse(logsCall.content[0].text) as {
      ok: boolean;
      runId: string;
      status: string;
      output: string;
      nextOffset: number;
    };
    assert.equal(logsJson.ok, true);
    assert.equal(logsJson.runId, runIds[0]);
    assert.match(logsJson.output, /engine=claude model=sonnet prompt=task-alpha/);
    assert.match(logsJson.output, /line-done/);
    assert.ok(!logsJson.output.includes('ghp_' + '1234567890abcdefghij1234567890abcdef'), 'Expected secret token to be redacted');

    // Verify REST GET /swarm/agents and GET /swarm/agents/:id/logs
    const restAgentsRes = await fetch(`${base}/swarm/agents`, { headers: authHeaders });
    assert.equal(restAgentsRes.status, 200);
    const restAgents = (await restAgentsRes.json()) as {
      ok: boolean;
      total: number;
      completed: number;
      runs: Array<{ runId: string; engine: string }>;
      installedEngines: Array<{ engine: string; installed: boolean }>;
    };
    assert.equal(restAgents.ok, true);
    assert.equal(restAgents.total, 2);
    assert.equal(restAgents.completed, 2);
    assert.equal(restAgents.installedEngines.length, 4);

    const restLogsRes = await fetch(
      `${base}/swarm/agents/${encodeURIComponent(runIds[1])}/logs?lastLines=20`,
      { headers: authHeaders },
    );
    assert.equal(restLogsRes.status, 200);
    const restLogs = (await restLogsRes.json()) as { ok: boolean; output: string };
    assert.equal(restLogs.ok, true);
    assert.match(restLogs.output, /engine=gemini model=default prompt=task-beta/);

    // 7. REST POST /swarm/agents/spawn + POST /swarm/agents/:id/cancel cleans up stuck worker
    const restSpawnRes = await fetch(`${base}/swarm/agents/spawn`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workers: [{ name: 'sleeper', engine: 'codex', prompt: 'SLEEP_FOREVER', cwd: realWsDir }],
      }),
    });
    assert.equal(restSpawnRes.status, 200);
    const restSpawnJson = (await restSpawnRes.json()) as {
      ok: boolean;
      runs: Array<{ runId: string }>;
    };
    const sleeperId = restSpawnJson.runs[0].runId;

    const cancelRes = await fetch(`${base}/swarm/agents/${encodeURIComponent(sleeperId)}/cancel`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(cancelRes.status, 200);
    const cancelJson = (await cancelRes.json()) as { ok: boolean; cancelled: string[] };
    assert.equal(cancelJson.ok, true);
    assert.ok(cancelJson.cancelled.includes(sleeperId));

    // Confirm unknown runId returns 404 on REST logs/cancel/merge
    const missingLogs = await fetch(`${base}/swarm/agents/nonexistent-id-999/logs`, { headers: authHeaders });
    assert.equal(missingLogs.status, 404);

    // 8. Auto-worktree spawn -> MCP swarm_worktree_merge (review) -> REST POST /swarm/agents/:id/merge (merge)
    const wtSpawn = await callMcp(st.port, pairJson.token, 'swarm_cli_spawn', {
      workers: [{ name: 'wt-feat', engine: 'agy', prompt: 'WRITE_WT_FILE', cwd: realWsDir, worktree: true }],
    });
    assert.ok(!wtSpawn.isError, wtSpawn.content[0].text);
    const wtSpawnJson = JSON.parse(wtSpawn.content[0].text) as {
      ok: boolean;
      runs: Array<{ runId: string; worktreePath: string | null; worktreeBranch: string | null }>;
    };
    const wtRunId = wtSpawnJson.runs[0].runId;
    assert.ok(wtSpawnJson.runs[0].worktreePath);
    assert.ok(wtSpawnJson.runs[0].worktreeBranch);

    const wtWait = await callMcp(st.port, pairJson.token, 'swarm_cli_wait', {
      runIds: [wtRunId],
      waitFor: 'all',
      timeoutSec: 15,
    });
    assert.ok(!wtWait.isError, wtWait.content[0].text);

    const wtReview = await callMcp(st.port, pairJson.token, 'swarm_worktree_merge', {
      runId: wtRunId,
      action: 'review',
    });
    assert.ok(!wtReview.isError, wtReview.content[0].text);
    const wtReviewJson = JSON.parse(wtReview.content[0].text) as {
      ok: boolean;
      statusShort: string;
    };
    assert.equal(wtReviewJson.ok, true);
    assert.match(wtReviewJson.statusShort, /wt-feature\.txt/);

    const wtMergeRes = await fetch(`${base}/swarm/agents/${encodeURIComponent(wtRunId)}/merge`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge', strategy: 'merge', cleanup: true }),
    });
    assert.equal(wtMergeRes.status, 200);
    const wtMergeJson = (await wtMergeRes.json()) as {
      ok: boolean;
      merged: boolean;
      conflict: boolean;
      cleanedUp: boolean;
    };
    assert.equal(wtMergeJson.ok, true);
    assert.equal(wtMergeJson.merged, true);
    assert.equal(wtMergeJson.conflict, false);
    assert.equal(fs.readFileSync(path.join(realWsDir, 'wt-feature.txt'), 'utf8').trim(), 'from-worktree-v070');

    // 9. REST POST /swarm/agents/cancel-all returns 200 cleanly when idle
    const cancelAllRes = await fetch(`${base}/swarm/agents/cancel-all`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(cancelAllRes.status, 200);
    const cancelAllJson = (await cancelAllRes.json()) as { ok: boolean; cancelled: string[] };
    assert.equal(cancelAllJson.ok, true);
  } finally {
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('v0.8.0 HubFastEngine: repo_read_files parallel read, line ranges, .env block, secret redaction, LRU cache hit & invalidation, /health fastCache, and JSON-RPC batch dispatch', async () => {
  const baseDir = makeTempDir('mcp-fast-v080-');
  const wsDir = path.join(baseDir, 'ws');
  const subDir = path.join(wsDir, 'src');
  fs.mkdirSync(subDir, { recursive: true });
  const realWsDir = fs.realpathSync(wsDir);

  const fakeGhToken = 'ghp_' + 'v080testtoken1234567890abcdefghij1234';
  fs.writeFileSync(
    path.join(realWsDir, 'alpha.txt'),
    ['alpha-line-1', 'alpha-line-2', 'alpha-line-3', 'alpha-line-4', 'alpha-line-5'].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(realWsDir, 'src', 'beta.ts'),
    `export const greeting = 'hello-v080';\nexport const leaked = '${fakeGhToken}';\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(realWsDir, '.env'), 'SECRET_KEY=top_secret_v080\n', 'utf8');

  const hub = new McpHubLeader({
    port: 0,
    registryPath: path.join(baseDir, 'empty-registry.json'),
    getAutoScanRoots: () => [realWsDir],
    isSensitiveReadAllowed: () => false,
    persistSecurityState: false,
    retryIntervalMs: 100,
  });

  const callMcp = async (port: number, name: string, args: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 100000),
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      result?: { isError?: boolean; content: Array<{ text: string }> };
    };
    assert.ok(body.result, `Expected JSON-RPC result for ${name}`);
    return body.result!;
  };

  try {
    const st = await hub.start();
    assert.equal(st.role, 'leader');
    assert.equal(st.version, '0.11.0');
    const base = `http://127.0.0.1:${st.port}`;

    // 1. repo_list_files uses fast engine ('rg' or 'node'), finds nested files, hides .env, and hits dir cache on 2nd call
    const listCall = await callMcp(st.port, 'repo_list_files', { maxDepth: 3 });
    assert.ok(!listCall.isError, listCall.content[0].text);
    const listJson = JSON.parse(listCall.content[0].text) as {
      engine: string;
      cached?: boolean;
      entries: Array<{ path: string; type: string }>;
    };
    assert.ok(listJson.engine === 'rg' || listJson.engine === 'node', `Unexpected engine: ${listJson.engine}`);
    assert.equal(listJson.cached, false);
    assert.ok(listJson.entries.some(e => e.path === 'alpha.txt' && e.type === 'file'));
    assert.ok(listJson.entries.some(e => e.path === 'src/beta.ts' && e.type === 'file'));
    assert.equal(listJson.entries.some(e => e.path === '.env'), false);

    const listCallCached = await callMcp(st.port, 'repo_list_files', { maxDepth: 3 });
    assert.ok(!listCallCached.isError, listCallCached.content[0].text);
    const listJsonCached = JSON.parse(listCallCached.content[0].text) as {
      engine: string;
      cached?: boolean;
      durationMs: number;
      entries: Array<{ path: string; type: string }>;
    };
    assert.equal(listJsonCached.cached, true);
    assert.equal(listJsonCached.durationMs, 0);
    assert.deepEqual(listJsonCached.entries, listJson.entries);

    // 2. repo_read_files parallel multi-file read + line ranges + .env blocked + secret redaction
    const batch1 = await callMcp(st.port, 'repo_read_files', {
      files: [
        { path: 'alpha.txt', startLine: 2, endLine: 4 },
        { path: 'src/beta.ts' },
        { path: '.env' },
        { path: '../outside-escape.txt' },
      ],
    });
    assert.ok(!batch1.isError, batch1.content[0].text);
    const b1 = JSON.parse(batch1.content[0].text) as {
      ok: boolean;
      count: number;
      succeeded: number;
      failed: number;
      cacheHits: number;
      redactedCount: number;
      files: Array<{
        path: string;
        ok: boolean;
        content?: string;
        startLine?: number;
        endLine?: number;
        cached?: boolean;
        error?: string;
      }>;
    };
    assert.equal(b1.ok, true);
    assert.equal(b1.count, 4);
    assert.equal(b1.succeeded, 2);
    assert.equal(b1.failed, 2);
    assert.equal(b1.cacheHits, 0);
    assert.ok(b1.redactedCount >= 1, `Expected secret redaction count >= 1, got ${b1.redactedCount}`);

    assert.equal(b1.files[0].ok, true);
    assert.equal(b1.files[0].path, 'alpha.txt');
    assert.equal(b1.files[0].startLine, 2);
    assert.equal(b1.files[0].endLine, 4);
    assert.equal(b1.files[0].content, 'alpha-line-2\nalpha-line-3\nalpha-line-4');

    assert.equal(b1.files[1].ok, true);
    assert.equal(b1.files[1].path, 'src/beta.ts');
    assert.equal(b1.files[1].content?.includes(fakeGhToken), false, 'Fake ghp_ token must be redacted');
    assert.match(b1.files[1].content ?? '', /\[REDACTED_SECRET\]/);

    assert.equal(b1.files[2].ok, false);
    assert.equal(b1.files[2].path, '.env');
    assert.match(b1.files[2].error ?? '', /allowSensitiveRead|protected/i);

    assert.equal(b1.files[3].ok, false);
    assert.match(b1.files[3].error ?? '', /Access denied|outside/i);

    // 3. Second repo_read_files call hits LRU fastCache for both valid files
    const batch2 = await callMcp(st.port, 'repo_read_files', {
      files: [
        { path: 'alpha.txt', startLine: 1, endLine: 2 },
        { path: 'src/beta.ts' },
      ],
    });
    assert.ok(!batch2.isError, batch2.content[0].text);
    const b2 = JSON.parse(batch2.content[0].text) as {
      ok: boolean;
      succeeded: number;
      cacheHits: number;
      files: Array<{ path: string; ok: boolean; cached?: boolean; content?: string }>;
    };
    assert.equal(b2.ok, true);
    assert.equal(b2.succeeded, 2);
    assert.equal(b2.cacheHits, 2);
    assert.equal(b2.files[0].cached, true);
    assert.equal(b2.files[1].cached, true);
    assert.equal(b2.files[0].content, 'alpha-line-1\nalpha-line-2');

    // Also verify single repo_read_file hits the shared fastCache
    const singleHit = await callMcp(st.port, 'repo_read_file', { path: 'alpha.txt', startLine: 1, endLine: 1 });
    assert.ok(!singleHit.isError);
    const singleHitJson = JSON.parse(singleHit.content[0].text) as { cached?: boolean; content: string };
    assert.equal(singleHitJson.cached, true);
    assert.equal(singleHitJson.content, 'alpha-line-1');

    // 4. GET /health exposes fastCache stats & security redaction/block counters
    const health1 = (await (await fetch(`${base}/health`)).json()) as {
      version: string;
      builtInTools: number;
      fastCache: { entries: number; hits: number; misses: number; totalBytes: number };
      security: { blockedPaths: number; redactedSecrets: number };
    };
    assert.equal(health1.version, '0.11.0');
    assert.equal(health1.builtInTools, 40);
    assert.ok(health1.fastCache.entries >= 2, `Expected >=2 cached entries, got ${JSON.stringify(health1.fastCache)}`);
    assert.ok(health1.fastCache.hits >= 3, `Expected >=3 cache hits, got ${JSON.stringify(health1.fastCache)}`);
    assert.ok(health1.fastCache.totalBytes > 0);
    assert.ok(health1.security.blockedPaths >= 2);
    assert.ok(health1.security.redactedSecrets >= 1);

    // 5. Mutating via repo_write_file invalidates fastCache (file + dir listing cache) immediately
    const writeRes = await callMcp(st.port, 'repo_write_file', {
      path: 'alpha.txt',
      content: 'alpha-updated-v080\nline-two\n',
    });
    assert.ok(!writeRes.isError, writeRes.content[0].text);

    const listAfterWrite = await callMcp(st.port, 'repo_list_files', { maxDepth: 3 });
    assert.ok(!listAfterWrite.isError, listAfterWrite.content[0].text);
    const listAfterWriteJson = JSON.parse(listAfterWrite.content[0].text) as { cached?: boolean };
    assert.equal(listAfterWriteJson.cached, false);

    const afterWrite = await callMcp(st.port, 'repo_read_files', {
      files: [{ path: 'alpha.txt' }],
    });
    assert.ok(!afterWrite.isError, afterWrite.content[0].text);
    const aw = JSON.parse(afterWrite.content[0].text) as {
      cacheHits: number;
      files: Array<{ ok: boolean; cached?: boolean; content?: string }>;
    };
    assert.equal(aw.cacheHits, 0);
    assert.equal(aw.files[0].ok, true);
    assert.equal(aw.files[0].cached, false);
    assert.match(aw.files[0].content ?? '', /alpha-updated-v080/);

    // 6. Parallel JSON-RPC batch dispatch over POST /mcp preserves order and write visibility
    const rpcBatchRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 'r1', method: 'tools/call', params: { name: 'repo_read_file', arguments: { path: 'alpha.txt' } } },
        { jsonrpc: '2.0', id: 'r2', method: 'tools/call', params: { name: 'repo_stat', arguments: { path: 'src/beta.ts' } } },
        { jsonrpc: '2.0', id: 'w1', method: 'tools/call', params: { name: 'repo_write_file', arguments: { path: 'alpha.txt', content: 'batch-written-v080\n' } } },
        { jsonrpc: '2.0', id: 'r3', method: 'tools/call', params: { name: 'repo_read_file', arguments: { path: 'alpha.txt' } } },
      ]),
    });
    assert.equal(rpcBatchRes.status, 200);
    const rpcBatch = (await rpcBatchRes.json()) as Array<{
      id: string;
      result?: { isError?: boolean; content: Array<{ text: string }> };
    }>;
    assert.deepEqual(rpcBatch.map(r => r.id), ['r1', 'r2', 'w1', 'r3']);
    assert.match(rpcBatch[0].result?.content[0].text ?? '', /alpha-updated-v080/);
    const statBatchJson = JSON.parse(rpcBatch[1].result?.content[0].text ?? '{}') as {
      exists?: boolean;
      type?: string;
    };
    assert.equal(statBatchJson.exists, true);
    assert.equal(statBatchJson.type, 'file');
    assert.equal(rpcBatch[2].result?.isError, undefined);
    assert.match(rpcBatch[3].result?.content[0].text ?? '', /batch-written-v080/);
  } finally {
    await hub.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
