import { ChatRequest, ChatCompletionResponse, GenerationMetrics, ProviderModel, ToolCallProgress, ToolDefinition } from '../types';

export interface IModelProvider {
  providerName: string;
  modelId: string;
  invokeAsync(request: ChatRequest, tools?: ToolDefinition[], signal?: AbortSignal): Promise<ChatCompletionResponse>;
  invokeStreamAsync?(request: ChatRequest, tools: ToolDefinition[], onContent: (content: string, metrics?: GenerationMetrics, reasoning?: string, toolProgress?: ToolCallProgress) => void, signal?: AbortSignal): Promise<ChatCompletionResponse>;
  testConnectionAsync(): Promise<boolean>;
  listModelsAsync(): Promise<ProviderModel[]>;
  embedAsync?(input: string | string[], model?: string): Promise<number[][]>;
  /** How many requests the server processes at once (llama.cpp slots); undefined when it does not say. */
  parallelSlots?(): Promise<number | undefined>;
}
