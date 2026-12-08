import fs from 'node:fs';
import path from 'node:path';
import { validateChatUrl } from './helpers.ts';
import {
  HubHttpError,
  atomicWriteFile,
  getHubStateDir,
  validateRawPathHygiene,
} from './hubSecurity.ts';

export const SUPPORTED_EDITORS = [
  'auto',
  'vscode',
  'cursor',
  'nvim',
  'vim',
  'idea',
  'webstorm',
  'pycharm',
  'zed',
  'subl',
  'none',
] as const;

export type SharedConfigEditor = (typeof SUPPORTED_EDITORS)[number];

const SUPPORTED_EDITOR_SET = new Set<string>(SUPPORTED_EDITORS);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export interface HubSharedConfig {
  port: number;
  workspaces: string[];
  autoScanRoots: string[];
  editor: SharedConfigEditor;
  nvimSocket: string;
  enableTmuxObserver: boolean;
  enableTerminalControl: boolean;
  terminalReadOnly: boolean;
  enableShellTool: boolean;
  enableCliWorkers: boolean;
  allowSensitiveRead: boolean;
  requireHubAuth: boolean;
  extraMcpConfigPath: string;
  chatUrl: string;
}

export const DEFAULT_HUB_SHARED_CONFIG: Readonly<HubSharedConfig> = Object.freeze({
  port: 3006,
  workspaces: [],
  autoScanRoots: [],
  editor: 'auto',
  nvimSocket: '',
  enableTmuxObserver: true,
  enableTerminalControl: true,
  terminalReadOnly: false,
  enableShellTool: false,
  enableCliWorkers: false,
  allowSensitiveRead: false,
  requireHubAuth: true,
  extraMcpConfigPath: '',
  chatUrl: 'https://business.gemini.google',
});

export const HUB_SHARED_CONFIG_KEYS = Object.keys(DEFAULT_HUB_SHARED_CONFIG) as Array<keyof HubSharedConfig>;

export function getDefaultHubConfigPath(): string {
  const override = process.env.GEMINI_IDE_CONFIG;
  if (typeof override === 'string' && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(getHubStateDir(), 'config.json');
}

function resolveConfigPath(configPath?: string): string {
  return configPath && configPath.trim().length > 0 ? path.resolve(configPath.trim()) : getDefaultHubConfigPath();
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizePathList(raw: unknown, strict: boolean): string[] {
  if (!Array.isArray(raw)) {
    if (strict && raw !== undefined) {
      throw new HubHttpError(400, 'Expected an array of directory paths', 'invalid_config');
    }
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      if (strict) throw new HubHttpError(400, 'Workspace path entries must be non-empty strings', 'invalid_config');
      continue;
    }
    try {
      validateRawPathHygiene(item.trim());
    } catch (err) {
      if (strict) throw err;
      continue;
    }
    const resolved = path.resolve(item.trim());
    const key = normalizePathKey(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(resolved);
    }
  }
  return out;
}

function sanitizeOptionalString(raw: unknown, field: string, strict: boolean): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    if (strict) throw new HubHttpError(400, `${field} must be a string`, 'invalid_config');
    return '';
  }
  const trimmed = raw.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) {
    if (strict) throw new HubHttpError(400, `${field} contains forbidden control characters`, 'invalid_config');
    return '';
  }
  return trimmed;
}

