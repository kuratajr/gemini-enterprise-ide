import childProcess from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProcessAlive, validateChatUrl } from './helpers.ts';
import { getDefaultHubConfigPath } from './hubConfigStore.ts';
import { killProcessTree } from './hubExecAndJobs.ts';
import { HubHttpError, atomicWriteFile, getHubStateDir } from './hubSecurity.ts';

export const DAEMON_LAUNCHD_LABEL = 'com.gemini-enterprise-ide.hub';
export const DAEMON_SYSTEMD_UNIT = 'gemini-enterprise-ide-hub.service';
export const DAEMON_WIN_TASK_NAME = 'GeminiEnterpriseIDE-Hub';

export interface DaemonPidRecord {
  pid: number;
  port?: number;
  startedAt?: number;
  entryPath?: string;
}

export function getDaemonStateDir(configPath?: string): string {
  const override = process.env.GEMINI_IDE_STATE_DIR;
  if (typeof override === 'string' && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  if (configPath && configPath.trim().length > 0) {
    return path.dirname(path.resolve(configPath.trim()));
  }
  if (process.env.GEMINI_IDE_CONFIG && process.env.GEMINI_IDE_CONFIG.trim().length > 0) {
    return path.dirname(path.resolve(process.env.GEMINI_IDE_CONFIG.trim()));
  }
  return getHubStateDir();
}

export function getDaemonPidPath(stateDir?: string): string {
  return path.join(stateDir ?? getDaemonStateDir(), 'daemon.pid');
}

export function getDaemonLogPath(stateDir?: string): string {
  return path.join(stateDir ?? getDaemonStateDir(), 'daemon.log');
}

export function readDaemonPid(pidPath: string = getDaemonPidPath()): DaemonPidRecord | null {
  try {
    const raw = fs.readFileSync(pidPath, 'utf8').trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) {
      const pid = Number.parseInt(raw, 10);
      return Number.isInteger(pid) && pid > 0 ? { pid } : null;
    }
    const parsed = JSON.parse(raw) as Partial<DaemonPidRecord>;
    if (!parsed || typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return {
      pid: parsed.pid,
      ...(typeof parsed.port === 'number' ? { port: parsed.port } : {}),
      ...(typeof parsed.startedAt === 'number' ? { startedAt: parsed.startedAt } : {}),
      ...(typeof parsed.entryPath === 'string' ? { entryPath: parsed.entryPath } : {}),
    };
  } catch {
    return null;
  }
}

export async function writeDaemonPid(record: DaemonPidRecord, pidPath: string = getDaemonPidPath()): Promise<void> {
  await fs.promises.mkdir(path.dirname(pidPath), { recursive: true, mode: 0o700 });
  await atomicWriteFile(pidPath, `${JSON.stringify(record, null, 2)}\n`);
}

export function removeDaemonPid(pidPath: string = getDaemonPidPath()): void {
  try {
    fs.unlinkSync(pidPath);
  } catch {
    // already absent
  }
}

export function isDaemonRunning(pidPath: string = getDaemonPidPath()): {
  running: boolean;
  pid: number | null;
  port?: number;
} {
  const rec = readDaemonPid(pidPath);
  if (!rec) return { running: false, pid: null };
  if (!isProcessAlive(rec.pid)) return { running: false, pid: null };
  return { running: true, pid: rec.pid, ...(rec.port !== undefined ? { port: rec.port } : {}) };
}

export function resolveDaemonEntryPath(preferredEntry?: string): { entryPath: string; needsStripTypes: boolean } {
  if (preferredEntry && preferredEntry.trim().length > 0) {
    const abs = path.resolve(preferredEntry.trim());
    return { entryPath: abs, needsStripTypes: /\.ts$/i.test(abs) };
  }
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  const candidates = [
    path.join(currentDir, 'ge-hub.mjs'),
    path.resolve(currentDir, '..', 'out', 'ge-hub.mjs'),
    path.join(currentDir, 'geHubCli.ts'),
    path.resolve(currentDir, '..', 'src', 'geHubCli.ts'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { entryPath: candidate, needsStripTypes: /\.ts$/i.test(candidate) };
    }
  }
  return { entryPath: path.resolve(currentDir, '..', 'out', 'ge-hub.mjs'), needsStripTypes: false };
}

function probeLoopbackHealth(port: number, timeoutMs: number = 600): Promise<boolean> {
  return new Promise(resolve => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/health', timeout: timeoutMs },
      res => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

export async function startDaemonBackground(opts?: {
  cliEntry?: string;
  port?: number;
  configPath?: string;
  stateDir?: string;
  waitMs?: number;
}): Promise<{
  started: boolean;
  alreadyRunning: boolean;
  pid: number;
  port: number;
  logPath: string;
}> {
  const configPath = opts?.configPath ? path.resolve(opts.configPath) : getDefaultHubConfigPath();
  const stateDir = opts?.stateDir ?? getDaemonStateDir(configPath);
  const pidPath = getDaemonPidPath(stateDir);
  const logPath = getDaemonLogPath(stateDir);
  const port = opts?.port ?? 3006;

  const existing = isDaemonRunning(pidPath);
  if (existing.running && existing.pid !== null) {
    return {
      started: false,
      alreadyRunning: true,
      pid: existing.pid,
      port: existing.port ?? port,
      logPath,
    };
  }

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const { entryPath, needsStripTypes } = resolveDaemonEntryPath(opts?.cliEntry);
  if (!fs.existsSync(entryPath)) {
    throw new HubHttpError(500, `Daemon entrypoint not found: ${entryPath}`, 'daemon_entry_missing');
  }

  const args: string[] = [
    ...(needsStripTypes ? ['--experimental-strip-types'] : []),
    entryPath,
    'run',
    '--port',
    String(port),
    '--config',
    configPath,
  ];

  const logFd = fs.openSync(logPath, 'a', 0o600);
  let child: childProcess.ChildProcess;
  try {
    child = childProcess.spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      shell: false,
      env: {
        ...process.env,
        GEMINI_IDE_CONFIG: configPath,
        GEMINI_IDE_STATE_DIR: stateDir,
      },
    });
  } finally {
    fs.closeSync(logFd);
  }

  const pid = child.pid;
  if (!pid || pid <= 0) {
    throw new HubHttpError(500, 'Failed to spawn ge-hub daemon process', 'daemon_spawn_failed');
  }

  let exitedEarly: number | null = null;
  child.once('exit', code => {
    exitedEarly = code ?? 1;
  });
  child.unref();

  const waitMs = Math.max(500, Math.min(15_000, Math.floor(opts?.waitMs ?? 5000)));
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (exitedEarly !== null) {
      throw new HubHttpError(
        500,
        `ge-hub daemon exited prematurely (code ${exitedEarly}). Check log: ${logPath}`,
        'daemon_exited_early',
      );
    }
    const rec = readDaemonPid(pidPath);
    const activePort = rec?.port ?? port;
    if (rec !== null && isProcessAlive(rec.pid) && activePort > 0 && (await probeLoopbackHealth(activePort))) {
      return { started: true, alreadyRunning: false, pid: rec.pid, port: activePort, logPath };
    }
    await new Promise(r => setTimeout(r, 80));
  }

  return {
    started: isProcessAlive(pid),
    alreadyRunning: false,
    pid,
    port: readDaemonPid(pidPath)?.port ?? port,
    logPath,
  };
}

