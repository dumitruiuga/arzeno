import * as http from 'http';
import * as https from 'https';
import { StringDecoder } from 'string_decoder';
import axios from 'axios';
import packageJson from '../../package.json';
import { ChatMessage, ChatRequest, ChatCompletionResponse, GenerationMetrics, ProviderModel, ToolCallProgress } from '../types';
import { ToolDefinition } from '../types';
import { estimateCostUsd } from '../utils/Pricing';
import { IModelProvider } from './IModelProvider';

/**
 * How a server is told the reasoning level. 'template': chat_template_kwargs, which llama.cpp and vLLM pass to the
 * model's chat template (enable_thinking for Qwen3, GLM and similar, reasoning_effort for gpt-oss); variables a
 * template does not use are ignored. 'openrouter': its reasoning parameter. 'none': the provider gets nothing.
 */
export type ReasoningStyle = 'template' | 'openrouter' | 'none';

/** Reasoning efforts from lowest to highest, for picking the closest one a template accepts. */
const EFFORT_ORDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The efforts a model's chat template accepts, learned from its error, by server and model. Templates differ:
 * gpt-oss takes low/medium/high, Inkling none..high, Qwen 4 "xhigh, high, low and off" (no medium, no none).
 */
const learnedEfforts = new Map<string, string[]>();

/** Servers and models whose /props were already read (found or not), so each is asked once. */
const effortsProbed = new Set<string>();

/**
 * The efforts a llama.cpp server's chat template accepts, from its /props: the template's own check
 * (`reasoning_effort not in ('xhigh', 'high', 'low', 'off')`), else chat_template_caps.reasoning_effort_levels.
 */
