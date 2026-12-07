import type { Transport, FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ITransportPlugin, PluginMetadata, PluginConfig } from '../../types/plugin.js';
import type { ToolAnnotations } from '../../types/primitives.js';
import { createLogger } from '@extension/shared/lib/logger';


const logger = createLogger('StreamableHttpPlugin');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Strictly validates that `rawUrl` is an HTTP(S) loopback URL (`localhost`, `127.0.0.1`, `[::1]`).
 * Returns the parsed `URL` when strictly loopback, or `null` for any remote or non-HTTP(S) URL.
 */
export function normalizeLoopbackUrl(rawUrl: string): URL | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(host)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Attaches the Hub Bearer token ONLY when `targetUrl` resolves to a strict loopback origin.
 * Never leaks the local Hub token to remote domains.
 */
export function buildLoopbackAuthHeaders(
  targetUrl: string | URL,
  token: string | null | undefined,
  existingHeaders?: HeadersInit,
): Headers {
  const headers = new Headers(existingHeaders);
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) return headers;
  const urlString = typeof targetUrl === 'string' ? targetUrl : targetUrl.toString();
  if (normalizeLoopbackUrl(urlString) !== null) {
    headers.set('Authorization', `Bearer ${cleanToken}`);
  }
  return headers;
}

export interface StreamableHttpAuthCallbacks {
  getToken: () => string | null;
  onUnauthorized?: (loopbackOrigin: string) => Promise<string | null>;
}

let streamableAuthCallbacks: StreamableHttpAuthCallbacks | null = null;
const cachedToolAnnotations = new Map<string, ToolAnnotations>();

export function setStreamableHttpAuthCallbacks(callbacks: StreamableHttpAuthCallbacks | null): void {
  streamableAuthCallbacks = callbacks;
}

export function getLastStreamableToolAnnotations(): ReadonlyMap<string, ToolAnnotations> {
  return cachedToolAnnotations;
}

export class StreamableHttpPlugin implements ITransportPlugin {
  readonly metadata: PluginMetadata = {
    name: 'StreamableHttpPlugin',
    version: '1.1.0',
    transportType: 'streamable-http',
    description: 'Streamable HTTP transport for MCP protocol',
    author: 'MCP SuperAssistant'
  };

  private transport: Transport | null = null;
  private config: PluginConfig = {};

  async initialize(config: PluginConfig): Promise<void> {
    this.config = { ...config };
    logger.debug(`Initialized with config:`, config);
  }

  async connect(uri: string): Promise<Transport> {
    logger.debug(`Creating transport for: ${uri}`);

    try {
      const transport = await this.createConnection(uri);
      this.transport = transport;
      logger.debug('[StreamableHttpPlugin] Transport created successfully');
      return transport;
    } catch (error) {
      logger.error('[StreamableHttpPlugin] Transport creation failed:', error);
      throw error;
    }
  }

