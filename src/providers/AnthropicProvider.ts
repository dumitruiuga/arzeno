import axios from 'axios';
import { ChatRequest, ChatCompletionResponse, GenerationMetrics, ProviderModel } from '../types';
import { ToolDefinition } from '../types';
import { estimateCostUsd, ModelPrice } from '../utils/Pricing';
import { IModelProvider } from './IModelProvider';

const ANTHROPIC_VERSION = '2023-06-01';
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1000;

/** True when an error is worth retrying: rate limit (429), server errors (5xx) or transient socket failures. */
function isRetryable(error: any): boolean {
  const status = error?.response?.status;
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  const code = String(error?.code || '');
  return ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EHOSTDOWN'].includes(code)
    || /socket hang up|network timeout|timed out/i.test(String(error?.message || ''));
}

/** Exponential backoff delay for retry attempt n (0-based), with a cap. */
function retryDelay(attempt: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** attempt, 30_000);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One content block of an Anthropic message. */
type Block = { type: string; [key: string]: any };

/**
 * Native Anthropic provider: POST /v1/messages with x-api-key and anthropic-version headers.
 * Converts the app's ChatMessage format to Anthropic's messages API (separate system prompt, tool_use /
 * tool_result content blocks) and back. Retries 429/5xx/socket errors with exponential backoff.
 */
export class AnthropicProvider implements IModelProvider {
  providerName = 'Anthropic';
  modelId: string;
  private baseUrl: string;
  private apiKey?: string;
  private timeoutMs: number;
  private pricing?: Record<string, ModelPrice>;

  constructor(baseUrl: string, model: string, apiKey?: string, timeoutSeconds = 120, pricing?: Record<string, ModelPrice>) {
    this.modelId = model;
    // The paths add /v1 themselves, and the address is often given with it (the default one is).
    this.baseUrl = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    this.apiKey = apiKey;
    this.timeoutMs = Math.max(1, timeoutSeconds) * 1000;
    this.pricing = pricing;
  }

  private headers(): Record<string, string> {
    return {
      'x-api-key': this.apiKey || '',
      'anthropic-version': ANTHROPIC_VERSION,
      'Content-Type': 'application/json'
    };
  }