export function effortsFromProps(props: any): string[] | undefined {
  const template = typeof props?.chat_template === 'string' ? props.chat_template : '';
  const check = /reasoning_effort\s+not\s+in\s*[([]([^)\]]*)[)\]]/.exec(template);
  if (check) {
    const efforts = [...check[1].matchAll(/['"]([\w-]+)['"]/g)].map((match) => match[1].toLowerCase());
    if (efforts.length > 0) return efforts;
  }
  const levels = props?.chat_template_caps?.reasoning_effort_levels;
  if (Array.isArray(levels) && levels.length > 0) {
    const efforts = levels.map((level: unknown) => String(level).toLowerCase());
    // Thinking turned off is sent as effort "off" to a template that has it.
    return /['"]off['"]/.test(template) && !efforts.includes('off') ? [...efforts, 'off'] : efforts;
  }
  return undefined;
}

/** The list in a template's error such as "Unexpected reasoning effort medium. Supported efforts are xhigh, high, low and off." */
export function parseSupportedEfforts(message: string): string[] | undefined {
  const match = /supported (?:reasoning )?efforts? (?:are|:)\s*([^.\n"\\]+)/i.exec(message);
  if (!match) return undefined;
  const efforts = match[1].split(/\s*,\s*|\s+and\s+|\s+or\s+/).map((item) => item.trim().toLowerCase()).filter((item) => /^[a-z][\w-]*$/.test(item));
  return efforts.length > 0 ? efforts : undefined;
}

/**
 * The accepted effort closest to the one asked for: "off" maps to off, none or minimal; any other level to the
 * nearest by EFFORT_ORDER, the higher one on a tie (medium becomes high where only low and high exist). Where
 * thinking cannot be turned off, "off" becomes the lowest level.
 */
export function pickEffort(requested: string, supported: string[]): string {
  if (supported.includes(requested)) return requested;
  const rank = (effort: string) => EFFORT_ORDER.indexOf(effort);
  const thinking = supported.filter((effort) => !['off', 'none'].includes(effort) && rank(effort) >= 0);
  if (requested === 'off') {
    // A template that cannot turn thinking off gets its lowest level.
    return ['off', 'none', 'minimal'].find((effort) => supported.includes(effort)) || [...thinking].sort((a, b) => rank(a) - rank(b))[0] || requested;
  }
  if (thinking.length === 0) return requested;
  const target = rank(requested);
  return [...thinking].sort((a, b) => Math.abs(rank(a) - target) - Math.abs(rank(b) - target) || rank(b) - rank(a))[0];
}

/**
 * Progress of the tool call being streamed (the last one), so the UI can show "Writing index.html… 11K tokens"
 * instead of a bare "Thinking" while a model writes a large file into the arguments.
 */
export function toolCallProgress(calls: Array<{ id?: string; name: string; arguments: string } | undefined>): ToolCallProgress | undefined {
  const current = [...calls].reverse().find((call) => call?.name);
  if (!current) return undefined;
  const target = /"(?:file_path|path)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(current.arguments)?.[1];
  return {
    name: current.name,
    ...(target ? { target: target.replace(/\\(.)/g, '$1') } : {}),
    tokens: Math.ceil(current.arguments.length / 4),
    ...(current.id ? { id: current.id } : {}),
    arguments: current.arguments
  };
}

/**
 * Model servers close idle connections quickly (llama.cpp: Keep-Alive timeout=5s) and Node keeps them for about as
 * long, so a request sent after a few seconds of tool work often went out on a connection the server was closing:
 * "socket hang up" at once, then a retry. A fresh connection per request costs a millisecond on a local network.
 */
const httpClient = axios.create({
  httpAgent: new http.Agent({ keepAlive: false }),
  httpsAgent: new https.Agent({ keepAlive: false })
});

/**
 * Universal provider for any OpenAI-compatible endpoint:
 * Ollama, LM Studio, vLLM, DeepSeek, Groq, Together.ai, OpenRouter, custom servers.
 */
export class OpenAICompatibleProvider implements IModelProvider {
  private static readonly appName = 'Arzeno';
  private static readonly appVersion = packageJson.version;
  providerName: string;
  modelId: string;
  private baseUrl: string;
  private apiKey?: string;
  private timeoutMs: number;
  private reasoningStyle: ReasoningStyle;

  constructor(baseUrl: string, model: string, apiKey?: string, timeoutSeconds = 120, reasoningStyle: ReasoningStyle = 'template', private pricing?: Record<string, { input: number; output: number }>) {
    this.providerName = 'OpenAICompatible';
    this.modelId = model;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.timeoutMs = Math.max(1, timeoutSeconds) * 1000;
    this.reasoningStyle = reasoningStyle;
  }

  /** Adds the reasoning level to a request payload; 'auto' (the default) sends nothing. */
  applyReasoning(payload: Record<string, any>, reasoning: ChatRequest['reasoning']): void {
    if (!reasoning || reasoning === 'auto') {
      // A template with its own default level (medium) that does not take it (Qwen 4: xhigh, high, low, off) fails
      // on every request that names none: once the accepted levels are known, send the closest to that default.
      const accepted = this.reasoningStyle === 'template' ? learnedEfforts.get(this.effortKey()) : undefined;
      if (accepted && !accepted.includes('medium')) payload.chat_template_kwargs = { reasoning_effort: pickEffort('medium', accepted) };
      return;
    }
    if (this.reasoningStyle === 'template') {
      // 'none' is the lowest effort level in templates that take one (Inkling, OpenAI's own scale). A template that
      // rejects a level names the ones it takes; they are learned, and from then on the closest one is sent.
      const supported = learnedEfforts.get(this.effortKey());
      const effort = reasoning === 'off' ? (supported ? pickEffort('off', supported) : 'none') : (supported ? pickEffort(reasoning, supported) : reasoning);
      payload.chat_template_kwargs = reasoning === 'off'
        ? { enable_thinking: false, reasoning_effort: effort }
        : { enable_thinking: true, reasoning_effort: effort };
    } else if (this.reasoningStyle === 'openrouter') {
      payload.reasoning = reasoning === 'off' ? { enabled: false } : { effort: reasoning === 'xhigh' ? 'high' : reasoning };
    }
  }

  private effortKey(): string {
    return `${this.baseUrl}|${this.modelId}`;
  }

  /**
   * Before the first request with a reasoning level, reads which levels the model's template accepts from the
   * server's /props (llama.cpp), once per server and model, so the first request already sends one it takes.
   * Other servers answer 404 at once; an error from the template still teaches the list (learnSupportedEfforts).
   */
  private async probeEfforts(reasoning: ChatRequest['reasoning']): Promise<void> {
    if (this.reasoningStyle !== 'template' || !reasoning || reasoning === 'auto') return;
    const key = this.effortKey();
    if (effortsProbed.has(key) || learnedEfforts.has(key)) return;
    effortsProbed.add(key);
    try {
      const root = this.baseUrl.replace(/\/v1$/, '');
      const response = await httpClient.get(`${root}/props`, { timeout: 3000, ...(this.apiKey ? { headers: { Authorization: `Bearer ${this.apiKey}` } } : {}) });
      const efforts = effortsFromProps(response.data);
      if (efforts) learnedEfforts.set(key, efforts);
    } catch (error: any) {
      // Not llama.cpp (it answered, e.g. 404): the template's error, if any, will say. Not reachable: ask next time.
      if (!error?.response) effortsProbed.delete(key);
    }
  }

  /** The reasoning efforts the model's chat template accepts, once known (from /props or its error); else undefined. */
  knownEfforts(): string[] | undefined {
    return this.reasoningStyle === 'template' ? learnedEfforts.get(this.effortKey()) : undefined;
  }

  /** Reads the efforts the model accepts from the server when not known yet (once per server and model). */
  async detectEfforts(): Promise<string[] | undefined> {
    await this.probeEfforts('medium');
    return this.knownEfforts();
  }

  /**
   * Learns the efforts a template accepts from its error. True when the list is new, so the request is worth
   * sending again at once with the closest accepted level (a list already known means the level was not the cause).
   */
  learnSupportedEfforts(errorText: string): boolean {
    if (this.reasoningStyle !== 'template') return false;
    const efforts = parseSupportedEfforts(errorText);
    if (!efforts) return false;
    const key = this.effortKey();
    const known = learnedEfforts.get(key);
    learnedEfforts.set(key, efforts);
    return JSON.stringify(known) !== JSON.stringify(efforts);
  }

  /**
   * OpenAI-compatible endpoints (Bifrost, vLLM, OpenAI, Anthropic) do not accept
   * a `repeat_penalty` field. Only Ollama does. Sending it to other providers
   * can trigger 400 Bad Request from strict proxies.
   */
  private shouldSendRepeatPenalty(): boolean {
    return /ollama/i.test(this.baseUrl);
  }

  /**
   * POST /chat/completions. A base URL saved without /v1 (http://host:8085/) answers 404 there while the models list
   * may still load: on a 404 the same request is tried once under /v1, and the base URL keeps /v1 when that works.
   */
  private async postChat(payload: Record<string, any>, config: Record<string, any>): Promise<any> {
    const first = `${this.baseUrl}/chat/completions`;
    try {
      return await httpClient.post(first, payload, config);
    } catch (error: any) {
      if (error?.response?.status !== 404) throw error;
      if (/\/v\d+$/.test(this.baseUrl)) {
        error.requestedUrl = first;
        throw error;
      }
      const second = `${this.baseUrl}/v1/chat/completions`;
      try {
        const response = await httpClient.post(second, payload, config);
        this.baseUrl = `${this.baseUrl}/v1`;
        return response;
      } catch (retry: any) {
        if (retry?.response?.status === 404) retry.requestedUrl = second;
        throw retry;
      }
    }
  }

  /** True when an error is worth retrying: rate limit (429), server errors (5xx) or transient socket failures. */
  private static isRetryable(error: any): boolean {
    const status = error?.response?.status;
    if (status === 429 || (status >= 500 && status <= 599)) return true;
    const code = String(error?.code || '');
    return ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EHOSTDOWN'].includes(code)
      || /socket hang up|network timeout|timed out/i.test(String(error?.message || ''));
  }

  /**
   * POST with exponential backoff on retryable errors, honouring the server's Retry-After header when present.
   * A 5xx whose body is a chat-template error (the model rejects the reasoning level) is left to invokeAsync,
   * which learns the accepted levels and retries once — retrying it here would just repeat the same bad request.
   */
  private async postChatWithRetry(payload: Record<string, any>, config: Record<string, any>): Promise<any> {
    let attempt = 0;
    for (;;) {
      try {
        return await this.postChat(payload, config);
      } catch (error: any) {
        const status = error?.response?.status;
        const templateError = status !== undefined && status >= 500 && status <= 599
          && /reasoning effort|chat_template|enable_thinking|does not match the expected|failed to parse input/i.test(String(error?.response?.data?.error?.message || error?.response?.data?.error || ''));
        if (templateError || !OpenAICompatibleProvider.isRetryable(error) || attempt >= 3) throw error;
        const retryAfter = Number(error?.response?.headers?.['retry-after']);
        const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 30_000) : Math.min(1000 * 2 ** attempt, 30_000);
        attempt++;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /** " (POST <address>)" for a 404, so the error says which address does not exist. */
  private whereNotFound(error: any): string {
    return error?.response?.status === 404 && error.requestedUrl ? ` (POST ${error.requestedUrl} was not found: check the base URL, it usually ends with /v1, and the model name)` : '';
  }

  async invokeAsync(request: ChatRequest, tools: ToolDefinition[] = [], signal?: AbortSignal): Promise<ChatCompletionResponse> {
    await this.probeEfforts(request.reasoning);
    const startedAt = Date.now();
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': `${OpenAICompatibleProvider.appName}/${OpenAICompatibleProvider.appVersion}`,
        'X-App-Name': OpenAICompatibleProvider.appName,
        'X-App-Version': OpenAICompatibleProvider.appVersion
      };
      if (this.apiKey) {
        headers['Authorization'] = `Bearer ${this.apiKey}`;
      }

      const payload: Record<string, any> = {
        model: this.modelId,
        messages: this.normalizeMessages(request.messages),
        temperature: request.temperature ?? 0.7,
        max_tokens: request.max_tokens || 4000
      };
      if (this.shouldSendRepeatPenalty() && request.repeat_penalty) {
        payload.repeat_penalty = request.repeat_penalty;
      }
      this.applyReasoning(payload, request.reasoning);

      if (tools.length > 0) {
        payload.tools = tools.map((tool) => ({
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters
          }
        }));
        payload.tool_choice = 'auto';
      } else {
        payload.tool_choice = 'none';
      }

      const response = await this.postChatWithRetry(payload, {
        headers,
        timeout: this.timeoutMs,
        signal
      });

      const data = response.data;
      const choice = data.choices[0];
      const parsedText = this.extractTextToolCalls(choice?.message?.content || '');
      const metrics = this.createMetrics(data.usage, request.messages, parsedText.content, Date.now() - startedAt);
      return {
        content: parsedText.content,
        tool_calls: [...this.extractToolCalls(choice?.message?.tool_calls), ...parsedText.tool_calls],
        stop_reason: choice?.finish_reason || 'stop',
        reasoning: this.extractReasoning(choice?.message),
        metrics
      };
    } catch (error: any) {
      const detail = this.extractErrorDetail(error);
      if (this.learnSupportedEfforts(detail || '')) return this.invokeAsync(request, tools, signal);
      throw Object.assign(new Error(`Failed to invoke OpenAI-compatible provider: ${detail || error?.message || `HTTP ${error?.response?.status || 'unknown'}`}${this.whereNotFound(error)}`), { status: error?.response?.status as number | undefined });
    }
  }

  /**
   * Streaming requests use responseType "stream", so on an HTTP error the body is an unread stream, not JSON:
   * without reading it the agent only saw "Request failed with status code 400" and could not recognise a
   * context overflow (llama.cpp: {"error":{"message":"request (N tokens) exceeds the available context size"}}).
   */
  private async readErrorDetail(error: any): Promise<string> {
    const data = error?.response?.data;
    if (!data || typeof data.on !== 'function') return this.extractErrorDetail(error);
    const text = await new Promise<string>((resolve) => {
      let body = '';
      const timer = setTimeout(() => resolve(body), 5000);
      data.on('data', (chunk: Buffer | string) => { if (body.length < 65536) body += chunk.toString(); });
      data.on('end', () => { clearTimeout(timer); resolve(body); });
      data.on('error', () => { clearTimeout(timer); resolve(body); });
    });
    try {
      return this.extractErrorDetail({ response: { data: JSON.parse(text) } });
    } catch {
      return text.trim().slice(0, 2000);
    }
  }

  /**
   * Extracts the human-readable error body from an axios error. Servers differ in where they put it:
   * OpenAI and llama.cpp return `{"error": {"message": "..."}}`, some servers `{"error": "..."}`,
   * and some a bare string body.
   */
  private extractErrorDetail(error: any): string {
    const data = error?.response?.data;
    if (typeof data === 'string') return data;
    if (!data || typeof data !== 'object') return '';
    if (data.error) {
      if (typeof data.error === 'string') return data.error;
      if (typeof data.error === 'object') return data.error.message || JSON.stringify(data.error);
    }
    if (typeof data.message === 'string') return data.message;
    return '';
  }

  async embedAsync(input: string | string[], model = this.modelId): Promise<number[][]> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': `${OpenAICompatibleProvider.appName}/${OpenAICompatibleProvider.appVersion}`,
      'X-App-Name': OpenAICompatibleProvider.appName,
      'X-App-Version': OpenAICompatibleProvider.appVersion
    };
    if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;
    try {
      const response = await httpClient.post(`${this.baseUrl}/embeddings`, { model, input }, { headers, timeout: this.timeoutMs });
      const values = Array.isArray(response.data?.data) ? response.data.data : [];
      return values.sort((left: any, right: any) => (left.index || 0) - (right.index || 0)).map((entry: any) => entry.embedding).filter((embedding: any): embedding is number[] => Array.isArray(embedding));
    } catch (error: any) {
      const detail = this.extractErrorDetail(error);
      throw new Error(`Provider embeddings request failed: ${detail || error?.message || `HTTP ${error?.response?.status || 'unknown'}`}`);
    }
  }

  async invokeStreamAsync(
    request: ChatRequest,
    tools: ToolDefinition[] = [],
    onContent: (content: string, metrics?: GenerationMetrics, reasoning?: string, toolProgress?: ToolCallProgress) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    await this.probeEfforts(request.reasoning);
    const startedAt = Date.now();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': `${OpenAICompatibleProvider.appName}/${OpenAICompatibleProvider.appVersion}`,
      'X-App-Name': OpenAICompatibleProvider.appName,
      'X-App-Version': OpenAICompatibleProvider.appVersion
    };
    if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;

    const payload: Record<string, any> = {
      model: this.modelId,
      messages: this.normalizeMessages(request.messages),
      temperature: request.temperature ?? 0.7,
      max_tokens: request.max_tokens || 4000,
      stream: true,
      stream_options: { include_usage: true }
    };
    if (this.shouldSendRepeatPenalty() && request.repeat_penalty) {
      payload.repeat_penalty = request.repeat_penalty;
    }
    this.applyReasoning(payload, request.reasoning);
    if (tools.length > 0) {
      payload.tools = tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters }
      }));
      payload.tool_choice = 'auto';
    }

    let response;
    try {
      response = await this.postChat(payload, {
        headers,
        timeout: this.timeoutMs,
        signal,
        responseType: 'stream'
      });
    } catch (error: any) {
      const detail = await this.readErrorDetail(error);
      if (this.learnSupportedEfforts(detail || '')) return this.invokeStreamAsync(request, tools, onContent, signal);
      throw Object.assign(new Error(`Failed to invoke OpenAI-compatible provider: ${detail || error?.message || `HTTP ${error?.response?.status || 'unknown'}`}${this.whereNotFound(error)}`), { status: error?.response?.status as number | undefined });
    }
    return new Promise((resolve, reject) => {
      let buffer = '';
      let content = '';
      let reasoning = '';
      let stopReason = 'stop';
      let usage: any;
      const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
      const abortStream = () => response.data.destroy(new Error('Request aborted.'));
      signal?.addEventListener('abort', abortStream, { once: true });

      const processLine = (line: string) => {
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') return;
        try {
          const parsed = JSON.parse(data);
          usage = parsed.usage || usage;
          const delta = parsed.choices?.[0];
          const text = delta?.delta?.content || '';
          const reasoningText = delta?.delta?.reasoning_content
            || delta?.delta?.reasoning
            || delta?.delta?.thinking
            || this.extractReasoningDetails(delta?.delta?.reasoning_details);
          if (text) {
            content += text;
          }
          if (reasoningText) {
            reasoning += reasoningText;
          }
          if (delta?.finish_reason) stopReason = delta.finish_reason;
          for (const toolCall of delta?.delta?.tool_calls || []) {
            const current = toolCalls[toolCall.index] || { id: '', name: '', arguments: '' };
            current.id = current.id || toolCall.id || '';
            current.name = current.name || toolCall.function?.name || '';
            current.arguments += toolCall.function?.arguments || '';
            toolCalls[toolCall.index] = current;
          }
          onContent(content, this.createMetrics(usage, request.messages, content + reasoning + toolCalls.map((call) => call.arguments).join(''), Date.now() - startedAt), reasoning, toolCallProgress(toolCalls));
        } catch {
          // Ignore incomplete or non-JSON SSE lines.
        }
      };

      // A chunk may end in the middle of a letter: the decoder keeps its first bytes for the next one.
      const decoder = new StringDecoder('utf8');
      response.data.on('data', (chunk: Buffer) => {
        buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        lines.forEach(processLine);
      });
      response.data.on('end', () => {
        signal?.removeEventListener('abort', abortStream);
        if (buffer) processLine(buffer);
        const parsedText = this.extractTextToolCalls(content);
        const parsedToolCalls = toolCalls.filter((call) => call.name).map((call) => {
          let parameters: Record<string, any> = {};
          let invalidArguments = false;
          try {
            parameters = JSON.parse(call.arguments || '{}') as Record<string, any>;
          } catch {
            invalidArguments = true;
          }
          return {
            id: call.id || `call_${Math.random().toString(36).slice(2)}`,
            name: call.name,
            parameters,
            ...(invalidArguments ? { invalidArguments, rawArguments: call.arguments } : {})
          };
        });
        resolve({
          content: parsedText.content,
          tool_calls: [...parsedToolCalls, ...parsedText.tool_calls],
          stop_reason: stopReason,
          reasoning: reasoning || undefined,
          metrics: this.createMetrics(usage, request.messages, parsedText.content + reasoning + toolCalls.map((call) => call.arguments).join(''), Date.now() - startedAt)
        });
      });
      response.data.on('error', (error: Error) => {
        signal?.removeEventListener('abort', abortStream);
        reject(error);
      });
    });
  }

  private estimateOutputTokens(content: string): number {
    return Math.max(1, Math.ceil(content.length / 4));
  }

  private estimatePromptTokens(messages: ChatMessage[]): number {
    return Math.max(1, Math.ceil(JSON.stringify(messages).length / 4));
  }

  private createMetrics(usage: any, messages: ChatMessage[], output: string, durationMs: number): GenerationMetrics {
    const reportedPromptTokens = Number(usage?.prompt_tokens ?? usage?.prompt_token_count ?? usage?.prompt_eval_count);
    const promptTokens = reportedPromptTokens || this.estimatePromptTokens(messages);
    const completionTokens = Number(usage?.completion_tokens ?? usage?.completion_token_count ?? usage?.eval_count) || this.estimateOutputTokens(output);
    const totalTokens = Number(usage?.total_tokens) || promptTokens + completionTokens;
    const costUsd = estimateCostUsd(this.modelId, promptTokens, completionTokens, this.pricing);
    return {
      tokens: completionTokens,
      durationMs,
      tokensPerSecond: completionTokens / Math.max(durationMs / 1000, 0.001),
      promptTokens,
      completionTokens,
      totalTokens,
      ...(reportedPromptTokens ? {} : { promptTokensEstimated: true }),
      ...(costUsd !== undefined && { costUsd })
    };
  }

  private extractReasoning(message: any): string | undefined {
    const direct = message?.reasoning_content || message?.reasoning || message?.thinking;
    if (typeof direct === 'string' && direct.trim()) return direct;
    return this.extractReasoningDetails(message?.reasoning_details) || undefined;
  }

  private extractReasoningDetails(details: any): string {
    if (!Array.isArray(details)) return '';
    return details
      .map((detail) => typeof detail === 'string' ? detail : detail?.text || detail?.content || '')
      .filter((text): text is string => typeof text === 'string' && text.length > 0)
      .join('');
  }

  private normalizeMessages(messages: ChatMessage[]): ChatMessage[] {
    const system = messages.filter((message) => message.role === 'system');
    const rest = messages.filter((message) => message.role !== 'system');
    return system.length > 0
      ? [{ role: 'system', content: system.map((message) => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n\n') }, ...rest]
      : rest;
  }

  async testConnectionAsync(): Promise<boolean> {
    return (await this.checkConnectionAsync()).ok;
  }

  /** Connection check with a human-readable outcome (reachable, authenticated, how many models). */
  async checkConnectionAsync(): Promise<{ ok: boolean; message: string; modelCount?: number; latencyMs?: number }> {
    const startedAt = Date.now();
    try {
      const response = await httpClient.get(`${this.baseUrl}/models`, { headers: this.requestHeaders(), timeout: Math.min(this.timeoutMs, 20000) });
      const latencyMs = Date.now() - startedAt;
      const payload = response.data;
      const models = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : Array.isArray(payload) ? payload : [];
      return { ok: true, message: `Connected in ${latencyMs} ms${models.length ? ` · ${models.length} model(s) available` : ''}.`, modelCount: models.length, latencyMs };
    } catch (error: any) {
      const status = error?.response?.status;
      const detail = error?.response?.data?.error?.message || error?.response?.data?.message;
      const reason = status === 401 || status === 403 ? `authentication failed (HTTP ${status}); check the API key`
        : status === 404 ? `${this.baseUrl}/models was not found (HTTP 404); check the base URL (it usually ends with /v1)`
        : status ? `HTTP ${status}${detail ? `: ${detail}` : ''}`
        : error?.code === 'ECONNREFUSED' ? `nothing is listening at ${this.baseUrl} (is the server running?)`
        : error?.code === 'ENOTFOUND' ? `host not found: ${this.baseUrl}`
        : error?.code === 'ECONNABORTED' || /timeout/i.test(error?.message || '') ? 'the server did not answer in time'
        : error?.message || String(error);
      return { ok: false, message: reason };
    }
  }

  private slotsPromise?: Promise<number | undefined>;

  /**
   * Requests the server can run at the same time. llama.cpp reports its slots (-np) in /props: with one slot,
   * parallel requests queue up and each one evicts the other's prompt cache, so the agent runs sub-agents in turn.
   */
  parallelSlots(): Promise<number | undefined> {
    if (!this.slotsPromise) {
      const root = this.baseUrl.replace(/\/+$/, '').replace(/\/(?:v1|openai\/v1|api\/v1)$/i, '');
      this.slotsPromise = httpClient.get(`${root}/props`, { headers: this.requestHeaders(), timeout: 4000 })
        .then((response) => {
          const slots = Number(response.data?.total_slots);
          return Number.isFinite(slots) && slots > 0 ? slots : undefined;
        })
        .catch(() => undefined);
    }
    return this.slotsPromise;
  }

  private requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'User-Agent': `${OpenAICompatibleProvider.appName}/${OpenAICompatibleProvider.appVersion}`,
      'X-App-Name': OpenAICompatibleProvider.appName,
      'X-App-Version': OpenAICompatibleProvider.appVersion
    };
    if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;
    return headers;
  }

  async listModelsAsync(): Promise<ProviderModel[]> {
    const headers = this.requestHeaders();
    const response = await httpClient.get(`${this.baseUrl}/models`, { headers, timeout: this.timeoutMs });
    const payload = response.data;
    const rawModels = [
      ...(Array.isArray(payload?.data) ? payload.data : []),
      ...(Array.isArray(payload?.models) ? payload.models : []),
      ...(Array.isArray(payload) ? payload : [])
    ];
    const modelMap = new Map<string, ProviderModel>();
    // What a model was trained with is not what the server runs it with: used only when nothing else says.
    const trained = new Map<string, number>();
    for (const model of rawModels) {
      const normalized = this.normalizeProviderModel(model);
      if (!normalized) continue;
      const meta = model?.meta || model?.metadata || model?.details || {};
      const maximum = this.firstPositiveNumber(model?.max_context_length, meta.n_ctx_train);
      if (maximum) trained.set(normalized.id, maximum);
      const existing = modelMap.get(normalized.id);
      modelMap.set(normalized.id, {
        id: normalized.id,
        contextLength: existing?.contextLength || normalized.contextLength,
        // A server can list a model twice (llama.cpp: "models" and "data"); any entry saying "images" wins.
        vision: existing?.vision || normalized.vision ? true : existing?.vision ?? normalized.vision
      });
    }
    const models = [...modelMap.values()].sort((a: ProviderModel, b: ProviderModel) => a.id.localeCompare(b.id));
    if (models.some((model) => !model.contextLength || model.vision === undefined)) await this.enrichContextLengths(models);
    for (const model of models) model.contextLength ??= trained.get(model.id);
    return models;
  }

  /** Reads "accepts images" from the shapes servers use: OpenRouter/llama.cpp modalities, Ollama capabilities, LM Studio type. */
  private visionFrom(entry: any): boolean | undefined {
    const modalities = entry?.architecture?.input_modalities ?? entry?.input_modalities;
    if (Array.isArray(modalities)) return modalities.some((item: unknown) => String(item).toLowerCase() === 'image');
    if (typeof entry?.architecture?.modality === 'string') return /image/i.test(entry.architecture.modality.split('->')[0]);
    if (Array.isArray(entry?.capabilities)) return entry.capabilities.some((item: unknown) => /^(vision|image|multimodal)$/i.test(String(item)));
    if (entry?.type === 'vlm') return true;
    if (entry?.type === 'llm') return false;
    if (typeof entry?.modalities?.vision === 'boolean') return entry.modalities.vision;
    return undefined;
  }

  /**
   * Most local servers leave the context window out of /v1/models but report it through their own API.
   * Each probe is short and best effort: a server that does not have the endpoint is simply skipped.
   */
  private async enrichContextLengths(models: ProviderModel[]): Promise<void> {
    const root = this.baseUrl.replace(/\/+$/, '').replace(/\/(?:v1|openai\/v1|api\/v1)$/i, '');
    const headers = this.requestHeaders();
    const timeout = 4000;
    const found = new Map<string, number>();
    const remember = (id: unknown, ...values: unknown[]) => {
      const value = this.firstPositiveNumber(...values);
      if (typeof id === 'string' && value && !found.has(id)) found.set(id, value);
    };
    const get = (url: string) => httpClient.get(url, { headers, timeout }).then((response) => response.data);
    const vision = new Map<string, boolean>();
    const rememberVision = (id: unknown, value: boolean | undefined) => {
      if (typeof id === 'string' && value !== undefined && !vision.has(id)) vision.set(id, value);
    };
    const missing = () => models.filter((model) => (!model.contextLength && !found.has(model.id)) || (model.vision === undefined && !vision.has(model.id)));

    await Promise.allSettled([
      // LM Studio: loaded context first (what will actually be used), then the model maximum; type "vlm" accepts images.
      get(`${root}/api/v0/models`).then((data) => {
        for (const entry of Array.isArray(data?.data) ? data.data : []) {
          remember(entry?.id, entry?.loaded_context_length, entry?.max_context_length);
          rememberVision(entry?.id, this.visionFrom(entry));
        }
      }),
      // LiteLLM proxy.
      get(`${root}/model/info`).then((data) => {
        for (const entry of Array.isArray(data?.data) ? data.data : []) remember(entry?.model_name, entry?.model_info?.max_input_tokens, entry?.model_info?.max_tokens);
      }),
      // llama.cpp server: one loaded model, context in /props.
      get(`${root}/props`).then((data) => {
        const context = this.firstPositiveNumber(data?.default_generation_settings?.n_ctx, data?.n_ctx);
        if (context && models.length === 1) remember(models[0].id, context);
        // modalities.vision is true only when the server was started with an image projector (--mmproj).
        if (models.length === 1) rememberVision(models[0].id, this.visionFrom(data));
      }),
      // Text Generation Inference: one model.
      get(`${root}/info`).then((data) => {
        const context = this.firstPositiveNumber(data?.max_input_tokens, data?.max_input_length, data?.max_total_tokens);
        if (context && models.length === 1) remember(models[0].id, context);
      })
    ]);

    // Ollama: per-model details; num_ctx (the configured window) wins over the model's trained maximum.
    const ollamaCandidates = missing().slice(0, 40);
    if (ollamaCandidates.length > 0) {
      const isOllama = await get(`${root}/api/version`).then((data) => typeof data?.version === 'string', () => false);
      if (isOllama) {
        await Promise.allSettled(ollamaCandidates.map((model) => httpClient.post(`${root}/api/show`, { model: model.id }, { headers, timeout }).then((response) => {
          const data = response.data || {};
          const configured = String(data.parameters || '').match(/^\s*num_ctx\s+(\d+)/m)?.[1];
          const trained = Object.entries(data.model_info || {}).find(([key]) => key.endsWith('.context_length'))?.[1];
          remember(model.id, configured, trained);
          rememberVision(model.id, Array.isArray(data.capabilities) ? data.capabilities.includes('vision') : undefined);
        })));
      }
    }

    for (const model of models) {
      if (!model.contextLength && found.has(model.id)) model.contextLength = found.get(model.id);
      if (model.vision === undefined && vision.has(model.id)) model.vision = vision.get(model.id);
    }
  }

  private firstPositiveNumber(...values: unknown[]): number | undefined {
    for (const value of values) {
      const numberValue = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
      if (Number.isFinite(numberValue) && numberValue > 0) return numberValue;
    }
    return undefined;
  }

  private normalizeProviderModel(model: any): ProviderModel | undefined {
    if (typeof model === 'string') return { id: model };
    const metadata = model?.meta || model?.metadata || model?.details || {};
    const id = model?.id || model?.model || model?.name;
    if (typeof id !== 'string' || !id.trim()) return undefined;
    const contextLength = this.firstPositiveNumber(
      model?.context_length,
      model?.contextLength,
      model?.context_window,
      model?.max_model_len,
      model?.loaded_context_length,
      model?.input_token_limit,
      metadata.n_ctx,
      metadata.context_length,
      metadata.contextLength
    );
    return { id: id.trim(), contextLength, vision: this.visionFrom(model) };
  }

  private extractToolCalls(toolCalls: any[] | undefined): Array<{ id: string; name: string; parameters: Record<string, any>; invalidArguments?: boolean; rawArguments?: string }> {
    if (!toolCalls) {
      return [];
    }
    return toolCalls.map((tc) => {
      const raw = tc.function?.arguments;
      let invalidArguments = false;
      if (typeof raw === 'string' && raw.trim()) {
        try { JSON.parse(raw); } catch { invalidArguments = true; }
      }
      return {
        id: tc.id || `call_${Math.random().toString(36).slice(2)}`,
        name: this.normalizeToolName(tc.function?.name),
        parameters: typeof raw === 'object' && raw ? raw : this.parseArguments(raw || '{}'),
        ...(invalidArguments ? { invalidArguments, rawArguments: raw as string } : {})
      };
    }).filter((toolCall) => toolCall.name);
  }

  private extractTextToolCalls(content: string): { content: string; tool_calls: Array<{ id: string; name: string; parameters: Record<string, any> }> } {
    const toolCalls: Array<{ id: string; name: string; parameters: Record<string, any> }> = [];
    const parseJsonToolCall = (body: string, id?: string): void => {
      try {
        const parsed = JSON.parse(body);
        const rawName = parsed.name || parsed.function?.name;
        const rawArguments = parsed.arguments || parsed.function?.arguments || {};
        const parameters = typeof rawArguments === 'string' ? this.parseArguments(rawArguments) : rawArguments;
        if (rawName) {
          toolCalls.push({
            id: id || parsed.id || `call_${Math.random().toString(36).slice(2)}`,
            name: this.normalizeToolName(rawName),
            parameters: parameters && typeof parameters === 'object' ? parameters : {}
          });
        }
      } catch {
        // Leave malformed model output visible instead of silently deleting it.
      }
    };
    const dsmlFunctionCallBlock = /<｜DSML｜tool_call>\s*<function_call>\s*([\s\S]*?)\s*<\/function_call>\s*<\/｜DSML｜tool_call>/gi;
    let cleanContent = content.replace(dsmlFunctionCallBlock, (_match, body: string) => {
      parseJsonToolCall(body);
      return '';
    }).trim();
    const toolBlock = /(?:<tool_call>\s*)?<function=([^>]+)>([\s\S]*?)<\/function>(?:\s*<\/tool_call>)?/gi;
    cleanContent = cleanContent.replace(toolBlock, (_match, rawName: string, body: string) => {
      const parameters: Record<string, any> = {};
      const parameterPattern = /<parameter=([^>]+)>([\s\S]*?)<\/parameter>/gi;
      let parameterMatch: RegExpExecArray | null;
      while ((parameterMatch = parameterPattern.exec(body))) {
        const name = parameterMatch[1].trim();
        // File text keeps its indentation and stays text, also when it happens to be valid JSON (a package.json).
        parameters[name] = ['content', 'old_string', 'new_string'].includes(name)
          ? parameterMatch[2].replace(/^\r?\n/, '').replace(/\r?\n$/, '')
          : this.parseValue(parameterMatch[2]);
      }
      toolCalls.push({
        id: `call_${Math.random().toString(36).slice(2)}`,
        name: this.normalizeToolName(rawName.trim()),
        parameters
      });
      return '';
    }).trim();
    const jsonToolBlock = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
    cleanContent = cleanContent.replace(jsonToolBlock, (_match, body: string) => {
      const beforeCount = toolCalls.length;
      parseJsonToolCall(body);
      if (toolCalls.length === beforeCount) return _match;
      return '';
    }).trim();
    return { content: cleanContent, tool_calls: toolCalls.filter((toolCall) => toolCall.name) };
  }

  private normalizeToolName(name: string): string {
    const aliases: Record<string, string> = {
      list_files: 'list_directory',
      list_directory: 'list_directory'
    };
    return aliases[name] || name;
  }

  private parseArguments(value: string): Record<string, any> {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private parseValue(value: string): any {
    const trimmed = value.trim();
    try { return JSON.parse(trimmed); } catch { return trimmed; }
  }
}