export async function stopDaemon(opts?: {
  pidPath?: string;
  timeoutMs?: number;
}): Promise<{ stopped: boolean; wasRunning: boolean; pid: number | null }> {
  const pidPath = opts?.pidPath ?? getDaemonPidPath();
  const rec = readDaemonPid(pidPath);
  if (!rec) {
    removeDaemonPid(pidPath);
    return { stopped: false, wasRunning: false, pid: null };
  }
  const pid = rec.pid;
  if (!isProcessAlive(pid)) {
    removeDaemonPid(pidPath);
    return { stopped: false, wasRunning: false, pid: null };
  }

  const timeoutMs = Math.max(500, Math.min(15_000, Math.floor(opts?.timeoutMs ?? 4000)));
  if (process.platform === 'win32') {
    try {
      childProcess.spawnSync('taskkill', ['/T', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 2000,
      });
    } catch {
      // ignore
    }
    const softDeadline = Date.now() + Math.min(1200, Math.floor(timeoutMs / 2));
    while (isProcessAlive(pid) && Date.now() < softDeadline) {
      await new Promise(r => setTimeout(r, 80));
    }
    if (isProcessAlive(pid)) {
      killProcessTree(pid);
    }
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already exited
    }
    const deadline = Date.now() + timeoutMs;
    while (isProcessAlive(pid) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 80));
    }
    if (isProcessAlive(pid)) {
      killProcessTree(pid);
    }
  }

  await new Promise(r => setTimeout(r, 80));
  const stillAlive = isProcessAlive(pid);
  if (!stillAlive) {
    removeDaemonPid(pidPath);
  }
  return { stopped: !stillAlive, wasRunning: true, pid };
}

