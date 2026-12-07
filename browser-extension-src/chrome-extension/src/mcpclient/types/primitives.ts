export type PrimitiveType = 'resource' | 'tool' | 'prompt';

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface PrimitiveValue {
  name: string;
  description?: string;
  uri?: string;
  inputSchema?: any;
  input_schema?: any;  // snake_case variant for compatibility
  arguments?: any[];
  schema?: string;     // JSON string representation for legacy compatibility
  annotations?: ToolAnnotations;
  readOnly?: boolean;
}

export interface Primitive {
  type: PrimitiveType;
  value: PrimitiveValue;
}

export interface NormalizedTool {
  name: string;
  description: string;
  input_schema: any;
  schema: string;
  uri?: string;
  arguments?: any[];
  annotations?: ToolAnnotations;
  readOnly?: boolean;
}

export interface ToolCallRequest {
  name: string;
  arguments: Record<string, any>;
}

export interface ToolCallResult {
  content: any[];
  isError?: boolean;
}

export interface PrimitivesResponse {
  tools: NormalizedTool[];
  resources: any[];
  prompts: any[];
  timestamp: number;
}