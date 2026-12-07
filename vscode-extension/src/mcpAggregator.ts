import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

export interface StdioMcpServerDef {
  type?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  disabled?: boolean;
}

export interface HttpMcpServerDef {
  type?: 'http' | 'streamable-http' | 'sse';
  url: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export type ExternalMcpServerDef = StdioMcpServerDef | HttpMcpServerDef;
export type ExternalMcpServersMap = Record<string, ExternalMcpServerDef>;

export interface AggregatedServerStatus {
  name: string;
  transport: 'stdio' | 'http' | 'streamable-http' | 'sse';
  status: 'connected' | 'error' | 'connecting';
  toolCount: number;
  lastError: string | null;
  updatedAt: number;
}

export interface AggregatedToolEntry {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface AggregatedCallResult {
  [key: string]: unknown;
  isError?: boolean;
  content: Array<{ type: 'text'; text: string }>;
}

export interface McpAggregatorOptions {
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  log?: (msg: string) => void;
  onChange?: () => void;
}

interface ManagedServerEntry {
  name: string;
  fingerprint: string;
  transportType: AggregatedServerStatus['transport'];
  status: AggregatedServerStatus;
  client: Client | null;
  transport: Transport | null;
  tools: Map<string, { rawName: string; schema: AggregatedToolEntry }>;
  generation: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const AGGREGATOR_CLIENT_NAME = 'gemini-enterprise-ide-aggregator';
const AGGREGATOR_CLIENT_VERSION = '0.3.0';

export function getDefaultExtraMcpConfigPath(): string {
  return path.join(os.homedir(), '.gemini-enterprise-ide', 'mcp-servers.json');
}

export function sanitizeServerName(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStringMap(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeServerDef(raw: unknown): ExternalMcpServerDef | null {
  if (!isPlainObject(raw)) return null;
  if (raw.disabled === true) return null;

  if (typeof raw.url === 'string' && raw.url.trim().length > 0) {
    const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : 'http';
    const type: HttpMcpServerDef['type'] =
      rawType === 'sse'
        ? 'sse'
        : rawType === 'streamable-http' || rawType === 'streamablehttp'
          ? 'streamable-http'
          : 'http';
    return {
      type,
      url: raw.url.trim(),
      headers: normalizeStringMap(raw.headers),
    };
  }

  if (typeof raw.command === 'string' && raw.command.trim().length > 0) {
    const args = Array.isArray(raw.args)
      ? raw.args.filter((item): item is string => typeof item === 'string')
      : [];
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim().length > 0 ? raw.cwd.trim() : undefined;
    return {
      type: 'stdio',
      command: raw.command.trim(),
      args,
      env: normalizeStringMap(raw.env),
      cwd,
    };
  }

  return null;
}

/**
 * Load and merge external MCP server definitions from VS Code settings and an
 * optional JSON config file (`{ "mcpServers": { ... } }`).
 * File entries override/supplement settings entries with the same server name.
 * Pass `configPath = null` to explicitly skip reading any config file.
 */
export function loadMergedMcpServerConfigs(
  settingsMap?: ExternalMcpServersMap | null,
  configPath?: string | null,
  log?: (msg: string) => void,
): ExternalMcpServersMap {
  const merged: ExternalMcpServersMap = {};

  if (isPlainObject(settingsMap)) {
    for (const [rawName, rawDef] of Object.entries(settingsMap)) {
      const def = normalizeServerDef(rawDef);
      if (def) {
        merged[rawName] = def;
      }
    }
  }

  if (configPath === null) {
    return merged;
  }

  const resolvedPath =
    typeof configPath === 'string' && configPath.trim().length > 0
      ? configPath.trim()
      : getDefaultExtraMcpConfigPath();

  try {
    const rawText = fs.readFileSync(resolvedPath, 'utf8');
    const parsed: unknown = JSON.parse(rawText);
    if (!isPlainObject(parsed)) {
      return merged;
    }
    const container = isPlainObject(parsed.mcpServers)
      ? parsed.mcpServers
      : isPlainObject(parsed.servers)
        ? parsed.servers
        : parsed;

    for (const [rawName, rawDef] of Object.entries(container)) {
      if (isPlainObject(rawDef) && rawDef.disabled === true) {
        delete merged[rawName];
        continue;
      }
      const def = normalizeServerDef(rawDef);
      if (def) {
        merged[rawName] = def;
      }
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      log?.(`Failed to read extra MCP config "${resolvedPath}": ${(err as Error)?.message || err}`);
    }
  }

  return merged;
}

function getProcessEnvStrings(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    promise.then(
      val => {
        clearTimeout(timer);
        resolve(val);
      },
      err => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function validateHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid MCP server URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported MCP server URL protocol "${parsed.protocol}"; only http: and https: are allowed`);
  }
  return parsed;
}

function buildHeaderInjectingFetch(extraHeaders: Record<string, string>) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const mergedHeaders = new Headers(extraHeaders);
    if (init?.headers) {
      const incoming = new Headers(init.headers);
      incoming.forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }
    return fetch(input, { ...init, headers: mergedHeaders });
  };
}

function normalizeCallResult(raw: unknown): AggregatedCallResult {
  if (isPlainObject(raw) && Array.isArray(raw.content)) {
    const textParts: Array<{ type: 'text'; text: string }> = [];
    for (const item of raw.content) {
      if (isPlainObject(item) && item.type === 'text' && typeof item.text === 'string') {
        textParts.push({ type: 'text', text: item.text });
      } else {
        textParts.push({ type: 'text', text: JSON.stringify(item) });
      }
    }
    if (textParts.length === 0) {
      textParts.push({ type: 'text', text: JSON.stringify(raw) });
    }
    return {
      ...(raw.isError === true ? { isError: true } : {}),
      content: textParts,
    };
  }

  return {
    content: [{ type: 'text', text: typeof raw === 'string' ? raw : JSON.stringify(raw ?? null, null, 2) }],
  };
}

export class McpAggregator {
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly logFn?: (msg: string) => void;
  private readonly onChangeFn?: () => void;
  private readonly servers = new Map<string, ManagedServerEntry>();
  private generationCounter = 0;
  private opChain: Promise<void> = Promise.resolve();
  private cachedToolList: AggregatedToolEntry[] | null = null;
  private cachedToolIndex: Map<string, { entry: ManagedServerEntry; rawName: string }> | null = null;

  constructor(options: McpAggregatorOptions = {}) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.logFn = options.log;
    this.onChangeFn = options.onChange;
  }

  private log(msg: string): void {
    this.logFn?.(`[McpAggregator] ${msg}`);
  }

  private invalidateToolCaches(): void {
    this.cachedToolList = null;
    this.cachedToolIndex = null;
  }

  private ensureToolCaches(): {
    list: AggregatedToolEntry[];
    index: Map<string, { entry: ManagedServerEntry; rawName: string }>;
  } {
    if (this.cachedToolList && this.cachedToolIndex) {
      return { list: this.cachedToolList, index: this.cachedToolIndex };
    }
    const list: AggregatedToolEntry[] = [];
    const index = new Map<string, { entry: ManagedServerEntry; rawName: string }>();
    for (const entry of this.servers.values()) {
      if (entry.status.status !== 'connected') continue;
      for (const [namespacedName, item] of entry.tools.entries()) {
        list.push(item.schema);
        if (!index.has(namespacedName)) {
          index.set(namespacedName, { entry, rawName: item.rawName });
        }
      }
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    this.cachedToolList = list;
    this.cachedToolIndex = index;
    return { list, index };
  }

  private notifyChange(): void {
    this.invalidateToolCaches();
    try {
      this.onChangeFn?.();
    } catch {
      // Never let listener errors crash the aggregator.
    }
  }

  private enqueue(op: () => Promise<void>): Promise<void> {
    this.opChain = this.opChain.then(op, op);
    return this.opChain;
  }

  private async closeConnection(client: Client | null, transport: Transport | null): Promise<void> {
    try {
      if (client) {
        await client.close();
      }
    } catch {
      // ignore close errors
    }
    try {
      if (transport) {
        await transport.close();
      }
    } catch {
      // ignore close errors
    }
  }

  public syncConfig(serversMap: ExternalMcpServersMap): Promise<void> {
    return this.enqueue(async () => {
      const desired = new Map<
        string,
        { def: ExternalMcpServerDef; fingerprint: string; transportType: AggregatedServerStatus['transport'] }
      >();

      for (const [rawName, rawDef] of Object.entries(serversMap || {})) {
        const name = sanitizeServerName(rawName);
        if (!name) {
          this.log(`Skipping extra MCP server with invalid name "${rawName}"`);
          continue;
        }
        const def = normalizeServerDef(rawDef);
        if (!def) continue;
        const transportType: AggregatedServerStatus['transport'] =
          'url' in def ? (def.type ?? 'http') : 'stdio';
        desired.set(name, {
          def,
          fingerprint: JSON.stringify(def),
          transportType,
        });
      }

      // Close removed, changed, or errored servers (so reload retries failed/disconnected servers
      // while keeping healthy connected servers untouched)
      const toClose: Array<Promise<void>> = [];
      for (const [name, existing] of Array.from(this.servers.entries())) {
        const next = desired.get(name);
        if (!next || next.fingerprint !== existing.fingerprint || existing.status.status === 'error') {
          this.servers.delete(name);
          existing.generation = -1;
          toClose.push(this.closeConnection(existing.client, existing.transport));
        }
      }
      if (toClose.length > 0) {
        await Promise.allSettled(toClose);
      }

      // Connect new or changed servers in parallel with strict fault isolation
      const toConnect: Array<Promise<void>> = [];
      for (const [name, spec] of desired.entries()) {
        if (this.servers.has(name)) {
          continue;
        }
        const gen = ++this.generationCounter;
        const entry: ManagedServerEntry = {
          name,
          fingerprint: spec.fingerprint,
          transportType: spec.transportType,
          status: {
            name,
            transport: spec.transportType,
            status: 'connecting',
            toolCount: 0,
            lastError: null,
            updatedAt: Date.now(),
          },
          client: null,
          transport: null,
          tools: new Map(),
          generation: gen,
        };
        this.servers.set(name, entry);
        toConnect.push(this.connectEntry(entry, spec.def, gen));
      }

      this.notifyChange();
      if (toConnect.length > 0) {
        await Promise.allSettled(toConnect);
        this.notifyChange();
      }
    });
  }

  private async connectEntry(
    entry: ManagedServerEntry,
    def: ExternalMcpServerDef,
    gen: number,
  ): Promise<void> {
    let transport: Transport | null = null;
    let client: Client | null = null;

    try {
      if ('url' in def) {
        const parsedUrl = validateHttpUrl(def.url);
        const customFetch = def.headers ? buildHeaderInjectingFetch(def.headers) : undefined;
        const requestInit: RequestInit | undefined = def.headers ? { headers: def.headers } : undefined;

        if (def.type === 'sse') {
          transport = new SSEClientTransport(parsedUrl, {
            ...(requestInit ? { requestInit } : {}),
            ...(customFetch ? { fetch: customFetch } : {}),
          });
        } else {
          transport = new StreamableHTTPClientTransport(parsedUrl, {
            ...(requestInit ? { requestInit } : {}),
            ...(customFetch ? { fetch: customFetch } : {}),
          });
        }
      } else {
        const stdioTransport = new StdioClientTransport({
          command: def.command,
          args: def.args ?? [],
          ...(def.env ? { env: { ...getProcessEnvStrings(), ...def.env } } : {}),
          ...(def.cwd ? { cwd: def.cwd } : {}),
          stderr: 'pipe',
        });
        if (stdioTransport.stderr) {
          stdioTransport.stderr.on('data', (chunk: Buffer | string) => {
            const line = String(chunk).trim();
            if (line) {
              this.log(`[${entry.name} stderr] ${line.slice(0, 300)}`);
            }
          });
        }
        transport = stdioTransport;
      }

      client = new Client(
        { name: AGGREGATOR_CLIENT_NAME, version: AGGREGATOR_CLIENT_VERSION },
        { capabilities: {} },
      );

      client.onerror = (err: Error) => {
        if (entry.generation !== gen) return;
        entry.status = {
          ...entry.status,
          status: 'error',
          lastError: err?.message || String(err),
          updatedAt: Date.now(),
        };
        this.log(`Server "${entry.name}" error: ${entry.status.lastError}`);
        this.notifyChange();
      };

      transport.onclose = () => {
        if (entry.generation !== gen) return;
        if (entry.status.status === 'connected') {
          entry.status = {
            ...entry.status,
            status: 'error',
            lastError: 'Transport closed',
            updatedAt: Date.now(),
          };
          this.notifyChange();
        }
      };

      await withTimeout(
        (async () => {
          await client!.connect(transport!);
          const listRes = await client!.listTools();
          if (entry.generation !== gen) {
            return;
          }
          const toolMap = new Map<string, { rawName: string; schema: AggregatedToolEntry }>();
          const rawTools = Array.isArray(listRes?.tools) ? listRes.tools : [];
          for (const t of rawTools) {
            if (!t || typeof t.name !== 'string' || t.name.trim().length === 0) continue;
            const rawToolName = t.name.trim();
            const namespaced = `${entry.name}.${rawToolName}`;
            const rawDesc = typeof t.description === 'string' ? t.description.trim() : '';
            const inputSchema = isPlainObject(t.inputSchema)
              ? (t.inputSchema as Record<string, unknown>)
              : { type: 'object', properties: {} };
            const rawAnnotations = isPlainObject((t as { annotations?: unknown }).annotations)
              ? ((t as { annotations?: Record<string, unknown> }).annotations as Record<string, unknown>)
              : undefined;
            toolMap.set(namespaced, {
              rawName: rawToolName,
              schema: {
                name: namespaced,
                description: rawDesc ? `[${entry.name}] ${rawDesc}` : `[${entry.name}] ${rawToolName}`,
                inputSchema,
                ...(rawAnnotations ? { annotations: rawAnnotations } : {}),
              },
            });
          }

          entry.client = client;
          entry.transport = transport;
          entry.tools = toolMap;
          entry.status = {
            name: entry.name,
            transport: entry.transportType,
            status: 'connected',
            toolCount: toolMap.size,
            lastError: null,
            updatedAt: Date.now(),
          };
          this.log(`Connected "${entry.name}" (${entry.transportType}, ${toolMap.size} tools)`);
        })(),
        this.connectTimeoutMs,
        `MCP server "${entry.name}" connect`,
      );

      // If superseded/stopped while connecting, close cleanly to avoid leaked processes
      if (entry.generation !== gen || this.servers.get(entry.name) !== entry) {
        await this.closeConnection(client, transport);
      }
    } catch (err: unknown) {
      await this.closeConnection(client, transport);
      if (entry.generation !== gen) return;
      const msg = (err as Error)?.message || String(err);
      entry.client = null;
      entry.transport = null;
      entry.tools.clear();
      entry.status = {
        name: entry.name,
        transport: entry.transportType,
        status: 'error',
        toolCount: 0,
        lastError: msg,
        updatedAt: Date.now(),
      };
      this.log(`Failed to connect "${entry.name}": ${msg}`);
    }
  }

  public listAggregatedTools(): AggregatedToolEntry[] {
    return this.ensureToolCaches().list;
  }

  public hasAggregatedTool(namespacedName: string): boolean {
    return this.ensureToolCaches().index.has(namespacedName);
  }

  public async callAggregatedTool(
    namespacedName: string,
    args: Record<string, unknown>,
  ): Promise<AggregatedCallResult> {
    const hit = this.ensureToolCaches().index.get(namespacedName);
    const targetEntry = hit?.entry ?? null;
    const rawToolName = hit?.rawName ?? null;

    if (!targetEntry || !rawToolName || !targetEntry.client || targetEntry.status.status !== 'connected') {
      return {
        isError: true,
        content: [{ type: 'text', text: `Aggregated tool "${namespacedName}" is not currently connected.` }],
      };
    }

    try {
      const result = await withTimeout(
        targetEntry.client.callTool({
          name: rawToolName,
          arguments: args,
        }),
        this.callTimeoutMs,
        `Tool "${namespacedName}"`,
      );
      return normalizeCallResult(result);
    } catch (err: unknown) {
      const msg = (err as Error)?.message || String(err);
      this.log(`Aggregated tool "${namespacedName}" failed: ${msg}`);
      return {
        isError: true,
        content: [{ type: 'text', text: `Error calling "${namespacedName}": ${msg}` }],
      };
    }
  }

  public getServerStatuses(): AggregatedServerStatus[] {
    return Array.from(this.servers.values())
      .map(entry => ({ ...entry.status }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  public stopAll(): Promise<void> {
    return this.enqueue(async () => {
      const entries = Array.from(this.servers.values());
      this.servers.clear();
      for (const entry of entries) {
        entry.generation = -1;
      }
      await Promise.allSettled(
        entries.map(entry => this.closeConnection(entry.client, entry.transport)),
      );
      this.notifyChange();
    });
  }
}