export function normalizeHubSharedConfig(raw: unknown, strict: boolean = false): HubSharedConfig {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

  let port = DEFAULT_HUB_SHARED_CONFIG.port;
  if (obj.port !== undefined) {
    if (typeof obj.port === 'number' && Number.isInteger(obj.port) && obj.port >= 1024 && obj.port <= 65535) {
      port = obj.port;
    } else if (strict) {
      throw new HubHttpError(400, 'port must be an integer between 1024 and 65535', 'invalid_config');
    }
  }

  let editor: SharedConfigEditor = DEFAULT_HUB_SHARED_CONFIG.editor;
  if (obj.editor !== undefined) {
    if (typeof obj.editor === 'string' && SUPPORTED_EDITOR_SET.has(obj.editor.trim())) {
      editor = obj.editor.trim() as SharedConfigEditor;
    } else if (strict) {
      throw new HubHttpError(
        400,
        `editor must be one of: ${SUPPORTED_EDITORS.join(', ')}`,
        'invalid_config',
      );
    }
  }

  const pickBool = (key: keyof HubSharedConfig, fallback: boolean): boolean => {
    const val = obj[key];
    if (val === undefined) return fallback;
    if (typeof val === 'boolean') return val;
    if (strict) {
      throw new HubHttpError(400, `${String(key)} must be a boolean`, 'invalid_config');
    }
    return fallback;
  };

  let chatUrl = DEFAULT_HUB_SHARED_CONFIG.chatUrl;
  if (obj.chatUrl !== undefined) {
    if (typeof obj.chatUrl !== 'string') {
      if (strict) throw new HubHttpError(400, 'chatUrl must be a URL string', 'invalid_config');
    } else {
      const validated = validateChatUrl(obj.chatUrl, '');
      if (!validated) {
        if (strict) throw new HubHttpError(400, 'chatUrl must be a valid http:// or https:// URL', 'invalid_config');
      } else {
        chatUrl = validated;
      }
    }
  }

  return {
    port,
    workspaces: normalizePathList(obj.workspaces, strict),
    autoScanRoots: normalizePathList(obj.autoScanRoots, strict),
    editor,
    nvimSocket: sanitizeOptionalString(obj.nvimSocket, 'nvimSocket', strict),
    enableTmuxObserver: pickBool('enableTmuxObserver', DEFAULT_HUB_SHARED_CONFIG.enableTmuxObserver),
    enableTerminalControl: pickBool('enableTerminalControl', DEFAULT_HUB_SHARED_CONFIG.enableTerminalControl),
    terminalReadOnly: pickBool('terminalReadOnly', DEFAULT_HUB_SHARED_CONFIG.terminalReadOnly),
    enableShellTool: pickBool('enableShellTool', DEFAULT_HUB_SHARED_CONFIG.enableShellTool),
    enableCliWorkers: pickBool('enableCliWorkers', DEFAULT_HUB_SHARED_CONFIG.enableCliWorkers),
    allowSensitiveRead: pickBool('allowSensitiveRead', DEFAULT_HUB_SHARED_CONFIG.allowSensitiveRead),
    requireHubAuth: pickBool('requireHubAuth', DEFAULT_HUB_SHARED_CONFIG.requireHubAuth),
    extraMcpConfigPath: sanitizeOptionalString(obj.extraMcpConfigPath, 'extraMcpConfigPath', strict),
    chatUrl,
  };
}

export function readHubSharedConfig(configPath?: string): HubSharedConfig {
  const target = resolveConfigPath(configPath);
  try {
    const text = fs.readFileSync(target, 'utf8');
    const parsed = JSON.parse(text) as unknown;
    return normalizeHubSharedConfig(parsed, false);
  } catch {
    return normalizeHubSharedConfig({}, false);
  }
}

export async function writeHubSharedConfig(
  patch: Partial<HubSharedConfig>,
  configPath?: string,
): Promise<HubSharedConfig> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new HubHttpError(400, 'Config patch must be a JSON object', 'invalid_config');
  }
  const target = resolveConfigPath(configPath);
  const current = readHubSharedConfig(target);
  const merged = normalizeHubSharedConfig({ ...current, ...patch }, true);
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await atomicWriteFile(target, `${JSON.stringify(merged, null, 2)}\n`);
  return merged;
}

function resolveExistingDirectory(dirPath: string): string {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
    throw new HubHttpError(400, 'Workspace path must be a non-empty string', 'invalid_path');
  }
  validateRawPathHygiene(dirPath.trim());
  const abs = path.resolve(dirPath.trim());
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new HubHttpError(400, `Workspace directory not found: "${abs}"`, 'invalid_path');
  }
  if (!st.isDirectory()) {
    throw new HubHttpError(400, `Workspace path is not a directory: "${abs}"`, 'invalid_path');
  }
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export async function addWorkspaceRoot(dirPath: string, configPath?: string): Promise<HubSharedConfig> {
  const canonical = resolveExistingDirectory(dirPath);
  const target = resolveConfigPath(configPath);
  const current = readHubSharedConfig(target);
  const key = normalizePathKey(canonical);
  if (current.workspaces.some(w => normalizePathKey(w) === key)) {
    return current;
  }
  return writeHubSharedConfig({ workspaces: [...current.workspaces, canonical] }, target);
}

export async function removeWorkspaceRoot(dirPath: string, configPath?: string): Promise<HubSharedConfig> {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
    throw new HubHttpError(400, 'Workspace path must be a non-empty string', 'invalid_path');
  }
  validateRawPathHygiene(dirPath.trim());
  const abs = path.resolve(dirPath.trim());
  const keys = new Set<string>([normalizePathKey(abs)]);
  try {
    keys.add(normalizePathKey(fs.realpathSync(abs)));
  } catch {
    // directory may already be deleted; still allow removal by resolved path
  }
  const target = resolveConfigPath(configPath);
  const current = readHubSharedConfig(target);
  const filtered = current.workspaces.filter(w => {
    if (keys.has(normalizePathKey(w))) return false;
    try {
      return !keys.has(normalizePathKey(fs.realpathSync(w)));
    } catch {
      return true;
    }
  });
  if (filtered.length === current.workspaces.length) {
    return current;
  }
  return writeHubSharedConfig({ workspaces: filtered }, target);
}
