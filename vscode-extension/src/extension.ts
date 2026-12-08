import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  DEFAULT_CHAT_SPLIT_RATIO,
  MAX_DIAGNOSTICS_ITEMS,
  MAX_REQUEST_BODY_BYTES,
  MAX_TEXT_SNIPPET_CHARS,
  buildWindowsAutoSnapScript,
  clampChatSplitRatio,
  findChatBrowserExecutable,
  findUniqueReplacement,
  generateAuthToken,
  generateInstanceId,
  getDefaultRegistryPath,
  isPathWithinOrEqual,
  normalizeLineEndings,
  readJsonBody,
  resolvePathInWorkspace,
  resolveRealPathBestEffort,
  truncateText,
  updateRegistryAtomically,
  updateRegistryAtomicallySync,
  validateChatUrl,
  verifyBearerToken,
  type RegistryFolder,
  type RegistryInstanceEntry,
} from './helpers';
import { McpHubLeader, type McpHubStatus } from './mcpHub';
import type { ExternalMcpServersMap } from './mcpAggregator';
import { redactSecrets } from './hubSecurity';
import type { TerminalSignalKind } from './hubTerminals';
import { VsCodeTerminalBridge, VsCodeTerminalError } from './vscodeTerminals';

const CONTEXT_SNIPPET_PADDING_LINES = 40;
const EDITOR_REGISTRY_DEBOUNCE_MS = 250;
const DEFAULT_SSE_PORT = 3006;
const DEFAULT_CHAT_URL = 'https://business.gemini.google';

type DiagnosticSeverityName = 'error' | 'warning' | 'info' | 'hint';

interface DiagnosticItem {
  path: string;
  line: number;
  col: number;
  severity: DiagnosticSeverityName;
  source: string;
  message: string;
}

interface ExtensionSettings {
  enableEmbeddedMcpServer: boolean;
  ssePort: number;
  chatUrl: string;
  autoScanRoots: string[];
  autoSnapSideBySide: boolean;
  chatSplitRatio: number;
  extraMcpServers: ExternalMcpServersMap;
  extraMcpConfigPath: string;
  enableShellTool: boolean;
  enableCliWorkers: boolean;
  maxCliSwarmWorkers: number;
  allowSensitiveRead: boolean;
  requireHubAuth: boolean;
  enableTerminalControl: boolean;
  terminalReadOnly: boolean;
}

class BridgeController {
  private readonly registryPath: string = getDefaultRegistryPath();
  private instanceId: string = generateInstanceId();
  private token: string = generateAuthToken();
  private server: http.Server | null = null;
  private port: number | null = null;
  private vsTerminals: VsCodeTerminalBridge;
  private hub: McpHubLeader;
  private hubStatus: McpHubStatus;
  private bridgeError: string | null = null;
  private statusBarItem: vscode.StatusBarItem;
  private chatStatusBarItem: vscode.StatusBarItem;
  private outputChannel: vscode.OutputChannel;
  private editorDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private registryWriteChain: Promise<void> = Promise.resolve();
  private hubOpChain: Promise<void> = Promise.resolve();
  private disposed: boolean = false;

  constructor(context: vscode.ExtensionContext) {
    this.outputChannel = vscode.window.createOutputChannel('Gemini Enterprise IDE Bridge');

    // Status bar item #1: Embedded MCP Hub & Bridge status
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 101);
    this.statusBarItem.command = 'vscodeMcpBridge.showStatus';

    // Status bar item #2: One-click Gemini Chat App Mode launcher
    this.chatStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.chatStatusBarItem.command = 'vscodeMcpBridge.openGeminiChat';

    const initialSettings = this.getSettings();
    this.hubStatus = {
      role: 'stopped',
      port: initialSettings.ssePort,
      activeSessions: 0,
      lastError: null,
    };

    this.vsTerminals = new VsCodeTerminalBridge({
      redactFn: text => redactSecrets(text),
      onChange: () => this.updateStatusBar(),
      log: msg => this.log(`[VsTerminals] ${msg}`),
    });

    this.hub = new McpHubLeader({
      port: initialSettings.ssePort,
      hostMode: 'vscode',
      registryPath: this.registryPath,
      getAutoScanRoots: () => this.getSettings().autoScanRoots,
      getExtraMcpServers: () => this.getSettings().extraMcpServers,
      getExtraMcpConfigPath: () => this.getSettings().extraMcpConfigPath,
      isShellToolEnabled: () => this.getSettings().enableShellTool,
      isCliWorkersEnabled: () => this.getSettings().enableCliWorkers,
      getMaxCliSwarmWorkers: () => this.getSettings().maxCliSwarmWorkers,
      isSensitiveReadAllowed: () => this.getSettings().allowSensitiveRead,
      isTerminalControlEnabled: () => this.getSettings().enableTerminalControl,
      isTerminalReadOnly: () => this.getSettings().terminalReadOnly,
      onManagedTerminalOpen: (info, writeToStdin, closeTerminal) => {
        this.vsTerminals.attachManagedMirror(info, writeToStdin, closeTerminal);
        this.updateStatusBar();
      },
      onManagedTerminalOutput: (terminalId, rawChunk) => {
        this.vsTerminals.writeToMirror(terminalId, rawChunk);
      },
      onManagedTerminalExit: (terminalId, exitCode) => {
        this.vsTerminals.markManagedMirrorExited(terminalId, exitCode);
        this.updateStatusBar();
      },
      requireBearerAuth: initialSettings.requireHubAuth,
      onStateChange: state => {
        this.hubStatus = state;
        this.updateStatusBar();
      },
      log: msg => this.log(`[McpHub] ${msg}`),
    });