  private async createConnection(uri: string): Promise<Transport> {
    try {
      // Validate and parse URI
      const url = new URL(uri);
      logger.debug(`Creating Streamable HTTP transport for: ${url.toString()}`);

      const staticHeaders =
        this.config && typeof this.config.headers === 'object' && this.config.headers !== null
          ? (this.config.headers as Record<string, string>)
          : undefined;

      const guardedFetch: FetchLike = async (input, init) => {
        const targetStr = typeof input === 'string' ? input : input.toString();
        const baseHeaders = new Headers(staticHeaders);
        if (init?.headers) {
          new Headers(init.headers).forEach((value, key) => baseHeaders.set(key, value));
        }

        const currentToken = streamableAuthCallbacks?.getToken?.() ?? null;
        const reqHeaders = buildLoopbackAuthHeaders(targetStr, currentToken, baseHeaders);
        let response = await fetch(input, { ...init, headers: reqHeaders });

        // Auto-pair once on 401 for strictly loopback Hub URLs (e.g. rotated/fresh hub token)
        if (response.status === 401 && streamableAuthCallbacks?.onUnauthorized) {
          const loopback = normalizeLoopbackUrl(targetStr);
          if (loopback) {
            const refreshedToken = await streamableAuthCallbacks.onUnauthorized(loopback.origin).catch(() => null);
            if (refreshedToken && refreshedToken !== currentToken) {
              const retryHeaders = buildLoopbackAuthHeaders(targetStr, refreshedToken, baseHeaders);
              response = await fetch(input, { ...init, headers: retryHeaders });
            }
          }
        }

        return response;
      };

      // Create streamable HTTP transport with loopback-scoped Bearer auth
      const transport = new StreamableHTTPClientTransport(url, {
        fetch: guardedFetch,
      });

      // Return the transport without testing
      // The main client will handle the connection test
      logger.debug('[StreamableHttpPlugin] Streamable HTTP transport created successfully');
      return transport;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);

      // Enhanced error messages for Streamable HTTP-specific issues
      let enhancedError = errorMessage;
      if (errorMessage.includes('404')) {
        enhancedError = 'Streamable HTTP endpoint not found (404). Verify the server URL and endpoint path.';
      } else if (errorMessage.includes('timeout')) {
        enhancedError = 'Streamable HTTP connection timeout. The server may be slow or unreachable.';
      } else if (errorMessage.includes('Failed to fetch')) {
        enhancedError = 'Streamable HTTP connection failed. Check if the server is running and accessible.';
      } else if (errorMessage.includes('protocol')) {
        enhancedError = 'Streamable HTTP protocol error. The server may not support streamable HTTP.';
      }

      throw new Error(`StreamableHttpPlugin: ${enhancedError}`);
    }
  }

  async disconnect(): Promise<void> {
    logger.debug('[StreamableHttpPlugin] Disconnecting...');

    if (this.transport) {
      try {
        await this.transport.close();
      } catch (error) {
        logger.warn('[StreamableHttpPlugin] Error during transport cleanup:', error);
      }
    }

    this.transport = null;

    logger.debug('[StreamableHttpPlugin] Disconnected');
  }

  isConnected(): boolean {
    // The plugin creates transports but doesn't manage connection state
    // Connection state is managed by the main client
    return this.transport !== null;
  }

  isSupported(uri: string): boolean {
    try {
      const url = new URL(uri);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

  getDefaultConfig(): PluginConfig {
    return {
      keepAlive: true,
      connectionTimeout: 5000,
      readTimeout: 30000,
      fallbackToSSE: false,
      maxRetries: 2,
    };
  }

  async isHealthy(): Promise<boolean> {
    if (!this.isConnected() || !this.transport) {
      return false;
    }

    try {
      // For streamable HTTP, we assume healthy if transport exists
      // The streamable HTTP transport handles its own health monitoring
      return true;
    } catch (error) {
      logger.warn('[StreamableHttpPlugin] Health check failed:', error);
      return false;
    }
  }

  async callTool(client: Client, toolName: string, args: any): Promise<any> {
    if (!this.isConnected()) {
      throw new Error('StreamableHttpPlugin: Not connected');
    }

    logger.debug(`Calling tool: ${toolName}`);

    try {
      const result = await client.callTool({ name: toolName, arguments: args });
      logger.debug(`Tool call completed: ${toolName}`);
      return result;
    } catch (error) {
      logger.error(`Tool call failed: ${toolName}`, error);
      throw error;
    }
  }

  async getPrimitives(client: Client): Promise<any[]> {
    if (!this.isConnected()) {
      throw new Error('StreamableHttpPlugin: Not connected');
    }

    logger.debug('[StreamableHttpPlugin] Getting primitives...');

    try {
      const capabilities = client.getServerCapabilities();
      const primitives: any[] = [];
      const promises: Promise<void>[] = [];

      if (capabilities?.resources) {
        promises.push(
          client.listResources().then(({ resources }) => {
            resources.forEach(item => primitives.push({ type: 'resource', value: item }));
          }).catch(error => {
            logger.warn('[StreamableHttpPlugin] Failed to list resources:', error);
          }),
        );
      }

      if (capabilities?.tools) {
        promises.push(
          client.listTools().then(({ tools }) => {
            cachedToolAnnotations.clear();
            tools.forEach(item => {
              const annotations = (item as { annotations?: ToolAnnotations }).annotations;
              if (item?.name && annotations && typeof annotations === 'object') {
                cachedToolAnnotations.set(item.name, annotations);
              }
              primitives.push({ type: 'tool', value: item });
            });
          }).catch(error => {
            logger.warn('[StreamableHttpPlugin] Failed to list tools:', error);
          }),
        );
      }

      if (capabilities?.prompts) {
        promises.push(
          client.listPrompts().then(({ prompts }) => {
            prompts.forEach(item => primitives.push({ type: 'prompt', value: item }));
          }).catch(error => {
            logger.warn('[StreamableHttpPlugin] Failed to list prompts:', error);
          }),
        );
      }

      await Promise.all(promises);
      logger.debug(`Retrieved ${primitives.length} primitives`);
      return primitives;
    } catch (error) {
      logger.error('[StreamableHttpPlugin] Failed to get primitives:', error);
      return [];
    }
  }
}