// ---------------------------------------------------------------------------
// OS Service Descriptor Generators & Installer / Uninstaller
// ---------------------------------------------------------------------------

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderLaunchAgentPlist(opts: {
  label?: string;
  nodeExe: string;
  cliEntry: string;
  configPath: string;
  logDir: string;
}): string {
  const label = opts.label || DAEMON_LAUNCHD_LABEL;
  const stdoutLog = path.posix.join(opts.logDir.replace(/\\/g, '/'), 'daemon.stdout.log');
  const stderrLog = path.posix.join(opts.logDir.replace(/\\/g, '/'), 'daemon.stderr.log');
  const programArgs = [opts.nodeExe, opts.cliEntry, 'run', '--config', opts.configPath];
  const argLines = programArgs.map(a => `      <string>${escapeXml(a)}</string>`).join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argLines,
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(stdoutLog)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(stderrLog)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function escapeSystemdArg(arg: string): string {
  const escaped = arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function formatSystemdArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  const escaped = arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

export function renderSystemdUserUnit(opts: {
  nodeExe: string;
  cliEntry: string;
  configPath: string;
  logDir?: string;
}): string {
  const execParts = [
    escapeSystemdArg(opts.nodeExe),
    escapeSystemdArg(opts.cliEntry),
    'run',
    '--config',
    escapeSystemdArg(opts.configPath),
  ].join(' ');
  const lines = [
    '[Unit]',
    'Description=Gemini Enterprise IDE Standalone MCP Hub Daemon',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execParts}`,
    'Restart=on-failure',
    'RestartSec=3',
    ...(opts.logDir ? [`Environment=${formatSystemdArg(`GEMINI_IDE_STATE_DIR=${opts.logDir}`)}`] : []),
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ];
  return lines.join('\n');
}

export function buildWindowsTaskSchedulerArgs(opts: {
  taskName?: string;
  nodeExe: string;
  cliEntry: string;
  configPath: string;
  launcherCmdPath?: string;
}): { taskName: string; commandLine: string; createArgs: string[]; deleteArgs: string[] } {
  const taskName = opts.taskName || DAEMON_WIN_TASK_NAME;
  const commandLine = opts.launcherCmdPath
    ? `"${opts.launcherCmdPath}"`
    : `"${opts.nodeExe}" "${opts.cliEntry}" run --config "${opts.configPath}"`;
  return {
    taskName,
    commandLine,
    createArgs: ['/Create', '/TN', taskName, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F', '/TR', commandLine],
    deleteArgs: ['/Delete', '/TN', taskName, '/F'],
  };
}

export async function installUserService(opts?: {
  nodeExe?: string;
  cliEntry?: string;
  configPath?: string;
  stateDir?: string;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
}): Promise<{
  ok: boolean;
  platform: string;
  serviceType: 'launchd' | 'systemd' | 'schtasks';
  target: string;
  content?: string;
  message: string;
}> {
  const platform = opts?.platform ?? process.platform;
  const nodeExe = opts?.nodeExe ?? process.execPath;
  const configPath = opts?.configPath ? path.resolve(opts.configPath) : getDefaultHubConfigPath();
  const stateDir = opts?.stateDir ?? getDaemonStateDir(configPath);
  const cliEntry = opts?.cliEntry ?? resolveDaemonEntryPath().entryPath;

  if (platform === 'darwin') {
    const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${DAEMON_LAUNCHD_LABEL}.plist`);
    const content = renderLaunchAgentPlist({ nodeExe, cliEntry, configPath, logDir: stateDir });
    if (!opts?.dryRun) {
      await fs.promises.mkdir(path.dirname(plistPath), { recursive: true, mode: 0o755 });
      await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
      await atomicWriteFile(plistPath, content);
      childProcess.spawnSync('launchctl', ['unload', plistPath], { stdio: 'ignore', timeout: 4000 });
      const res = childProcess.spawnSync('launchctl', ['load', '-w', plistPath], {
        encoding: 'utf8',
        timeout: 5000,
      });
      if (res.status !== 0) {
        return {
          ok: false,
          platform,
          serviceType: 'launchd',
          target: plistPath,
          content,
          message: `Wrote ${plistPath} but launchctl load failed: ${(res.stderr || '').trim()}`,
        };
      }
    }
    return {
      ok: true,
      platform,
      serviceType: 'launchd',
      target: plistPath,
      content,
      message: opts?.dryRun ? `Dry-run LaunchAgent plist for ${plistPath}` : `Installed LaunchAgent ${plistPath}`,
    };
  }

  if (platform === 'win32') {
    const launcherCmdPath = path.join(stateDir, 'ge-hub-service.cmd');
    const launcherBody = `@echo off\r\n"${nodeExe}" "${cliEntry}" run --config "${configPath}"\r\n`;
    const task = buildWindowsTaskSchedulerArgs({ nodeExe, cliEntry, configPath, launcherCmdPath });
    if (!opts?.dryRun) {
      await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
      await atomicWriteFile(launcherCmdPath, launcherBody);
      const res = childProcess.spawnSync('schtasks.exe', task.createArgs, {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 8000,
      });
      if (res.status !== 0) {
        return {
          ok: false,
          platform,
          serviceType: 'schtasks',
          target: task.taskName,
          content: launcherBody,
          message: `schtasks /Create failed: ${(res.stderr || res.stdout || '').trim()}`,
        };
      }
    }
    return {
      ok: true,
      platform,
      serviceType: 'schtasks',
      target: task.taskName,
      content: launcherBody,
      message: opts?.dryRun
        ? `Dry-run Windows Scheduled Task ${task.taskName}`
        : `Installed Scheduled Task ${task.taskName}`,
    };
  }

  // Linux / POSIX systemd --user
  const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', DAEMON_SYSTEMD_UNIT);
  const content = renderSystemdUserUnit({ nodeExe, cliEntry, configPath, logDir: stateDir });
  if (!opts?.dryRun) {
    await fs.promises.mkdir(path.dirname(unitPath), { recursive: true, mode: 0o755 });
    await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
    await atomicWriteFile(unitPath, content);
    childProcess.spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 5000 });
    const res = childProcess.spawnSync('systemctl', ['--user', 'enable', '--now', DAEMON_SYSTEMD_UNIT], {
      encoding: 'utf8',
      timeout: 8000,
    });
    if (res.status !== 0) {
      return {
        ok: false,
        platform,
        serviceType: 'systemd',
        target: unitPath,
        content,
        message: `Wrote ${unitPath} but systemctl --user enable failed: ${(res.stderr || '').trim()}`,
      };
    }
  }
  return {
    ok: true,
    platform,
    serviceType: 'systemd',
    target: unitPath,
    content,
    message: opts?.dryRun ? `Dry-run systemd user unit ${unitPath}` : `Installed systemd user service ${unitPath}`,
  };
}

