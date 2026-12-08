#!/usr/bin/env node
import childProcess from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getDaemonLogPath,
  getDaemonPidPath,
  getDaemonStateDir,
  installUserService,
  isDaemonRunning,
  openChatInBrowser,
  removeDaemonPid,
  startDaemonBackground,
  stopDaemon,
  uninstallUserService,
  writeDaemonPid,
  type PreferredChatBrowser,
} from './daemonService.ts';
import {
  DEFAULT_HUB_SHARED_CONFIG,
  HUB_SHARED_CONFIG_KEYS,
  SUPPORTED_EDITORS,
  addWorkspaceRoot,
  getDefaultHubConfigPath,
  readHubSharedConfig,
  removeWorkspaceRoot,
  writeHubSharedConfig,
  type HubSharedConfig,
  type SharedConfigEditor,
} from './hubConfigStore.ts';
import { HubAuthManager, HubHttpError, getHubStateDir } from './hubSecurity.ts';
import { detectInstalledCliAgents } from './hubSwarmPool.ts';
import type { McpHubOptions } from './mcpHub.ts';

export const GE_HUB_CLI_VERSION = '0.10.0';

type DaemonCompatibleHubOptions = McpHubOptions & {
  hostMode?: 'vscode' | 'daemon';
  getSharedConfigPath?: () => string;
  getPreferredEditor?: () => SharedConfigEditor;
  getNvimSocket?: () => string;
  isTmuxObserverEnabled?: () => boolean;
};

export interface ParsedCliArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  const VALUE_FLAGS = new Set(['port', 'config', 'browser', 'url', 'max-cli-workers']);

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (tok === '-v') {
      flags.set('version', true);
      continue;
    }
    if (tok === '-h') {
      flags.set('help', true);
      continue;
    }
    if (tok.startsWith('--')) {
      const body = tok.slice(2);
      const eq = body.indexOf('=');
      if (eq !== -1) {
        flags.set(body.slice(0, eq), body.slice(eq + 1));
      } else if (VALUE_FLAGS.has(body) && i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        flags.set(body, argv[++i]);
      } else {
        flags.set(body, true);
      }
      continue;
    }
    positionals.push(tok);
  }
  return { positionals, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === 'string' ? val : undefined;
}

function getPortFlag(flags: Map<string, string | boolean>): number | undefined {
  const raw = getStringFlag(flags, 'port');
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new HubHttpError(400, `Invalid --port value: "${raw}"`, 'invalid_port');
  }
  const port = Number.parseInt(raw.trim(), 10);
  if (port !== 0 && (port < 1024 || port > 65535)) {
    throw new HubHttpError(400, 'Port must be 0 (ephemeral) or between 1024 and 65535', 'invalid_port');
  }
  return port;
}

function getMaxCliWorkersFlag(flags: Map<string, string | boolean>): number | undefined {
  const raw = getStringFlag(flags, 'max-cli-workers');
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new HubHttpError(400, `Invalid --max-cli-workers value: "${raw}"`, 'invalid_max_cli_workers');
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (n < 1 || n > 10) {
    throw new HubHttpError(400, '--max-cli-workers must be an integer between 1 and 10', 'invalid_max_cli_workers');
  }
  return n;
}

function resolveStateDirForCli(configPath?: string): string {
  const resolvedCfg = configPath ? path.resolve(configPath) : getDefaultHubConfigPath();
  if (process.env.GEMINI_IDE_STATE_DIR || process.env.GEMINI_IDE_CONFIG || configPath) {
    return getDaemonStateDir(resolvedCfg);
  }
  return getHubStateDir();
}

