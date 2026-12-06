// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Shared, dependency-free resolution for built-in client-side discovery meta-tools.
 *
 * Used across McpClient, functionBlock card eligibility, AI Studio turn gates, and
 * AutomationService result delivery so bare names (`get_tool_schema`, `tool_lookup`)
 * and mistakenly server-prefixed aliases (`webcodex.get_tool_schema`,
 * `mcp__webcodex__tool_lookup`) follow one contract without ever hijacking a real
 * server tool advertised under that exact name.
 */

export const GET_TOOL_SCHEMA = 'get_tool_schema';
export const TOOL_LOOKUP = 'tool_lookup';
export const META_TOOLS = new Set<string>([GET_TOOL_SCHEMA, TOOL_LOOKUP]);
export type MetaToolName = typeof GET_TOOL_SCHEMA | typeof TOOL_LOOKUP;

export type AdvertisedToolList = ReadonlySet<string> | ReadonlyArray<string | { name: string }>;

const hasAdvertisedName = (toolName: string, advertised?: AdvertisedToolList): boolean => {
  if (!advertised) return false;
  if (advertised instanceof Set) return advertised.has(toolName);
  if (Array.isArray(advertised)) {
    return advertised.some(entry => (typeof entry === 'string' ? entry === toolName : entry?.name === toolName));
  }
  return false;
};

/**
 * Resolve a bare or mistakenly server-prefixed meta-tool name to its canonical local
 * meta-tool name, or null when it is not a local meta-tool or matches a real advertised tool.
 */
export function resolveMetaToolName(toolName: string, advertisedTools?: AdvertisedToolList): MetaToolName | null {
  if (!toolName) return null;
  if (toolName === GET_TOOL_SCHEMA) return GET_TOOL_SCHEMA;
  if (toolName === TOOL_LOOKUP) return TOOL_LOOKUP;
  if (hasAdvertisedName(toolName, advertisedTools)) return null;

  for (const meta of [GET_TOOL_SCHEMA, TOOL_LOOKUP] as const) {
    for (const separator of ['.', '__']) {
      const suffix = `${separator}${meta}`;
      if (toolName.endsWith(suffix) && toolName.length > suffix.length) {
        return meta;
      }
    }
  }
  return null;
}

/**
 * Read the synchronously published advertised tool catalog from `window`, falling back
 * to `fallbackEnabled` in minimal test fixtures that only populate `__mcpToolEnablement`.
 */
export function getKnownAdvertisedToolNames(fallbackEnabled?: AdvertisedToolList): AdvertisedToolList | undefined {
  if (typeof window !== 'undefined') {
    const published = (window as any).__mcpAvailableToolNames;
    if (Array.isArray(published) && published.length > 0) return published;
    const legacy = (window as any).availableTools;
    if (Array.isArray(legacy) && legacy.length > 0) return legacy;
  }
  return fallbackEnabled;
}

export function isLocalMetaTool(toolName: string, advertisedTools?: AdvertisedToolList): boolean {
  return resolveMetaToolName(toolName, advertisedTools ?? getKnownAdvertisedToolNames()) !== null;
}