export async function uninstallUserService(opts?: {
  stateDir?: string;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
}): Promise<{ ok: boolean; platform: string; target: string; message: string }> {
  const platform = opts?.platform ?? process.platform;
  const stateDir = opts?.stateDir ?? getDaemonStateDir();

  if (platform === 'darwin') {
    const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${DAEMON_LAUNCHD_LABEL}.plist`);
    if (!opts?.dryRun) {
      childProcess.spawnSync('launchctl', ['unload', plistPath], { stdio: 'ignore', timeout: 4000 });
      await fs.promises.unlink(plistPath).catch(() => undefined);
    }
    return {
      ok: true,
      platform,
      target: plistPath,
      message: opts?.dryRun ? `Dry-run uninstall LaunchAgent ${plistPath}` : `Removed LaunchAgent ${plistPath}`,
    };
  }

  if (platform === 'win32') {
    const launcherCmdPath = path.join(stateDir, 'ge-hub-service.cmd');
    const task = buildWindowsTaskSchedulerArgs({
      nodeExe: process.execPath,
      cliEntry: 'ge-hub.mjs',
      configPath: getDefaultHubConfigPath(),
      launcherCmdPath,
    });
    if (!opts?.dryRun) {
      childProcess.spawnSync('schtasks.exe', task.deleteArgs, {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      await fs.promises.unlink(launcherCmdPath).catch(() => undefined);
    }
    return {
      ok: true,
      platform,
      target: task.taskName,
      message: opts?.dryRun
        ? `Dry-run uninstall Scheduled Task ${task.taskName}`
        : `Removed Scheduled Task ${task.taskName}`,
    };
  }

  const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', DAEMON_SYSTEMD_UNIT);
  if (!opts?.dryRun) {
    childProcess.spawnSync('systemctl', ['--user', 'disable', '--now', DAEMON_SYSTEMD_UNIT], {
      stdio: 'ignore',
      timeout: 5000,
    });
    await fs.promises.unlink(unitPath).catch(() => undefined);
    childProcess.spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 5000 });
  }
  return {
    ok: true,
    platform,
    target: unitPath,
    message: opts?.dryRun ? `Dry-run uninstall systemd unit ${unitPath}` : `Removed systemd user service ${unitPath}`,
  };
}

// ---------------------------------------------------------------------------
// Cross-platform Chat Launcher
// ---------------------------------------------------------------------------

export type PreferredChatBrowser = 'auto' | 'chrome' | 'edge' | 'firefox' | 'brave' | 'arc';

function findExeInPath(names: readonly string[]): string | null {
  const pathStr = process.env.PATH || process.env.Path || '';
  if (!pathStr) return null;
  for (const rawDir of pathStr.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const bin of names) {
      const candidate = path.join(dir, bin);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

function firstExistingFile(paths: readonly string[]): string | null {
  for (const p of paths) {
    if (!p) continue;
    try {
      if (fs.statSync(p).isFile() || fs.statSync(p).isDirectory()) return p;
    } catch {
      // continue
    }
  }
  return null;
}

function spawnDetached(exe: string, args: string[]): void {
  const child = childProcess.spawn(exe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: false,
  });
  child.unref();
}

export async function openChatInBrowser(
  url: string,
  preferredBrowser: PreferredChatBrowser = 'auto',
): Promise<{ ok: boolean; browser: string; url: string; method: string; message: string }> {
  const safeUrl = validateChatUrl(url);
  const pref = preferredBrowser || 'auto';
  const platform = process.platform;

  if (platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    const edge =
      firstExistingFile([
        path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        localApp ? path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
      ]) ?? findExeInPath(['msedge.exe']);

    const chrome =
      firstExistingFile([
        path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        localApp ? path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      ]) ?? findExeInPath(['chrome.exe']);

    const brave =
      firstExistingFile([
        path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        localApp ? path.join(localApp, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') : '',
      ]) ?? findExeInPath(['brave.exe']);

    const firefox =
      firstExistingFile([
        path.join(pf, 'Mozilla Firefox', 'firefox.exe'),
        path.join(pf86, 'Mozilla Firefox', 'firefox.exe'),
        localApp ? path.join(localApp, 'Mozilla Firefox', 'firefox.exe') : '',
      ]) ?? findExeInPath(['firefox.exe']);

    const order: Array<{ kind: string; exe: string | null; isAppMode: boolean }> =
      pref === 'chrome'
        ? [{ kind: 'Google Chrome', exe: chrome, isAppMode: true }]
        : pref === 'edge'
          ? [{ kind: 'Microsoft Edge', exe: edge, isAppMode: true }]
          : pref === 'brave'
            ? [{ kind: 'Brave', exe: brave, isAppMode: true }]
            : pref === 'firefox'
              ? [{ kind: 'Mozilla Firefox', exe: firefox, isAppMode: false }]
              : [
                  { kind: 'Microsoft Edge', exe: edge, isAppMode: true },
                  { kind: 'Google Chrome', exe: chrome, isAppMode: true },
                  { kind: 'Brave', exe: brave, isAppMode: true },
                  { kind: 'Mozilla Firefox', exe: firefox, isAppMode: false },
                ];

    const picked = order.find(item => item.exe !== null);
    if (picked?.exe) {
      const args = picked.isAppMode ? [`--app=${safeUrl}`] : ['-new-tab', safeUrl];
      spawnDetached(picked.exe, args);
      return {
        ok: true,
        browser: picked.kind,
        url: safeUrl,
        method: picked.isAppMode ? 'app-mode' : 'browser-tab',
        message: `Opened ${safeUrl} in ${picked.kind}`,
      };
    }
    if (pref !== 'auto') {
      throw new HubHttpError(404, `Preferred browser "${pref}" was not found on Windows`, 'browser_not_found');
    }
    spawnDetached('rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl]);
    return {
      ok: true,
      browser: 'System Default',
      url: safeUrl,
      method: 'default-handler',
      message: `Opened ${safeUrl} via Windows default handler`,
    };
  }

  if (platform === 'darwin') {
    const candidates: Array<{ key: string; appName: string; appPath: string; supportsAppFlag: boolean }> = [
      { key: 'chrome', appName: 'Google Chrome', appPath: '/Applications/Google Chrome.app', supportsAppFlag: true },
      { key: 'edge', appName: 'Microsoft Edge', appPath: '/Applications/Microsoft Edge.app', supportsAppFlag: true },
      { key: 'brave', appName: 'Brave Browser', appPath: '/Applications/Brave Browser.app', supportsAppFlag: true },
      { key: 'arc', appName: 'Arc', appPath: '/Applications/Arc.app', supportsAppFlag: false },
      { key: 'firefox', appName: 'Firefox', appPath: '/Applications/Firefox.app', supportsAppFlag: false },
    ];
    const filtered = pref === 'auto' ? candidates : candidates.filter(c => c.key === pref);
    const picked = filtered.find(c => fs.existsSync(c.appPath));
    if (picked) {
      const args = picked.supportsAppFlag
        ? ['-na', picked.appName, '--args', `--app=${safeUrl}`]
        : ['-a', picked.appName, safeUrl];
      spawnDetached('open', args);
      return {
        ok: true,
        browser: picked.appName,
        url: safeUrl,
        method: picked.supportsAppFlag ? 'open-app-mode' : 'open-a',
        message: `Opened ${safeUrl} in ${picked.appName}`,
      };
    }
    if (pref !== 'auto') {
      throw new HubHttpError(404, `Preferred browser "${pref}" not found in /Applications`, 'browser_not_found');
    }
    spawnDetached('open', [safeUrl]);
    return { ok: true, browser: 'System Default', url: safeUrl, method: 'open', message: `Opened ${safeUrl}` };
  }

  // Linux / BSD
  const linuxMap: Array<{ key: string; label: string; bins: string[]; appMode: boolean }> = [
    { key: 'chrome', label: 'Google Chrome', bins: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'], appMode: true },
    { key: 'edge', label: 'Microsoft Edge', bins: ['microsoft-edge', 'microsoft-edge-stable'], appMode: true },
    { key: 'brave', label: 'Brave', bins: ['brave-browser', 'brave'], appMode: true },
    { key: 'firefox', label: 'Mozilla Firefox', bins: ['firefox', 'firefox-esr'], appMode: false },
  ];
  const filtered = pref === 'auto' ? linuxMap : linuxMap.filter(item => item.key === pref);
  for (const item of filtered) {
    const exe = findExeInPath(item.bins);
    if (exe) {
      spawnDetached(exe, item.appMode ? [`--app=${safeUrl}`] : ['-new-tab', safeUrl]);
      return {
        ok: true,
        browser: item.label,
        url: safeUrl,
        method: item.appMode ? 'app-mode' : 'browser-tab',
        message: `Opened ${safeUrl} in ${item.label}`,
      };
    }
  }
  if (pref !== 'auto') {
    throw new HubHttpError(404, `Preferred browser "${pref}" was not found on PATH`, 'browser_not_found');
  }
  spawnDetached('xdg-open', [safeUrl]);
  return { ok: true, browser: 'System Default', url: safeUrl, method: 'xdg-open', message: `Opened ${safeUrl}` };
}