function httpGetJson(
  port: number,
  reqPath: string,
  bearerToken?: string,
  timeoutMs: number = 1500,
): Promise<{ statusCode: number; body: Record<string, unknown> | null }> {
  return new Promise(resolve => {
    const headers: Record<string, string> = {};
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const req = http.get(
      { host: '127.0.0.1', port, path: reqPath, headers, timeout: timeoutMs },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: Record<string, unknown> | null = null;
          try {
            body = JSON.parse(text) as Record<string, unknown>;
          } catch {
            body = null;
          }
          resolve({ statusCode: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', () => resolve({ statusCode: 0, body: null }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ statusCode: 0, body: null });
    });
  });
}

function findCommandOnPath(names: readonly string[]): string | null {
  const pathVal = process.env.PATH || process.env.Path || '';
  if (!pathVal) return null;
  for (const rawDir of pathVal.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          if (process.platform !== 'win32') fs.accessSync(full, fs.constants.X_OK);
          return full;
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

function detectPlatformDefaultShell(): string {
  if (process.platform === 'win32') return 'powershell';
  if (process.platform === 'darwin') {
    if (fs.existsSync('/bin/zsh') || findCommandOnPath(['zsh'])) return 'zsh';
    return findCommandOnPath(['bash']) ? 'bash' : 'sh';
  }
  if ((process.env.SHELL || '').endsWith('/zsh')) return 'zsh';
  return findCommandOnPath(['bash']) ? 'bash' : 'sh';
}

export function resolveExtensionInstallPaths(opts?: {
  firefox?: boolean;
  platform?: NodeJS.Platform;
}): { path: string; exists: boolean; xpiPath: string | null } {
  const firefox = Boolean(opts?.firefox);
  const platform = opts?.platform ?? process.platform;
  const folderName = firefox ? 'browser-extension-firefox' : 'browser-extension';
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const home = os.homedir();

  const primaryInstallDir =
    platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'GeminiEnterpriseIDE', folderName)
      : platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'GeminiEnterpriseIDE', folderName)
        : path.join(home, '.local', 'share', 'gemini-enterprise-ide', folderName);

  const candidates = [
    primaryInstallDir,
    path.join(getHubStateDir(), folderName),
    path.resolve(currentDir, '..', folderName),
    path.resolve(currentDir, '..', '..', folderName),
    path.resolve(currentDir, '..', '..', 'MCP-SuperAssistant-G', firefox ? 'dist-firefox' : 'dist'),
    path.resolve(currentDir, '..', '..', 'browser-extension-src', firefox ? 'dist-firefox' : 'dist'),
  ];

  const found = candidates.find(dir => fs.existsSync(path.join(dir, 'manifest.json')));

  let xpiPath: string | null = null;
  if (firefox) {
    const xpiSearchDirs = [
      path.dirname(primaryInstallDir),
      getHubStateDir(),
      path.resolve(currentDir, '..'),
      path.resolve(currentDir, '..', '..', 'release'),
    ];
    for (const d of xpiSearchDirs) {
      if (!fs.existsSync(d)) continue;
      try {
        const hit = fs.readdirSync(d).find(f => /^SupperAssistantGE-firefox-.*\.xpi$/i.test(f));
        if (hit) {
          xpiPath = path.join(d, hit);
          break;
        }
      } catch {
        // ignore unreadable
      }
    }
  }

  return {
    path: found ?? primaryInstallDir,
    exists: Boolean(found),
    xpiPath,
  };
}

function parseConfigValue(key: keyof HubSharedConfig, rawVal: string): HubSharedConfig[keyof HubSharedConfig] {
  const sample = DEFAULT_HUB_SHARED_CONFIG[key];
  if (typeof sample === 'boolean') {
    const low = rawVal.trim().toLowerCase();
    if (low === 'true' || low === '1' || low === 'yes' || low === 'on') return true;
    if (low === 'false' || low === '0' || low === 'no' || low === 'off') return false;
    throw new HubHttpError(400, `Expected boolean (true/false) for ${key}, got "${rawVal}"`, 'invalid_config');
  }
  if (typeof sample === 'number') {
    if (!/^\d+$/.test(rawVal.trim())) {
      throw new HubHttpError(400, `Expected integer for ${key}, got "${rawVal}"`, 'invalid_config');
    }
    return Number.parseInt(rawVal.trim(), 10);
  }
  if (Array.isArray(sample)) {
    const trimmed = rawVal.trim();
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) {
        throw new HubHttpError(400, `Expected JSON array for ${key}`, 'invalid_config');
      }
      return parsed.map(String);
    }
    return trimmed
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
  }
  return rawVal;
}