    context.subscriptions.push(
      this.outputChannel,
      this.statusBarItem,
      this.chatStatusBarItem,
      vscode.commands.registerCommand('vscodeMcpBridge.openGeminiChat', () => this.openGeminiChat()),
      vscode.commands.registerCommand('vscodeMcpBridge.snapLayout', () => this.snapLayout()),
      vscode.commands.registerCommand('vscodeMcpBridge.showStatus', () => void this.showStatus()),
      vscode.commands.registerCommand('vscodeMcpBridge.restart', () => void this.restart()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.updateStatusBar();
        void this.syncRegistry();
      }),
      vscode.window.onDidChangeWindowState(() => {
        void this.syncRegistry();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.scheduleRegistrySync();
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('geminiIde')) {
          void this.handleConfigurationChanged(event);
        }
      }),
    );

    this.updateStatusBar();
    this.statusBarItem.show();
    this.chatStatusBarItem.show();
  }

  async start(): Promise<void> {
    if (this.disposed) return;

    this.bridgeError = null;
    await this.stopServerOnly();

    this.token = generateAuthToken();
    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        srv.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        srv.removeListener('error', onError);
        resolve();
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(0, '127.0.0.1');
    });

    const address = srv.address() as net.AddressInfo | null;
    if (!address || typeof address.port !== 'number') {
      srv.close();
      throw new Error('Failed to obtain ephemeral port for MCP Bridge server');
    }

    this.server = srv;
    this.port = address.port;
    this.log(`Per-window bridge listening on http://127.0.0.1:${this.port} (instance=${this.instanceId}, pid=${process.pid})`);

    await this.syncRegistry();
    await this.applyHubConfiguration();
    this.updateStatusBar();
  }

  async restart(): Promise<void> {
    try {
      await this.enqueueHubOp(async () => {
        await this.hub.stop();
        this.hubStatus = this.hub.getStatus();
      });
      await this.start();

      const settings = this.getSettings();
      const hubSummary = !settings.enableEmbeddedMcpServer
        ? 'MCP Hub disabled'
        : this.hubStatus.role === 'leader'
          ? `MCP Hub leader on 127.0.0.1:${this.hubStatus.port}`
          : this.hubStatus.role === 'standby'
            ? `MCP Hub standby worker (watching :${this.hubStatus.port})`
            : 'MCP Hub stopped';

      void vscode.window.showInformationMessage(
        `Gemini Enterprise IDE Bridge restarted (Bridge 127.0.0.1:${this.port ?? 'unknown'} | ${hubSummary}).`,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.reportError(msg);
      void vscode.window.showErrorMessage(`Gemini Enterprise IDE Bridge failed to restart: ${msg}`);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.editorDebounceTimer) {
      clearTimeout(this.editorDebounceTimer);
      this.editorDebounceTimer = null;
    }

    // Stop embedded MCP Hub first so standby windows can promote cleanly
    try {
      await this.hub.stop();
      this.hubStatus = this.hub.getStatus();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Failed to stop MCP Hub on deactivate: ${msg}`);
    }

    try {
      this.vsTerminals.dispose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Failed to dispose VS Code terminal bridge on deactivate: ${msg}`);
    }

    // Remove own instance entry synchronously so VS Code shutdown does not leave stale state
    try {
      updateRegistryAtomicallySync(this.registryPath, registry => {
        delete registry.instances[this.instanceId];
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Failed to remove registry entry on deactivate: ${msg}`);
    }

    await this.stopServerOnly();
  }

  private getSettings(): ExtensionSettings {
    const cfg = vscode.workspace.getConfiguration('geminiIde');
    const enableEmbeddedMcpServer = cfg.get<boolean>('enableEmbeddedMcpServer', true);
    const rawPort = cfg.get<number>('ssePort', DEFAULT_SSE_PORT);
    const ssePort =
      typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535
        ? rawPort
        : DEFAULT_SSE_PORT;
    const chatUrl = validateChatUrl(cfg.get<string>('chatUrl', DEFAULT_CHAT_URL), DEFAULT_CHAT_URL);
    const rawRoots = cfg.get<unknown>('autoScanRoots', []);
    const autoScanRoots = Array.isArray(rawRoots)
      ? rawRoots
          .filter((item): item is string => typeof item === 'string')
          .map(item => item.trim())
          .filter(Boolean)
      : [];
    const autoSnapSideBySide = cfg.get<boolean>('autoSnapSideBySide', true);
    const chatSplitRatio = clampChatSplitRatio(cfg.get<number>('chatSplitRatio', DEFAULT_CHAT_SPLIT_RATIO));
    const rawExtraServers = cfg.get<unknown>('extraMcpServers', {});
    const extraMcpServers: ExternalMcpServersMap =
      rawExtraServers && typeof rawExtraServers === 'object' && !Array.isArray(rawExtraServers)
        ? (rawExtraServers as ExternalMcpServersMap)
        : {};
    const rawExtraConfigPath = cfg.get<string>('extraMcpConfigPath', '');
    const extraMcpConfigPath = typeof rawExtraConfigPath === 'string' ? rawExtraConfigPath.trim() : '';
    const enableShellTool = cfg.get<boolean>('enableShellTool', false);
    const enableCliWorkers = cfg.get<boolean>('enableCliWorkers', false);
    const rawMaxCliSwarmWorkers = cfg.get<number>('maxCliSwarmWorkers', 6);
    const maxCliSwarmWorkers =
      typeof rawMaxCliSwarmWorkers === 'number' && Number.isFinite(rawMaxCliSwarmWorkers)
        ? Math.max(1, Math.min(10, Math.floor(rawMaxCliSwarmWorkers)))
        : 6;
    const allowSensitiveRead = cfg.get<boolean>('allowSensitiveRead', false);
    const requireHubAuth = cfg.get<boolean>('requireHubAuth', true);
    const enableTerminalControl = cfg.get<boolean>('enableTerminalControl', true);
    const terminalReadOnly = cfg.get<boolean>('terminalReadOnly', false);

    return {
      enableEmbeddedMcpServer,
      ssePort,
      chatUrl,
      autoScanRoots,
      autoSnapSideBySide,
      chatSplitRatio,
      extraMcpServers,
      extraMcpConfigPath,
      enableShellTool,
      enableCliWorkers,
      maxCliSwarmWorkers,
      allowSensitiveRead,
      requireHubAuth,
      enableTerminalControl,
      terminalReadOnly,
    };
  }

  private enqueueHubOp(op: () => Promise<void>): Promise<void> {
    this.hubOpChain = this.hubOpChain
      .then(op)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`[McpHub] Operation error: ${msg}`);
      });
    return this.hubOpChain;
  }

  private async applyHubConfiguration(): Promise<void> {
    await this.enqueueHubOp(async () => {
      if (this.disposed) return;

      const settings = this.getSettings();
      if (!settings.enableEmbeddedMcpServer) {
        if (this.hub.getStatus().role !== 'stopped') {
          this.log('[McpHub] Stopping embedded MCP Hub (disabled in settings)');
          await this.hub.stop();
        }
        this.hubStatus = this.hub.getStatus();
        this.updateStatusBar();
        return;
      }

      const current = this.hub.getStatus();
      if (current.role === 'stopped') {
        this.hubStatus = await this.hub.updatePort(settings.ssePort);
      } else if (current.port !== settings.ssePort) {
        this.log(`[McpHub] Updating SSE port from ${current.port} to ${settings.ssePort}`);
        this.hubStatus = await this.hub.updatePort(settings.ssePort);
      }
      this.updateStatusBar();
    });
  }

  private async handleConfigurationChanged(event: vscode.ConfigurationChangeEvent): Promise<void> {
    if (
      event.affectsConfiguration('geminiIde.enableEmbeddedMcpServer') ||
      event.affectsConfiguration('geminiIde.ssePort')
    ) {
      await this.applyHubConfiguration();
    } else if (
      event.affectsConfiguration('geminiIde.extraMcpServers') ||
      event.affectsConfiguration('geminiIde.extraMcpConfigPath')
    ) {
      await this.enqueueHubOp(async () => {
        if (this.disposed) return;
        await this.hub.reloadAggregator();
        this.hubStatus = this.hub.getStatus();
        this.updateStatusBar();
      });
    } else if (event.affectsConfiguration('geminiIde.requireHubAuth')) {
      this.hub.setRequireBearerAuth(this.getSettings().requireHubAuth);
      this.hubStatus = this.hub.getStatus();
      this.updateStatusBar();
    } else if (
      event.affectsConfiguration('geminiIde.chatUrl') ||
      event.affectsConfiguration('geminiIde.autoScanRoots') ||
      event.affectsConfiguration('geminiIde.autoSnapSideBySide') ||
      event.affectsConfiguration('geminiIde.chatSplitRatio') ||
      event.affectsConfiguration('geminiIde.enableShellTool') ||
      event.affectsConfiguration('geminiIde.enableCliWorkers') ||
      event.affectsConfiguration('geminiIde.maxCliSwarmWorkers') ||
      event.affectsConfiguration('geminiIde.allowSensitiveRead') ||
      event.affectsConfiguration('geminiIde.enableTerminalControl') ||
      event.affectsConfiguration('geminiIde.terminalReadOnly')
    ) {
      this.updateStatusBar();
    }
  }

  private getPrimaryWorkspaceHint(): string {
    const folders = this.getWorkspaceFolders();
    if (folders.length > 0 && folders[0].name) {
      return folders[0].name;
    }
    return vscode.workspace.name || '';
  }

  private launchBrowserDirectly(browser: { name: string; executable: string }, chatUrl: string): void {
    try {
      this.log(`Launching ${browser.name} App Mode: ${browser.executable} --app=${chatUrl}`);
      const child = childProcess.spawn(browser.executable, [`--app=${chatUrl}`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', err => {
        this.log(`Failed to launch ${browser.name}: ${err.message}`);
        void vscode.window.showErrorMessage(`Failed to open ${browser.name}: ${err.message}`);
      });
      child.unref();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Failed to spawn ${browser.name}: ${msg}`);
      void vscode.window.showErrorMessage(`Failed to open ${browser.name}: ${msg}`);
    }
  }

  private spawnWindowsAutoSnap(options: { notifyResult?: boolean }): void {
    const settings = this.getSettings();
    const workspaceHint = this.getPrimaryWorkspaceHint();
    const script = buildWindowsAutoSnapScript(settings.chatSplitRatio, workspaceHint);
    const scriptPath = path.join(os.tmpdir(), 'gemini-ide-snap.ps1');

    try {
      fs.writeFileSync(scriptPath, script, 'utf8');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Failed to write Windows auto-snap script (${scriptPath}): ${msg}`);
      if (options.notifyResult) {
        void vscode.window.showWarningMessage(`Failed to prepare auto-snap script: ${msg}`);
      }
      return;
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GEMINI_IDE_SNAP_HINT: workspaceHint,
      ...(options.notifyResult ? { GEMINI_IDE_SNAP_POLL_ATTEMPTS: '4' } : {}),
    };

    try {
      this.log(
        `Running Windows side-by-side auto-snap (ratio=${settings.chatSplitRatio.toFixed(2)}, script=${scriptPath}, hint=${workspaceHint || '(none)'})`,
      );
      const child = childProcess.spawn(
        'powershell.exe',
        ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        {
          detached: false,
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
          env,
        },
      );

      let stderrBuf = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += chunk.slice(0, 4096 - stderrBuf.length);
        }
      });

      child.on('error', err => {
        this.log(`Windows auto-snap helper failed to start: ${err.message}`);
        if (options.notifyResult) {
          void vscode.window.showWarningMessage(`Failed to snap windows: ${err.message}`);
        }
      });

      child.on('exit', code => {
        const errText = stderrBuf.trim();
        if (errText.length > 0) {
          this.log(`Windows auto-snap stderr: ${errText}`);
        }
        if (code === 2) {
          this.log('Windows auto-snap did not find a Gemini Enterprise App Mode window within timeout (exit 2).');
          if (options.notifyResult) {
            void vscode.window.showInformationMessage(
              'No open Gemini Enterprise App Mode window found to snap. Click "Gemini Chat" on the Status Bar first.',
            );
          }
        } else if (code !== 0) {
          this.log(`Windows auto-snap exited with code ${code ?? 'null'}`);
        }
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Failed to spawn Windows auto-snap helper: ${msg}`);
      if (options.notifyResult) {
        void vscode.window.showWarningMessage(`Failed to snap windows: ${msg}`);
      }
    }
  }

  private openGeminiChat(): void {
    const settings = this.getSettings();
    const browser = findChatBrowserExecutable();
    if (!browser) {
      this.log('Could not find Microsoft Edge or Google Chrome to launch Gemini Chat');
      void vscode.window.showWarningMessage(
        'Could not find Microsoft Edge or Google Chrome. Install Edge/Chrome or open ' +
          settings.chatUrl +
          ' manually in your browser.',
      );
      return;
    }

    // Always launch the browser App Mode window directly from Node first so
    // clicking Gemini Chat never stalls or depends on PowerShell window matching.
    this.launchBrowserDirectly(browser, settings.chatUrl);

    if (process.platform === 'win32' && settings.autoSnapSideBySide) {
      this.spawnWindowsAutoSnap({ notifyResult: false });
    }
  }

  private snapLayout(): void {
    if (process.platform !== 'win32') {
      void vscode.window.showInformationMessage(
        'Side-by-side Auto-Snap is currently supported on Windows only.',
      );
      return;
    }
    this.spawnWindowsAutoSnap({ notifyResult: true });
  }

  private async stopServerOnly(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.port = null;
    if (!srv) return;

    await new Promise<void>(resolve => {
      if (typeof srv.closeAllConnections === 'function') {
        srv.closeAllConnections();
      }
      srv.close(() => resolve());
    });
  }

  private async showStatus(): Promise<void> {
    const settings = this.getSettings();
    const liveStatus = this.hub.getStatus();
    this.hubStatus = liveStatus;
    const folders = this.getWorkspaceFolders();
    const folderNames = folders.length > 0 ? folders.map(f => f.name).join(', ') : '(none)';
    const hubLine = !settings.enableEmbeddedMcpServer
      ? 'Disabled (geminiIde.enableEmbeddedMcpServer = false)'
      : liveStatus.role === 'leader'
        ? `Leader on http://127.0.0.1:${liveStatus.port}/mcp & /sse (${liveStatus.activeSessions} active session${liveStatus.activeSessions === 1 ? '' : 's'})`
        : liveStatus.role === 'standby'
          ? `Standby Worker (another VS Code window owns :${liveStatus.port}; auto-failover active)`
          : `Stopped${liveStatus.lastError ? ` (${liveStatus.lastError})` : ''}`;

    const sec = liveStatus.security;
    const secLine = sec
      ? `Auth: ${liveStatus.authRequired ? 'ON' : 'OFF'} | Sensitive Read: ${settings.allowSensitiveRead ? 'ON' : 'OFF'} | Blocked Origins: ${sec.blockedOrigins}, Auth: ${sec.blockedAuth}, Paths: ${sec.blockedPaths} | Redacted: ${sec.redactedSecrets}`
      : `Auth: ${settings.requireHubAuth ? 'ON' : 'OFF'} | Sensitive Read: ${settings.allowSensitiveRead ? 'ON' : 'OFF'}`;
    const jobs = liveStatus.jobs;
    const jobsLine = jobs
      ? `${jobs.running} running, ${jobs.queued} queued (${jobs.total} tracked) | Undo snapshots: ${liveStatus.undoCount ?? 0}`
      : `Undo snapshots: ${liveStatus.undoCount ?? 0}`;

    const termCounts = this.vsTerminals.getCounts();
    const managedCount = liveStatus.terminals?.managed ?? termCounts.managedMirrors;
    const terminalModeLabel = !settings.enableTerminalControl
      ? 'Control: OFF'
      : settings.terminalReadOnly
        ? 'Control: ON (Read-Only)'
        : 'Control: ON (Read/Write)';
    const terminalsLine = `${managedCount} managed · ${termCounts.vscodeTerminals} VS Code | ${terminalModeLabel}`;

    const bridgeLine =
      this.port !== null
        ? `Listening on 127.0.0.1:${this.port} (PID ${process.pid})`
        : `Not running${this.bridgeError ? ` (${this.bridgeError})` : ''}`;

    interface StatusPickItem extends vscode.QuickPickItem {
      action?: 'chat' | 'snap' | 'restart' | 'settings' | 'output';
    }

    const codePct = Math.round((1 - settings.chatSplitRatio) * 100);
    const chatPct = Math.round(settings.chatSplitRatio * 100);

    const items: StatusPickItem[] = [
      {
        label: '$(sparkle) Open Gemini Chat Window',
        description: settings.chatUrl,
        action: 'chat',
      },
      {
        label: '$(split-horizontal) Snap VS Code & Gemini Side-by-Side',
        description: `${codePct}/${chatPct} layout (Windows)`,
        action: 'snap',
      },
      {
        label: '$(refresh) Restart Bridge & MCP Hub',
        description: 'Rebind localhost ports and refresh registry',
        action: 'restart',
      },
      {
        label: '$(gear) Configure Gemini IDE Settings',
        description: `autoScanRoots: ${settings.autoScanRoots.length} | port: ${settings.ssePort}`,
        action: 'settings',
      },
      {
        label: '$(output) Show Extension Output Log',
        description: 'View bridge and MCP Hub diagnostics',
        action: 'output',
      },
      {
        label: 'Status Summary',
        kind: vscode.QuickPickItemKind.Separator,
      },
      {
        label: `$(radio-tower) MCP Hub: ${hubLine}`,
      },
      {
        label: `$(shield) Security: ${secLine}`,
      },
      {
        label: `$(tasks-list-unordered) Jobs & Undo: ${jobsLine}`,
      },
      {
        label: `$(terminal) Terminals: ${terminalsLine}`,
      },
      {
        label: `$(plug) Window Bridge: ${bridgeLine}`,
      },
      {
        label: `$(folder-opened) Workspace Folders (${folders.length}): ${folderNames}`,
      },
      ...((this.hubStatus.extraServers?.length ?? 0) > 0
        ? [
            {
              label: `$(extensions) Extra MCP Servers (${this.hubStatus.extraServers!.filter(s => s.status === 'connected').length}/${this.hubStatus.extraServers!.length} connected): ${this.hubStatus.extraServers!.map(s => `${s.name}:${s.status}`).join(', ')}`,
            },
          ]
        : []),
    ];

    const picked = await vscode.window.showQuickPick(items, {
      title: 'Gemini Enterprise IDE Bridge Status',
      placeHolder: 'Choose an action or inspect live Hub & Bridge status',
    });

    if (!picked?.action) return;
    switch (picked.action) {
      case 'chat':
        this.openGeminiChat();
        break;
      case 'snap':
        this.snapLayout();
        break;
      case 'restart':
        await this.restart();
        break;
      case 'settings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'geminiIde');
        break;
      case 'output':
        this.outputChannel.show(true);
        break;
    }
  }

  private updateStatusBar(): void {
    const settings = this.getSettings();
    const folderCount = this.getWorkspaceFolders().length;

    if (!settings.enableEmbeddedMcpServer) {
      this.statusBarItem.text = '$(plug) MCP Off';
    } else if (this.hubStatus.role === 'leader') {
      this.statusBarItem.text = `$(plug) MCP :${this.hubStatus.port}`;
    } else if (this.hubStatus.role === 'standby') {
      this.statusBarItem.text = '$(plug) MCP Worker';
    } else {
      this.statusBarItem.text = '$(plug) MCP Off';
    }

    const sec = this.hubStatus.security;
    const jobs = this.hubStatus.jobs;
    const termCounts = this.vsTerminals.getCounts();
    const managedCount = this.hubStatus.terminals?.managed ?? termCounts.managedMirrors;
    const terminalMode = !settings.enableTerminalControl
      ? 'Disabled'
      : settings.terminalReadOnly
        ? 'Read-Only'
        : 'Enabled';
    const tooltipLines = [
      'Gemini Enterprise IDE Bridge',
      !settings.enableEmbeddedMcpServer
        ? 'MCP Hub: Disabled'
        : this.hubStatus.role === 'leader'
          ? `MCP Hub: Leader (http://127.0.0.1:${this.hubStatus.port}/mcp & /sse)`
          : this.hubStatus.role === 'standby'
            ? `MCP Hub: Standby Worker (watching :${this.hubStatus.port})`
            : `MCP Hub: Stopped${this.hubStatus.lastError ? ` (${this.hubStatus.lastError})` : ''}`,
      `Active sessions: ${this.hubStatus.activeSessions} | Auth: ${this.hubStatus.authRequired ?? settings.requireHubAuth ? 'ON' : 'OFF'}`,
      `Terminals: ${managedCount} managed · ${termCounts.vscodeTerminals} VS Code (${terminalMode})`,
      ...(sec
        ? [`Security: blocked origins=${sec.blockedOrigins}, auth=${sec.blockedAuth}, paths=${sec.blockedPaths}, redacted=${sec.redactedSecrets}`]
        : []),
      ...(jobs
        ? [`Jobs: ${jobs.running} running, ${jobs.queued} queued | Undo snapshots: ${this.hubStatus.undoCount ?? 0}`]
        : []),
      this.port !== null
        ? `Window Bridge: 127.0.0.1:${this.port}`
        : `Window Bridge: ${this.bridgeError ? `Error (${this.bridgeError})` : 'Starting...'}`,
      `Workspace folders: ${folderCount}${settings.autoScanRoots.length > 0 ? ` (+${settings.autoScanRoots.length} scan root${settings.autoScanRoots.length === 1 ? '' : 's'})` : ''}`,
      'Click for status and actions',
    ];
    this.statusBarItem.tooltip = tooltipLines.join('\n');

    this.chatStatusBarItem.text = '$(sparkle) Gemini Chat';
    const snapHint =
      process.platform === 'win32' && settings.autoSnapSideBySide
        ? `\nAuto-Snap: ${Math.round((1 - settings.chatSplitRatio) * 100)}/${Math.round(settings.chatSplitRatio * 100)} side-by-side`
        : '';
    this.chatStatusBarItem.tooltip = `Open Gemini Enterprise Chat in Edge App Mode\n${settings.chatUrl}${snapHint}`;
  }

  private scheduleRegistrySync(): void {
    if (this.disposed) return;
    if (this.editorDebounceTimer) {
      clearTimeout(this.editorDebounceTimer);
    }
    this.editorDebounceTimer = setTimeout(() => {
      this.editorDebounceTimer = null;
      void this.syncRegistry();
    }, EDITOR_REGISTRY_DEBOUNCE_MS);
  }

  private syncRegistry(): Promise<void> {
    if (this.disposed || this.port === null) {
      return Promise.resolve();
    }

    const entry: RegistryInstanceEntry = {
      id: this.instanceId,
      pid: process.pid,
      port: this.port,
      token: this.token,
      folders: this.getWorkspaceFolders(),
      activeFile: this.getActiveFilePath(),
      focused: vscode.window.state.focused,
      updatedAt: Date.now(),
    };

    this.registryWriteChain = this.registryWriteChain
      .then(async () => {
        if (this.disposed) return;
        await updateRegistryAtomically(this.registryPath, registry => {
          registry.instances[this.instanceId] = entry;
        });
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`Registry update failed: ${msg}`);
      });

    return this.registryWriteChain;
  }

  private getWorkspaceFolders(): RegistryFolder[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders
      .filter(folder => folder.uri.scheme === 'file')
      .map(folder => ({
        name: folder.name,
        path: folder.uri.fsPath,
      }));
  }

  private getWorkspaceFolderPaths(): string[] {
    return this.getWorkspaceFolders().map(folder => folder.path);
  }

  private getActiveFilePath(): string | null {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== 'file') {
      return null;
    }
    return editor.document.uri.fsPath;
  }

  private getOpenTabPaths(): string[] {
    const seen = new Set<string>();
    const tabs: string[] = [];

    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        let uri: vscode.Uri | undefined;
        if (tab.input instanceof vscode.TabInputText) {
          uri = tab.input.uri;
        } else if (tab.input instanceof vscode.TabInputTextDiff) {
          uri = tab.input.modified;
        }

        if (uri && uri.scheme === 'file' && !seen.has(uri.fsPath)) {
          seen.add(uri.fsPath);
          tabs.push(uri.fsPath);
        }
      }
    }

    return tabs;
  }

  // --- HTTP request dispatcher ---

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      // Reject any browser cross-origin request immediately
      if (req.headers.origin !== undefined) {
        this.sendJson(res, 403, { error: 'Origin header is not allowed' });
        return;
      }

      // Enforce per-instance Bearer token on every endpoint
      if (!verifyBearerToken(req.headers.authorization, this.token)) {
        this.sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${this.port ?? 0}`);
      const pathname = parsedUrl.pathname;

      if (method === 'GET' && pathname === '/health') {
        this.handleHealth(res);
        return;
      }
      if (method === 'GET' && pathname === '/state') {
        this.handleState(res);
        return;
      }
      if (method === 'GET' && pathname === '/diagnostics') {
        this.handleDiagnostics(parsedUrl, res);
        return;
      }
      if (method === 'POST' && pathname === '/open-file') {
        await this.handleOpenFile(req, res);
        return;
      }
      if (method === 'POST' && pathname === '/apply-edit') {
        await this.handleApplyEdit(req, res);
        return;
      }
      if (method === 'GET' && pathname === '/terminals') {
        await this.handleListTerminals(res);
        return;
      }
      if (method === 'POST' && pathname === '/terminals/run') {
        await this.handleRunTerminal(req, res);
        return;
      }
      if (method === 'POST' && pathname === '/terminals/send') {
        await this.handleSendTerminal(req, res);
        return;
      }
      if (method === 'POST' && pathname === '/terminals/read') {
        await this.handleReadTerminal(req, res);
        return;
      }
      if (method === 'POST' && pathname === '/terminals/close') {
        await this.handleCloseTerminal(req, res);
        return;
      }

      this.sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
    } catch (err: unknown) {
      if (err instanceof VsCodeTerminalError) {
        if (!res.headersSent) {
          this.sendJson(res, err.statusCode, { ok: false, error: err.message });
        }
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Unhandled HTTP error: ${msg}`);
      if (!res.headersSent) {
        this.sendJson(res, 500, { error: 'Internal server error' });
      }
    }
  }

  private handleHealth(res: http.ServerResponse): void {
    this.sendJson(res, 200, {
      ok: true,
      id: this.instanceId,
      pid: process.pid,
      folders: this.getWorkspaceFolders(),
    });
  }

  private handleState(res: http.ServerResponse): void {
    const editor = vscode.window.activeTextEditor;
    let activeEditor: {
      path: string;
      languageId: string;
      lineCount: number;
      selection: {
        startLine: number;
        endLine: number;
        startCol: number;
        endCol: number;
        text: string;
      };
      contextSnippet: string;
    } | null = null;

    if (editor && editor.document.uri.scheme === 'file') {
      const doc = editor.document;
      const sel = editor.selection;
      const selectedText = truncateText(doc.getText(sel), MAX_TEXT_SNIPPET_CHARS);

      const snippetStartLine = Math.max(0, sel.start.line - CONTEXT_SNIPPET_PADDING_LINES);
      const snippetEndLine = Math.max(
        0,
        Math.min(doc.lineCount - 1, sel.end.line + CONTEXT_SNIPPET_PADDING_LINES),
      );
      const snippetRange = new vscode.Range(
        snippetStartLine,
        0,
        snippetEndLine,
        doc.lineAt(snippetEndLine).text.length,
      );
      const contextSnippet = truncateText(doc.getText(snippetRange), MAX_TEXT_SNIPPET_CHARS);

      activeEditor = {
        path: doc.uri.fsPath,
        languageId: doc.languageId,
        lineCount: doc.lineCount,
        selection: {
          startLine: sel.start.line + 1,
          endLine: sel.end.line + 1,
          startCol: sel.start.character + 1,
          endCol: sel.end.character + 1,
          text: selectedText,
        },
        contextSnippet,
      };
    }

    this.sendJson(res, 200, {
      id: this.instanceId,
      focused: vscode.window.state.focused,
      folders: this.getWorkspaceFolders(),
      activeEditor,
      openTabs: this.getOpenTabPaths(),
    });
  }

  private handleDiagnostics(parsedUrl: URL, res: http.ServerResponse): void {
    const severityParam = (parsedUrl.searchParams.get('severity') || 'all').toLowerCase();
    if (severityParam !== 'all' && severityParam !== 'error' && severityParam !== 'warning') {
      this.sendJson(res, 400, { error: 'severity must be one of: all, error, warning' });
      return;
    }

    const folderPaths = this.getWorkspaceFolderPaths();
    const realWorkspaceRoots = folderPaths.map(folder => resolveRealPathBestEffort(folder));

    const pathFilterRaw = parsedUrl.searchParams.get('path');
    let resolvedFilterPath: string | null = null;
    if (pathFilterRaw !== null && pathFilterRaw.trim().length > 0) {
      const jailed = resolvePathInWorkspace(pathFilterRaw, folderPaths);
      if (!jailed.ok) {
        this.sendJson(res, jailed.statusCode, { error: jailed.error });
        return;
      }
      resolvedFilterPath = jailed.resolvedPath;
    }

    const openTabRealPaths =
      realWorkspaceRoots.length === 0
        ? new Set(this.getOpenTabPaths().map(tabPath => resolveRealPathBestEffort(tabPath)))
        : null;

    const matched: DiagnosticItem[] = [];
    for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
      if (uri.scheme !== 'file') continue;

      const fileRealPath = resolveRealPathBestEffort(uri.fsPath);
      if (resolvedFilterPath) {
        if (!isPathWithinOrEqual(fileRealPath, resolvedFilterPath)) {
          continue;
        }
      } else if (realWorkspaceRoots.length > 0) {
        const insideWorkspace = realWorkspaceRoots.some(root => isPathWithinOrEqual(fileRealPath, root));
        if (!insideWorkspace) continue;
      } else if (openTabRealPaths && !openTabRealPaths.has(fileRealPath)) {
        continue;
      }

      for (const diag of diagnostics) {
        const severity = this.mapSeverity(diag.severity);
        if (severityParam === 'error' && severity !== 'error') continue;
        if (severityParam === 'warning' && severity !== 'warning') continue;

        matched.push({
          path: uri.fsPath,
          line: diag.range.start.line + 1,
          col: diag.range.start.character + 1,
          severity,
          source: diag.source || '',
          message: diag.message,
        });
      }
    }

    const severityRank: Record<DiagnosticSeverityName, number> = {
      error: 0,
      warning: 1,
      info: 2,
      hint: 3,
    };
    matched.sort((a, b) => {
      const rankDiff = severityRank[a.severity] - severityRank[b.severity];
      if (rankDiff !== 0) return rankDiff;
      const pathDiff = a.path.localeCompare(b.path);
      if (pathDiff !== 0) return pathDiff;
      return a.line - b.line || a.col - b.col;
    });

    this.sendJson(res, 200, {
      total: matched.length,
      items: matched.slice(0, MAX_DIAGNOSTICS_ITEMS),
    });
  }

  private async handleOpenFile(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const bodyResult = await readJsonBody(req, MAX_REQUEST_BODY_BYTES);
    if (!bodyResult.ok) {
      this.sendJson(res, bodyResult.statusCode, { error: bodyResult.error });
      return;
    }

    const { path: rawPath, line, column } = bodyResult.data;
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      this.sendJson(res, 400, { error: 'path must be a non-empty string' });
      return;
    }

    if (line !== undefined && (typeof line !== 'number' || !Number.isInteger(line) || line < 1)) {
      this.sendJson(res, 400, { error: 'line must be a positive 1-based integer' });
      return;
    }
    if (column !== undefined && (typeof column !== 'number' || !Number.isInteger(column) || column < 1)) {
      this.sendJson(res, 400, { error: 'column must be a positive 1-based integer' });
      return;
    }

    const jailed = resolvePathInWorkspace(rawPath, this.getWorkspaceFolderPaths());
    if (!jailed.ok) {
      this.sendJson(res, jailed.statusCode, { error: jailed.error });
      return;
    }

    if (!this.isExistingRegularFile(jailed.resolvedPath)) {
      this.sendJson(res, 404, { error: 'Target file does not exist' });
      return;
    }

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(jailed.resolvedPath));
    const editor = await vscode.window.showTextDocument(doc, { preview: false });

    if (typeof line === 'number') {
      const zeroLine = Math.min(Math.max(1, line), doc.lineCount) - 1;
      const lineLen = doc.lineAt(zeroLine).text.length;
      const zeroCol = typeof column === 'number' ? Math.min(Math.max(1, column) - 1, lineLen) : 0;
      const pos = new vscode.Position(zeroLine, zeroCol);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    }

    this.sendJson(res, 200, {
      ok: true,
      path: jailed.resolvedPath,
      line: editor.selection.active.line + 1,
      column: editor.selection.active.character + 1,
    });
  }

  private async handleApplyEdit(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const bodyResult = await readJsonBody(req, MAX_REQUEST_BODY_BYTES);
    if (!bodyResult.ok) {
      this.sendJson(res, bodyResult.statusCode, { error: bodyResult.error });
      return;
    }

    const { path: rawPath, oldText, newText, startLine, endLine, save } = bodyResult.data;

    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      this.sendJson(res, 400, { error: 'path must be a non-empty string' });
      return;
    }
    if (typeof newText !== 'string') {
      this.sendJson(res, 400, { error: 'newText must be a string' });
      return;
    }
    if (save !== undefined && typeof save !== 'boolean') {
      this.sendJson(res, 400, { error: 'save must be a boolean when provided' });
      return;
    }

    const hasOldText = oldText !== undefined;
    const hasLineRange = startLine !== undefined || endLine !== undefined;

    if (hasOldText && hasLineRange) {
      this.sendJson(res, 400, { error: 'Provide either oldText or startLine/endLine, not both' });
      return;
    }
    if (!hasOldText && !hasLineRange) {
      this.sendJson(res, 400, { error: 'Provide either oldText or startLine/endLine' });
      return;
    }

    const jailed = resolvePathInWorkspace(rawPath, this.getWorkspaceFolderPaths());
    if (!jailed.ok) {
      this.sendJson(res, jailed.statusCode, { error: jailed.error });
      return;
    }

    if (!this.isExistingRegularFile(jailed.resolvedPath)) {
      this.sendJson(res, 404, { error: 'Target file does not exist' });
      return;
    }

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(jailed.resolvedPath));
    const isCrlf = doc.eol === vscode.EndOfLine.CRLF;

    let targetRange: vscode.Range;
    let replacementText: string;
    let mode: 'oldText' | 'lineRange';

    if (hasOldText) {
      if (typeof oldText !== 'string' || oldText.length === 0) {
        this.sendJson(res, 400, { error: 'oldText must be a non-empty string' });
        return;
      }

      const match = findUniqueReplacement(doc.getText(), oldText, newText, isCrlf);
      if (!match.ok) {
        this.sendJson(res, 400, { error: match.error });
        return;
      }

      targetRange = new vscode.Range(
        doc.positionAt(match.startOffset),
        doc.positionAt(match.endOffset),
      );
      replacementText = match.normalizedNewText;
      mode = 'oldText';
    } else {
      if (
        typeof startLine !== 'number' ||
        typeof endLine !== 'number' ||
        !Number.isInteger(startLine) ||
        !Number.isInteger(endLine)
      ) {
        this.sendJson(res, 400, { error: 'startLine and endLine must both be 1-based integers' });
        return;
      }
      if (startLine < 1 || endLine < startLine || endLine > doc.lineCount) {
        this.sendJson(res, 400, {
          error: `Line range [${startLine}, ${endLine}] is out of bounds (file has ${doc.lineCount} lines)`,
        });
        return;
      }

      const startPos = new vscode.Position(startLine - 1, 0);
      const endPos = new vscode.Position(endLine - 1, doc.lineAt(endLine - 1).text.length);
      targetRange = new vscode.Range(startPos, endPos);
      replacementText = normalizeLineEndings(newText, isCrlf);
      mode = 'lineRange';
    }

    const workspaceEdit = new vscode.WorkspaceEdit();
    workspaceEdit.replace(doc.uri, targetRange, replacementText);
    const applied = await vscode.workspace.applyEdit(workspaceEdit);

    if (!applied) {
      this.sendJson(res, 500, { error: 'VS Code failed to apply workspace edit' });
      return;
    }

    const shouldSave = save !== false;
    const saved = shouldSave ? await doc.save() : false;

    this.sendJson(res, 200, {
      ok: true,
      path: jailed.resolvedPath,
      applied: true,
      saved,
      mode,
      replacedRange: {
        startLine: targetRange.start.line + 1,
        endLine: targetRange.end.line + 1,
      },
      lineCount: doc.lineCount,
    });
  }

  private assertTerminalControlAllowed(requireWrite: boolean): void {
    const settings = this.getSettings();
    if (!settings.enableTerminalControl) {
      throw new VsCodeTerminalError(
        403,
        'Terminal control is disabled (enable geminiIde.enableTerminalControl in VS Code Settings).',
      );
    }
    if (requireWrite && settings.terminalReadOnly) {
      throw new VsCodeTerminalError(
        403,
        'Terminal tools are in read-only mode (disable geminiIde.terminalReadOnly to run commands or send input).',
      );
    }
  }

  private async handleListTerminals(res: http.ServerResponse): Promise<void> {
    this.assertTerminalControlAllowed(false);
    const terminals = await this.vsTerminals.listUserTerminals();
    this.sendJson(res, 200, { ok: true, terminals });
  }

  private async handleRunTerminal(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.assertTerminalControlAllowed(true);
    const bodyResult = await readJsonBody(req, MAX_REQUEST_BODY_BYTES);
    if (!bodyResult.ok) {
      this.sendJson(res, bodyResult.statusCode, { ok: false, error: bodyResult.error });
      return;
    }

    const { terminalId, command, waitMs, waitForPattern } = bodyResult.data;
    if (typeof terminalId !== 'string' || terminalId.trim().length === 0) {
      this.sendJson(res, 400, { ok: false, error: 'terminalId must be a non-empty string' });
      return;
    }
    if (typeof command !== 'string' || command.trim().length === 0) {
      this.sendJson(res, 400, { ok: false, error: 'command must be a non-empty string' });
      return;
    }

    const result = await this.vsTerminals.runInUserTerminal(terminalId, command, {
      waitMs: typeof waitMs === 'number' ? waitMs : undefined,
      waitForPattern: typeof waitForPattern === 'string' ? waitForPattern : undefined,
    });
    this.sendJson(res, 200, result);
  }

  private async handleSendTerminal(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.assertTerminalControlAllowed(true);
    const bodyResult = await readJsonBody(req, MAX_REQUEST_BODY_BYTES);
    if (!bodyResult.ok) {
      this.sendJson(res, bodyResult.statusCode, { ok: false, error: bodyResult.error });
      return;
    }

    const { terminalId, text, appendNewline, signal, waitMs } = bodyResult.data;
    if (typeof terminalId !== 'string' || terminalId.trim().length === 0) {
      this.sendJson(res, 400, { ok: false, error: 'terminalId must be a non-empty string' });
      return;
    }

    const result = await this.vsTerminals.sendToUserTerminal(terminalId, {
      text: typeof text === 'string' ? text : undefined,
      appendNewline: typeof appendNewline === 'boolean' ? appendNewline : undefined,
      signal: typeof signal === 'string' ? (signal as TerminalSignalKind) : undefined,
      waitMs: typeof waitMs === 'number' ? waitMs : undefined,
    });
    this.sendJson(res, 200, result);
  }

  private async handleReadTerminal(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.assertTerminalControlAllowed(false);
    const bodyResult = await readJsonBody(req, MAX_REQUEST_BODY_BYTES);
    if (!bodyResult.ok) {
      this.sendJson(res, bodyResult.statusCode, { ok: false, error: bodyResult.error });
      return;
    }

    const { terminalId, sinceOffset, lastLines, waitMs, waitForPattern, rawAnsi } = bodyResult.data;
    if (typeof terminalId !== 'string' || terminalId.trim().length === 0) {
      this.sendJson(res, 400, { ok: false, error: 'terminalId must be a non-empty string' });
      return;
    }

    const result = await this.vsTerminals.readUserTerminalOutput(terminalId, {
      sinceOffset: typeof sinceOffset === 'number' ? sinceOffset : undefined,
      lastLines: typeof lastLines === 'number' ? lastLines : undefined,
      waitMs: typeof waitMs === 'number' ? waitMs : undefined,
      waitForPattern: typeof waitForPattern === 'string' ? waitForPattern : undefined,
      rawAnsi: typeof rawAnsi === 'boolean' ? rawAnsi : undefined,
    });
    this.sendJson(res, 200, result);
  }

  private async handleCloseTerminal(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.assertTerminalControlAllowed(true);
    const bodyResult = await readJsonBody(req, MAX_REQUEST_BODY_BYTES);
    if (!bodyResult.ok) {
      this.sendJson(res, bodyResult.statusCode, { ok: false, error: bodyResult.error });
      return;
    }

    const { terminalId } = bodyResult.data;
    if (typeof terminalId !== 'string' || terminalId.trim().length === 0) {
      this.sendJson(res, 400, { ok: false, error: 'terminalId must be a non-empty string' });
      return;
    }

    const result = await this.vsTerminals.closeUserTerminal(terminalId);
    this.sendJson(res, 200, result);
  }

  private mapSeverity(severity: vscode.DiagnosticSeverity): DiagnosticSeverityName {
    switch (severity) {
      case vscode.DiagnosticSeverity.Error:
        return 'error';
      case vscode.DiagnosticSeverity.Warning:
        return 'warning';
      case vscode.DiagnosticSeverity.Information:
        return 'info';
      case vscode.DiagnosticSeverity.Hint:
      default:
        return 'hint';
    }
  }

  private isExistingRegularFile(filePath: string): boolean {
    try {
      return fs.statSync(filePath).isFile();
    } catch {
      return false;
    }
  }

  private sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
    };
    if (statusCode === 413) {
      headers['Connection'] = 'close';
    }
    res.writeHead(statusCode, headers);
    res.end(body);
  }

  public reportError(message: string): void {
    this.bridgeError = message;
    this.log(`Error: ${message}`);
    this.updateStatusBar();
  }

  private log(message: string): void {
    this.outputChannel.appendLine(`[${new Date().toISOString()}] ${message}`);
  }
}

let activeController: BridgeController | null = null;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const controller = new BridgeController(context);
  activeController = controller;

  try {
    await controller.start();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    controller.reportError(msg);
    void vscode.window.showErrorMessage(`Gemini Enterprise IDE Bridge failed to start: ${msg}`);
  }
}

export async function deactivate(): Promise<void> {
  const controller = activeController;
  activeController = null;
  if (controller) {
    await controller.dispose();
  }
}
