export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<{ type: 'text' | 'image_url'; text?: string; image_url?: { url: string } }>;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

export interface FileChange {
  filePath: string;
  oldContent: string;
  newContent: string;
  created: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  parameters: Record<string, any>;
}

export interface ChatRequest {
  messages: ChatMessage[];
  temperature?: number;
  repeat_penalty?: number;
  max_tokens?: number;
}

export interface ChatCompletionResponse {
  content: string;
  tool_calls: ToolCall[];
  stop_reason: string;
  reasoning?: string;
  metrics?: GenerationMetrics;
}

export interface GenerationMetrics {
  tokens: number;
  durationMs: number;
  tokensPerSecond: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** promptTokens was estimated locally because the server did not report usage. */
  promptTokensEstimated?: boolean;
}

export interface PromptAttachment {
  path: string;
  kind: 'file' | 'folder' | 'image' | 'pasted-text' | 'element';
  content?: string;
}

export interface WorkspaceFileEntry {
  path: string;
  kind: 'file' | 'folder';
}

export interface PendingEdit {
  id: string;
  fileName: string;
  oldContent: string;
  newContent: string;
}

export interface AgentEvent {
  type: 'message';
  role: 'agent' | 'thinking' | 'tool';
  content: string;
  tool?: string;
}