function printUsage(): void {
  console.log(`ge-hub v${GE_HUB_CLI_VERSION} — Standalone Cross-Platform Gemini Enterprise MCP Hub CLI

Usage:
  ge-hub <command> [options]

Daemon Commands:
  run [--port <n>] [--config <path>] [--no-auth] [--enable-cli-workers] [--max-cli-workers <1..10>]
                                                   Run MCP Hub in foreground (daemon hostMode)
  start [--port <n>] [--config <path>]             Start background daemon
  stop [--config <path>]                           Stop background daemon
  restart [--port <n>] [--config <path>]           Restart background daemon
  status [--json] [--port <n>] [--config <path>]   Show daemon & Hub /health status
  install-service [--dry-run]                      Install user auto-start service (LaunchAgent/systemd/Task)
  uninstall-service [--dry-run]                    Remove user auto-start service

Workspace & Config Commands:
  workspace add <dir>                              Register a workspace root (hot-reloaded)
  workspace remove <dir>                           Unregister a workspace root
  workspace list [--json]                          List configured workspaces
  config get <key>                                 Get shared config key
  config set <key> <value>                         Set shared config key (${HUB_SHARED_CONFIG_KEYS.join(', ')})
  config list [--json]                             Print full shared config
  (CLI swarm workers are disabled by default; enable with "ge-hub config set enableCliWorkers true" or --enable-cli-workers)

Tools & Diagnostics:
  open-chat [--browser auto|chrome|edge|firefox|brave|arc] [--url <url>]
  rotate-token                                     Rotate ~/.gemini-enterprise-ide/hub-token
  doctor [--json]                                  Check Node, tools, Hub, and extension paths
  extension-path [--firefox] [--json]              Print staged Chrome/Edge or Firefox extension path
  --version | -v                                   Print CLI version (${GE_HUB_CLI_VERSION})
  --help | -h                                      Show this help`);
}