  /** POST with retries on 429/5xx/socket errors, honouring retry-after when the server sends one. */
  private async post(url: string, payload: Record<string, any>, config: Record<string, any>): Promise<any> {
    let attempt = 0;
    for (;;) {
      try {
        return await axios.post(url, payload, config);
      } catch (error: any) {
        if (config.signal?.aborted) throw error;
        if (!isRetryable(error) || attempt >= MAX_RETRIES) throw error;
        const retryAfter = Number(error?.response?.headers?.['retry-after']);
        const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 30_000) : retryDelay(attempt);
        attempt++;
        await sleep(delay);
      }
    }
  }

  /** Marks the last block of a message with cache_control so Anthropic caches its prefix (prompt caching). */
  private markCacheable(blocks: Block[]): void {
    if (!blocks.length) return;
    const last = blocks[blocks.length - 1];
    if (last.type === 'text' || last.type === 'tool_result') last.cache_control = { type: 'ephemeral' };
  }

  /** Converts app ChatMessages to Anthropic messages: system prompt separate, tool calls as content blocks. */
  private buildRequest(request: ChatRequest): { system?: Array<{ type: string; text: string; cache_control?: any }>; messages: Array<{ role: 'user' | 'assistant'; content: Block[] }> } {
    const systemParts = request.messages
      .filter((message) => message.role === 'system')
      .map((message) => typeof message.content === 'string' ? message.content : JSON.stringify(message.content));
    const messages: Array<{ role: 'user' | 'assistant'; content: Block[] }> = [];

    for (const message of request.messages) {
      if (message.role === 'system') continue;
      if (message.role === 'tool') {
        // Tool results become tool_result blocks in a user turn.
        const block: Block = { type: 'tool_result', tool_use_id: message.tool_call_id || '', content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content) };
        const last = messages[messages.length - 1];
        if (last && last.role === 'user') last.content.push(block);
        else messages.push({ role: 'user', content: [block] });
        continue;
      }
      if (message.role === 'assistant' && message.tool_calls?.length) {
        const blocks: Block[] = [];
        const text = typeof message.content === 'string' ? message.content : '';
        if (text) blocks.push({ type: 'text', text });
        for (const call of message.tool_calls) {
          let input: any = {};
          try { input = JSON.parse(call.function.arguments || '{}'); } catch { input = { __raw: call.function.arguments }; }
          blocks.push({ type: 'tool_use', id: call.id, name: call.function.name, input });
        }
        messages.push({ role: 'assistant', content: blocks });
        continue;
      }
      // user message (or assistant without tool calls)
      const blocks: Block[] = [];
      if (typeof message.content === 'string') {
        blocks.push({ type: 'text', text: message.content });
      } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === 'text') blocks.push({ type: 'text', text: part.text || '' });
          else if (part.type === 'image_url' && part.image_url?.url) {
            const match = /^data:(image\/[\w+.-]+);base64,([\s\S]+)$/.exec(part.image_url.url);
            blocks.push(match
              ? { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } }
              : { type: 'text', text: `(image URL not supported: ${part.image_url.url.slice(0, 80)})` });
          }
        }
      }
      const role = message.role === 'assistant' ? 'assistant' : 'user';
      const last = messages[messages.length - 1];
      if (last && last.role === role) last.content.push(...blocks);
      else messages.push({ role, content: blocks });
    }

    // Prompt caching: mark the system prompt and the end of the last two messages (the prefix that keeps growing).
    // Anthropic accepts at most four cache_control marks per request, so marking every message fails a long conversation.
    messages.slice(-2).forEach((message) => this.markCacheable(message.content));
    if (!systemParts.length) return { messages };
    const system = [{ type: 'text', text: systemParts.join('\n\n'), cache_control: { type: 'ephemeral' } }];
    return { system, messages };
  }

  /** Converts Anthropic response content blocks back to the app's ToolCall shape. */
  private extractToolCalls(content: Block[]): ChatCompletionResponse['tool_calls'] {
    return (content || [])
      .filter((block) => block.type === 'tool_use')
      .map((block) => ({
        id: String(block.id || `call_${Math.random().toString(36).slice(2)}`),
        name: String(block.name || ''),
        parameters: (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, any>
      }));
  }

  private createMetrics(usage: any, request: ChatRequest, output: string, durationMs: number): GenerationMetrics {
    const promptTokens = Number(usage?.input_tokens) || Math.max(1, Math.ceil(JSON.stringify(request.messages).length / 4));
    const completionTokens = Number(usage?.output_tokens) || Math.max(1, Math.ceil(output.length / 4));
    const costUsd = estimateCostUsd(this.modelId, promptTokens, completionTokens, this.pricing);
    return {
      tokens: completionTokens,
      durationMs,
      tokensPerSecond: completionTokens / Math.max(durationMs / 1000, 0.001),
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      ...(costUsd !== undefined && { costUsd })
    };
  }

  async invokeAsync(request: ChatRequest, tools: ToolDefinition[] = [], signal?: AbortSignal): Promise<ChatCompletionResponse> {
    const startedAt = Date.now();
    const built = this.buildRequest(request);
    const payload: Record<string, any> = {
      model: this.modelId,
      max_tokens: request.max_tokens || 4000,
      ...(built.system ? { system: built.system } : {}),
      messages: built.messages,
      ...(tools.length > 0 ? { tools: tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })) } : {})
    };
    const response = await this.post(`${this.baseUrl}/v1/messages`, payload, { headers: this.headers(), timeout: this.timeoutMs, signal });
    const data = response.data;
    const content: Block[] = Array.isArray(data?.content) ? data.content : [];
    const text = content.filter((block) => block.type === 'text').map((block) => block.text || '').join('');
    return {
      content: text,
      tool_calls: this.extractToolCalls(content),
      // The agent knows a reply cut off at the output limit by 'length', the OpenAI name.
      stop_reason: data?.stop_reason === 'max_tokens' ? 'length' : String(data?.stop_reason || 'stop'),
      metrics: this.createMetrics(data?.usage, request, text, Date.now() - startedAt)
    };
  }

  async testConnectionAsync(): Promise<boolean> {
    try {
      // A tiny request proves the key and endpoint work without spending much.
      await this.post(`${this.baseUrl}/v1/messages`, { model: this.modelId, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, { headers: this.headers(), timeout: Math.min(this.timeoutMs, 20_000) });
      return true;
    } catch {
      return false;
    }
  }

  async listModelsAsync(): Promise<ProviderModel[]> {
    const response = await axios.get(`${this.baseUrl}/v1/models`, { headers: this.headers(), timeout: this.timeoutMs });
    const raw = Array.isArray(response.data?.data) ? response.data.data : [];
    return raw
      .filter((model: any) => typeof model?.id === 'string')
      .map((model: any) => ({ id: String(model.id), ...(Number(model.max_tokens) > 0 ? { contextLength: Number(model.max_tokens) } : {}) }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }
}