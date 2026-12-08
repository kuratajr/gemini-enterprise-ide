export interface GlobalSettings {
  theme: 'light' | 'dark' | 'system';
  autoSubmit: boolean;
  debugMode: boolean;
  sidebarWidth: number;
  isPushMode: boolean;
  language: string;
  notifications: boolean;
}

export type ConnectionType = 'sse' | 'websocket' | 'streamable-http';

export interface ServerConfig {
  uri: string;
  connectionType: ConnectionType;
  timeout: number;
  retryAttempts: number;
  retryDelay: number;
}

export type ConnectionStatus = 'connected' | 'disconnected' | 'connecting' | 'error' | 'reconnecting';

/** MCP tool annotations (subset used for the Safe-Auto read-only gate). */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  // Legacy field used in some UI components
  schema?: any;
  // Newer field preferred going forward
  input_schema: any; // Keeping 'any' as per original spec, can be refined later
  annotations?: ToolAnnotations;
  readOnly?: boolean;
}

export interface DetectedTool {
  name: string;
  parameters: Record<string, any>;
  source: string;
  confidence: number;
}

export interface ToolExecution {
  id: string;
  toolName: string;
  parameters: Record<string, any>;
  result: any; // Keeping 'any' as per original spec for broad compatibility
  timestamp: number;
  status: 'pending' | 'success' | 'error';
  error?: string;
}

export interface SidebarState {
  isVisible: boolean;
  isMinimized: boolean;
  position: 'left' | 'right';
  width: number;
}

export type AutomationProfile = 'hyper' | 'turbo' | 'balanced' | 'careful';

export interface UserPreferences {
  autoSubmit: boolean;
  autoInsert: boolean;  // New automation field
  autoExecute: boolean; // New automation field
  automationProfile?: AutomationProfile; // Speed preset synced via mcp_automation_profile
  autoInsertDelay: number;  // Delay in seconds for auto insert
  autoSubmitDelay: number;  // Delay in seconds for auto submit
  autoExecuteDelay: number; // Delay in seconds for auto execute
  notifications: boolean;
  theme: 'light' | 'dark' | 'system';
  language: string;
  isPushMode: boolean;
  sidebarWidth: number;
  isMinimized: boolean;
  customInstructions: string;
  customInstructionsEnabled: boolean;
  promptMode: 'full' | 'compact'; // Instruction generator to use; default 'compact'
  autoDiscovery: boolean; // Auto-run tool_lookup/get_tool_schema even if autoExecute off; default true
  useRtkWithWebCodex: boolean; // Opt-in RTK guidance for WebCodex projects; default false
}

export interface Notification {
  id: string;
  type: 'info' | 'success' | 'warning' | 'error';
  title: string;
  message: string;
  timestamp: number;
  duration?: number; // Optional duration in milliseconds
}