async function runForegroundDaemon(flags: Map<string, string | boolean>): Promise<number> {
  const configPath = getStringFlag(flags, 'config')
    ? path.resolve(getStringFlag(flags, 'config')!)
    : getDefaultHubConfigPath();
  const stateDir = resolveStateDirForCli(configPath);
  const pidPath = getDaemonPidPath(stateDir);
  let sharedConfig = readHubSharedConfig(configPath);
  const portOverride = getPortFlag(flags);
  const targetPort = portOverride !== undefined ? portOverride : sharedConfig.port;
  const authDisabled = flags.get('no-auth') === true;
  const cliWorkersOverride = flags.get('enable-cli-workers') === true;
  const maxCliWorkersOverride = getMaxCliWorkersFlag(flags);

  const hubOptions: DaemonCompatibleHubOptions = {
    port: targetPort,
    securityStateDir: stateDir,
    ...(stateDir !== getHubStateDir() ? { registryPath: path.join(stateDir, 'registry.json') } : {}),
    persistSecurityState: true,
    requireBearerAuth: authDisabled ? false : sharedConfig.requireHubAuth,
    hostMode: 'daemon',
    getSharedConfigPath: () => configPath,
    getPreferredEditor: () => sharedConfig.editor,
    getNvimSocket: () => sharedConfig.nvimSocket,
    isTmuxObserverEnabled: () => sharedConfig.enableTmuxObserver,
    getAutoScanRoots: () => [...sharedConfig.workspaces, ...sharedConfig.autoScanRoots],
    getExtraMcpConfigPath: () => sharedConfig.extraMcpConfigPath,
    isShellToolEnabled: () => sharedConfig.enableShellTool,
    isCliWorkersEnabled: () => cliWorkersOverride || sharedConfig.enableCliWorkers,
    getMaxCliSwarmWorkers: () => maxCliWorkersOverride ?? 6,
    isSensitiveReadAllowed: () => sharedConfig.allowSensitiveRead,
    isTerminalControlEnabled: () => sharedConfig.enableTerminalControl,
    isTerminalReadOnly: () => sharedConfig.terminalReadOnly,
    log: msg => console.log(`[ge-hub] ${msg}`),
  };

  const { McpHubLeader } = await import('./mcpHub.ts');
  let pidWrittenPort = -1;
  let pidWriteChain: Promise<void> = Promise.resolve();
  const entryFile = fileURLToPath(import.meta.url);
  const queuePidWrite = (boundPort: number): Promise<void> => {
    pidWrittenPort = boundPort;
    pidWriteChain = pidWriteChain
      .then(() =>
        writeDaemonPid(
          { pid: process.pid, port: boundPort, startedAt: Date.now(), entryPath: entryFile },
          pidPath,
        ),
      )
      .catch(() => undefined);
    return pidWriteChain;
  };

  if (targetPort > 0) {
    await queuePidWrite(targetPort);
  }

  let hub: InstanceType<typeof McpHubLeader>;
  try {
    hub = new McpHubLeader({
      ...hubOptions,
      onStateChange: st => {
        if (st.role === 'leader' && st.port > 0 && st.port !== pidWrittenPort) {
          void queuePidWrite(st.port);
        }
      },
    });
  } catch (err) {
    removeDaemonPid(pidPath);
    throw err;
  }

  let status;
  try {
    status = await hub.start();
  } catch (err) {
    await pidWriteChain;
    removeDaemonPid(pidPath);
    throw err;
  }

  if (status.port !== pidWrittenPort) {
    await queuePidWrite(status.port);
  } else {
    await pidWriteChain;
  }

  // Hot-reload config.json changes (e.g. `ge-hub workspace add` or `config set`)
  const reloadConfig = async (): Promise<void> => {
    const next = readHubSharedConfig(configPath);
    const prevExtraPath = sharedConfig.extraMcpConfigPath;
    sharedConfig = next;
    if (!authDisabled) {
      hub.setRequireBearerAuth(next.requireHubAuth);
    }
    if (prevExtraPath !== next.extraMcpConfigPath) {
      await hub.reloadAggregator().catch(() => undefined);
    }
  };

  let lastConfigSig = '';
  const onWatchChange = (curr: fs.Stats): void => {
    const sig = `${curr.mtimeMs}:${curr.size}`;
    if (sig !== lastConfigSig) {
      lastConfigSig = sig;
      void reloadConfig();
    }
  };
  fs.watchFile(configPath, { interval: 500, persistent: false }, onWatchChange);

  console.log(
    `[ge-hub] Listening on http://127.0.0.1:${status.port} (version=${GE_HUB_CLI_VERSION}, hostMode=daemon, role=${status.role}, config=${configPath})`,
  );

  await new Promise<void>(resolve => {
    let shuttingDown = false;
    const shutdown = async (sig: string): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[ge-hub] Shutting down on ${sig}...`);
      try {
        fs.unwatchFile(configPath, onWatchChange);
      } catch {
        // ignore
      }
      removeDaemonPid(pidPath);
      await hub.stop().catch(() => undefined);
      resolve();
    };
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
  });

  return 0;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const { positionals, flags } = parseCliArgs(argv);

  if (flags.get('version') === true || positionals[0] === 'version') {
    console.log(GE_HUB_CLI_VERSION);
    return 0;
  }

  if (flags.get('help') === true || positionals.length === 0 || positionals[0] === 'help') {
    printUsage();
    return 0;
  }

  const cmd = positionals[0];
  const configPath = getStringFlag(flags, 'config')
    ? path.resolve(getStringFlag(flags, 'config')!)
    : getDefaultHubConfigPath();
  const stateDir = resolveStateDirForCli(configPath);
  const pidPath = getDaemonPidPath(stateDir);
  const jsonOutput = flags.get('json') === true;

  switch (cmd) {
    case 'run':
      return runForegroundDaemon(flags);

    case 'start': {
      const cfg = readHubSharedConfig(configPath);
      const port = getPortFlag(flags) ?? cfg.port;
      const res = await startDaemonBackground({ port, configPath, stateDir });
      if (jsonOutput) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.alreadyRunning) {
        console.log(`ge-hub daemon already running (pid=${res.pid}, port=${res.port})`);
      } else {
        console.log(`ge-hub daemon started (pid=${res.pid}, port=${res.port}, log=${res.logPath})`);
      }
      return 0;
    }

    case 'stop': {
      const res = await stopDaemon({ pidPath });
      if (jsonOutput) {
        console.log(JSON.stringify(res, null, 2));
      } else if (!res.wasRunning) {
        console.log('ge-hub daemon is not running.');
      } else {
        console.log(`ge-hub daemon stopped (pid=${res.pid}).`);
      }
      return res.wasRunning && !res.stopped ? 1 : 0;
    }

    case 'restart': {
      await stopDaemon({ pidPath });
      const cfg = readHubSharedConfig(configPath);
      const port = getPortFlag(flags) ?? cfg.port;
      const res = await startDaemonBackground({ port, configPath, stateDir });
      if (jsonOutput) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`ge-hub daemon restarted (pid=${res.pid}, port=${res.port}, log=${res.logPath})`);
      }
      return 0;
    }

    case 'status': {
      const cfg = readHubSharedConfig(configPath);
      const daemon = isDaemonRunning(pidPath);
      const port = getPortFlag(flags) ?? daemon.port ?? cfg.port;
      const auth = new HubAuthManager({ tokenFilePath: path.join(stateDir, 'hub-token'), enabled: true });
      let token: string | undefined;
      try {
        if (fs.existsSync(path.join(stateDir, 'hub-token'))) {
          token = auth.getToken();
        }
      } catch {
        // ignore missing token
      }
      const health = await httpGetJson(port, '/health');
      const info = token ? await httpGetJson(port, '/v1/bridge/info', token) : { statusCode: 0, body: null };
      const payload = {
        ok: health.statusCode === 200,
        version: GE_HUB_CLI_VERSION,
        port,
        daemon,
        health: health.body,
        bridgeInfoStatus: info.statusCode,
        toolCount: info.body && typeof info.body.toolCount === 'number' ? info.body.toolCount : undefined,
        configPath,
      };
      if (jsonOutput) {
        console.log(JSON.stringify(payload, null, 2));
      } else if (health.statusCode === 200 && health.body) {
        console.log(
          `MCP Hub online at http://127.0.0.1:${port} (version=${String(health.body.version)}, role=${String(health.body.role)}, tools=${String(health.body.tools)}, authRequired=${String(health.body.authRequired)}, daemonPid=${daemon.pid ?? 'none'})`,
        );
      } else {
        console.log(
          `MCP Hub offline on port ${port} (daemonRunning=${daemon.running}${daemon.pid ? `, pid=${daemon.pid}` : ''}).`,
        );
      }
      return 0;
    }

    case 'workspace': {
      const sub = positionals[1];
      if (sub === 'add') {
        const dir = positionals[2];
        if (!dir) throw new HubHttpError(400, 'Usage: ge-hub workspace add <dir>', 'missing_arg');
        const updated = await addWorkspaceRoot(dir, configPath);
        if (jsonOutput) console.log(JSON.stringify({ ok: true, workspaces: updated.workspaces }, null, 2));
        else console.log(`Added workspace (${updated.workspaces.length} total): ${updated.workspaces[updated.workspaces.length - 1]}`);
        return 0;
      }
      if (sub === 'remove' || sub === 'rm') {
        const dir = positionals[2];
        if (!dir) throw new HubHttpError(400, 'Usage: ge-hub workspace remove <dir>', 'missing_arg');
        const updated = await removeWorkspaceRoot(dir, configPath);
        if (jsonOutput) console.log(JSON.stringify({ ok: true, workspaces: updated.workspaces }, null, 2));
        else console.log(`Remaining workspaces: ${updated.workspaces.length}`);
        return 0;
      }
      if (sub === 'list' || sub === 'ls' || !sub) {
        const cfg = readHubSharedConfig(configPath);
        if (jsonOutput) {
          console.log(JSON.stringify({ workspaces: cfg.workspaces, autoScanRoots: cfg.autoScanRoots }, null, 2));
        } else if (cfg.workspaces.length === 0) {
          console.log('(no workspaces registered)');
        } else {
          for (const ws of cfg.workspaces) console.log(ws);
        }
        return 0;
      }
      throw new HubHttpError(400, `Unknown workspace subcommand: ${sub}`, 'invalid_subcommand');
    }

    case 'config': {
      const sub = positionals[1];
      if (sub === 'list' || !sub) {
        const cfg = readHubSharedConfig(configPath);
        console.log(JSON.stringify(cfg, null, 2));
        return 0;
      }
      if (sub === 'get') {
        const key = positionals[2] as keyof HubSharedConfig | undefined;
        if (!key || !HUB_SHARED_CONFIG_KEYS.includes(key)) {
          throw new HubHttpError(
            400,
            `Unknown config key "${String(key)}". Valid keys: ${HUB_SHARED_CONFIG_KEYS.join(', ')}`,
            'invalid_config_key',
          );
        }
        const cfg = readHubSharedConfig(configPath);
        const val = cfg[key];
        console.log(typeof val === 'object' ? JSON.stringify(val) : String(val));
        return 0;
      }
      if (sub === 'set') {
        const key = positionals[2] as keyof HubSharedConfig | undefined;
        const rawVal = positionals[3];
        if (!key || rawVal === undefined) {
          throw new HubHttpError(400, 'Usage: ge-hub config set <key> <value>', 'missing_arg');
        }
        if (!HUB_SHARED_CONFIG_KEYS.includes(key)) {
          throw new HubHttpError(
            400,
            `Unknown config key "${key}". Valid keys: ${HUB_SHARED_CONFIG_KEYS.join(', ')}`,
            'invalid_config_key',
          );
        }
        const parsedVal = parseConfigValue(key, rawVal);
        const updated = await writeHubSharedConfig({ [key]: parsedVal } as Partial<HubSharedConfig>, configPath);
        if (jsonOutput) {
          console.log(JSON.stringify(updated, null, 2));
        } else {
          const v = updated[key];
          console.log(`${key}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
        }
        return 0;
      }
      throw new HubHttpError(400, `Unknown config subcommand: ${sub}`, 'invalid_subcommand');
    }

    case 'open-chat': {
      const cfg = readHubSharedConfig(configPath);
      const url = getStringFlag(flags, 'url') || cfg.chatUrl;
      const browser = (getStringFlag(flags, 'browser') || 'auto') as PreferredChatBrowser;
      const allowedBrowsers = new Set(['auto', 'chrome', 'edge', 'firefox', 'brave', 'arc']);
      if (!allowedBrowsers.has(browser)) {
        throw new HubHttpError(
          400,
          `Unsupported browser "${browser}". Expected auto, chrome, edge, firefox, brave, or arc.`,
          'invalid_browser',
        );
      }
      const res = await openChatInBrowser(url, browser);
      if (jsonOutput) console.log(JSON.stringify(res, null, 2));
      else console.log(res.message);
      return 0;
    }

    case 'rotate-token': {
      const tokenPath = path.join(stateDir, 'hub-token');
      const auth = new HubAuthManager({ tokenFilePath: tokenPath, enabled: true });
      const fresh = auth.rotateToken();
      const masked = `${fresh.slice(0, 6)}...${fresh.slice(-4)}`;
      if (jsonOutput) {
        console.log(JSON.stringify({ ok: true, tokenFilePath: tokenPath, preview: masked }, null, 2));
      } else {
        console.log(`Rotated hub token at ${tokenPath} (${masked}). Restart running Hub / reconnect browser extension.`);
      }
      return 0;
    }

    case 'extension-path': {
      const firefox = flags.get('firefox') === true;
      const resolved = resolveExtensionInstallPaths({ firefox });
      if (jsonOutput) {
        console.log(JSON.stringify({ firefox, ...resolved }, null, 2));
      } else {
        console.log(resolved.path);
        if (firefox && resolved.xpiPath) {
          console.log(`xpi: ${resolved.xpiPath}`);
        }
      }
      return 0;
    }

    case 'doctor': {
      const cfg = readHubSharedConfig(configPath);
      const port = getPortFlag(flags) ?? cfg.port;
      const daemon = isDaemonRunning(pidPath);
      const health = await httpGetJson(port, '/health');
      const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
      const tokenPath = path.join(stateDir, 'hub-token');
      const win = process.platform === 'win32';
      const chromeExt = resolveExtensionInstallPaths({ firefox: false });
      const firefoxExt = resolveExtensionInstallPaths({ firefox: true });

      const tmuxExe = win ? null : findCommandOnPath(['tmux']);
      let tmuxRunning = false;
      if (tmuxExe) {
        const res = childProcess.spawnSync(tmuxExe, ['list-sessions'], { stdio: 'ignore', timeout: 1500 });
        tmuxRunning = res.status === 0;
      }

      const cliAgents = detectInstalledCliAgents();

      const report = {
        ok: nodeMajor >= 20,
        cliVersion: GE_HUB_CLI_VERSION,
        nodeVersion: process.version,
        nodeSupported: nodeMajor >= 20,
        platform: process.platform,
        arch: process.arch,
        defaultShell: detectPlatformDefaultShell(),
        tools: {
          rg: findCommandOnPath(win ? ['rg.exe'] : ['rg']),
          git: findCommandOnPath(win ? ['git.exe'] : ['git']),
          tmux: tmuxExe ? { path: tmuxExe, serverRunning: tmuxRunning } : null,
          nvim: findCommandOnPath(win ? ['nvim.exe'] : ['nvim']),
          code: findCommandOnPath(win ? ['code.cmd', 'code.exe'] : ['code']),
        },
        cliAgents,
        supportedEditors: SUPPORTED_EDITORS,
        hub: {
          port,
          reachable: health.statusCode === 200,
          health: health.body,
          daemonRunning: daemon.running,
          daemonPid: daemon.pid,
          logPath: getDaemonLogPath(stateDir),
        },
        config: {
          configPath,
          configExists: fs.existsSync(configPath),
          tokenPath,
          tokenExists: fs.existsSync(tokenPath),
          workspacesCount: cfg.workspaces.length,
          editor: cfg.editor,
          requireHubAuth: cfg.requireHubAuth,
          enableCliWorkers: cfg.enableCliWorkers,
        },
        extensionPaths: {
          chromium: chromeExt,
          firefox: firefoxExt,
        },
      };

      if (jsonOutput) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const cliSummary = cliAgents.map(a => `${a.engine}=${a.installed ? 'ok' : 'missing'}`).join(', ');
        console.log(`ge-hub doctor (v${GE_HUB_CLI_VERSION}) — ${report.platform}/${report.arch}`);
        console.log(`  Node.js:      ${report.nodeVersion} (${report.nodeSupported ? 'OK' : 'Upgrade to >=20'})`);
        console.log(`  Shell:        ${report.defaultShell}`);
        console.log(`  git / rg:     ${report.tools.git ?? 'missing'} | ${report.tools.rg ?? 'missing (JS fallback active)'}`);
        console.log(`  nvim / tmux:  ${report.tools.nvim ?? 'missing'} | ${report.tools.tmux ? `${report.tools.tmux.path} (active=${report.tools.tmux.serverRunning})` : 'missing'}`);
        console.log(`  CLI Agents:   ${cliSummary} (enableCliWorkers=${report.config.enableCliWorkers})`);
        console.log(`  Hub :${port}:     ${report.hub.reachable ? `ONLINE (${String(report.hub.health?.version ?? 'unknown')})` : 'OFFLINE'} (daemon=${report.hub.daemonRunning})`);
        console.log(`  Config:       ${report.config.configPath} (${report.config.workspacesCount} workspaces, editor=${report.config.editor})`);
        console.log(`  Chrome ext:   ${report.extensionPaths.chromium.path} (exists=${report.extensionPaths.chromium.exists})`);
        console.log(`  Firefox ext:  ${report.extensionPaths.firefox.path} (exists=${report.extensionPaths.firefox.exists})`);
      }
      return report.ok ? 0 : 1;
    }

    case 'install-service': {
      const dryRun = flags.get('dry-run') === true;
      const res = await installUserService({ configPath, stateDir, dryRun });
      if (jsonOutput) console.log(JSON.stringify(res, null, 2));
      else console.log(res.message);
      return res.ok ? 0 : 1;
    }

    case 'uninstall-service': {
      const dryRun = flags.get('dry-run') === true;
      const res = await uninstallUserService({ stateDir, dryRun });
      if (jsonOutput) console.log(JSON.stringify(res, null, 2));
      else console.log(res.message);
      return res.ok ? 0 : 1;
    }

    default:
      throw new HubHttpError(400, `Unknown command "${cmd}". Run "ge-hub --help" for usage.`, 'unknown_command');
  }
}

function isDirectEntryInvocation(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(invoked) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntryInvocation()) {
  runCli(process.argv.slice(2))
    .then(code => {
      process.exitCode = code;
    })
    .catch(err => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[ge-hub] Error: ${message}`);
      process.exitCode = 1;
    });
}
