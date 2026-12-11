import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_REDACTION, REDACTION_CATEGORIES, RedactionCategory, RedactionConfig } from '../../types/settings';
import { ChatCompletionResponse, ChatMessage, ChatRequest, GenerationMetrics, ProviderModel, ToolCall, ToolCallProgress, ToolDefinition } from '../../types';
import { IModelProvider } from '../../providers/IModelProvider';

export { DEFAULT_REDACTION, REDACTION_CATEGORIES };
export type { RedactionCategory, RedactionConfig };

const LABELS: Record<string, [string, string]> = {
  apiKeys: ['API key', 'API keys'],
  privateKeys: ['private key', 'private keys'],
  connectionStrings: ['password in a connection string', 'passwords in connection strings'],
  envValues: ['value from a .env file', 'values from .env files'],
  email: ['email address', 'email addresses'],
  phone: ['phone number', 'phone numbers'],
  iban: ['IBAN', 'IBANs'],
  cnp: ['personal ID number', 'personal ID numbers'],
  card: ['card number', 'card numbers'],
  entropy: ['random-looking secret', 'random-looking secrets'],
  custom: ['custom match', 'custom matches']
};

interface Rule {
  category: RedactionCategory | 'custom';
  pattern: RegExp;
  /** Capture group to hide (default: the whole match). */
  group?: number;
  validate?: (match: string) => boolean;
}

const luhn = (digits: string): boolean => {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
};

const ibanValid = (value: string): boolean => {
  const rearranged = value.slice(4) + value.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const code = char.charCodeAt(0);
    const piece = code >= 65 ? String(code - 55) : char;
    for (const digit of piece) remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return remainder === 1;
};

const cnpValid = (value: string): boolean => {
  const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
  const sum = weights.reduce((total, weight, index) => total + weight * (value.charCodeAt(index) - 48), 0);
  const check = sum % 11 === 10 ? 1 : sum % 11;
  return check === value.charCodeAt(12) - 48;
};

/** `password = loadPassword()` or `token: process.env.TOKEN` is code, not a secret. */
const looksLikeLiteralSecret = (value: string): boolean =>
  !/[(){}$<>]/.test(value) && !/^(?:process|os|this|self|config|settings|env|args|params|input|options|request|req)\b/i.test(value) && (/\d/.test(value) || (value.length >= 12 && !value.includes('.')));

const shannon = (value: string): number => {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) || 0) + 1);
  let bits = 0;
  for (const count of counts.values()) { const p = count / value.length; bits -= p * Math.log2(p); }
  return bits;
};

/** A long string of mixed letters and digits that is not a hash or an id: most likely a token or a key with no recognisable prefix. */
const looksRandom = (value: string): boolean =>
  !/^[0-9a-f]+$/i.test(value) && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(value) &&
  /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value) && shannon(value) >= 3.5;

const RULES: Rule[] = [
  { category: 'privateKeys', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { category: 'connectionStrings', pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]{3,})@/gi, group: 1 },
  { category: 'connectionStrings', pattern: /\b(?:password|pwd)=([^;"'\s]{3,})/gi, group: 1 },
  { category: 'apiKeys', pattern: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { category: 'apiKeys', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/g },
  { category: 'apiKeys', pattern: /\bgithub_pat_[A-Za-z0-9_]{40,}/g },
  { category: 'apiKeys', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { category: 'apiKeys', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { category: 'apiKeys', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { category: 'apiKeys', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { category: 'apiKeys', pattern: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/g, group: 1 },
  { category: 'apiKeys', pattern: /\b(?:api[_-]?key|secret|token|passwd|password|pwd)["']?\s*[:=]\s*["']?([^\s"',;<>]{8,})/gi, group: 1, validate: looksLikeLiteralSecret },
  { category: 'entropy', pattern: /(?<![\w/.+=-])[A-Za-z0-9_-]{32,}={0,2}(?![\w/+-])/g, validate: looksRandom },
  { category: 'iban', pattern: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, validate: ibanValid },
  { category: 'cnp', pattern: /\b[1-8]\d{12}\b/g, validate: cnpValid },
  { category: 'card', pattern: /\b\d(?:[ -]?\d){12,18}\b/g, validate: (value) => luhn(value.replace(/[ -]/g, '')) },
  { category: 'email', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g },
  { category: 'phone', pattern: /(?<![\w.])\+\d{1,3}[\s.-]?\d{2,4}(?:[\s.-]?\d{2,4}){2,3}(?!\d)/g },
  { category: 'phone', pattern: /(?<![\w.])0[237]\d{8}(?!\d)/g }
];

const SENSITIVE_ENV_KEY = /key|secret|token|pass|pwd|auth|credential|private|dsn|salt|signature/i;

/** True for addresses on this machine or its local network, where a model server does not leave the user's own premises. */
export function isLocalEndpoint(baseUrl: string): boolean {
  let host: string;
  try { host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return false; }
  if (host === 'localhost' || host === '::1' || host === 'host.docker.internal' || host.endsWith('.local') || host.endsWith('.localhost') || host.endsWith('.internal')) return true;
  const parts = host.split('.').map(Number);
  if (parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
    const [a, b] = parts;
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  return false;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replaces sensitive values with stable placeholders ([REDACTED_API_KEY_1]) before text leaves for a model, and puts the real
 * values back in what the model sends to tools. The same value always gets the same placeholder, so the text sent
 * for earlier turns never changes and a local server's prompt cache stays valid.
 */
export class Redactor {
  private readonly toPlaceholder = new Map<string, string>();
  private readonly toValue = new Map<string, string>();
  private readonly counters = new Map<string, number>();
  private readonly rules: Rule[];
  private envValues: string[] | undefined;
  /** Distinct values found since the last takeNew(), by category. */
  private fresh: Array<{ category: string; where: string }> = [];

  constructor(private readonly config: RedactionConfig, private readonly projectRoot: string) {
    this.rules = RULES.filter((rule) => config.categories[rule.category as RedactionCategory]);
    for (const entry of config.customPatterns || []) {
      const text = entry.trim();
      if (!text) continue;
      try {
        const regex = /^\/(.+)\/([a-z]*)$/.exec(text);
        const pattern = regex ? new RegExp(regex[1], regex[2].includes('g') ? regex[2] : `${regex[2]}g`) : new RegExp(escapeRegExp(text), 'gi');
        this.rules.push({ category: 'custom', pattern });
      } catch {
        // An invalid expression is skipped; the settings screen shows no error for it.
      }
    }
  }

  private loadEnvValues(): string[] {
    if (this.envValues) return this.envValues;
    const values = new Set<string>();
    if (this.config.categories.envValues) {
      try {
        for (const name of fs.readdirSync(this.projectRoot)) {
          if (!/^\.env(\..+)?$/.test(name) || /\.(example|sample|template)$/i.test(name)) continue;
          const text = fs.readFileSync(path.join(this.projectRoot, name), 'utf8').slice(0, 200000);
          for (const line of text.split(/\r?\n/)) {
            const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
            if (!match || !SENSITIVE_ENV_KEY.test(match[1])) continue;
            const value = match[2].trim().replace(/^(["'])(.*)\1$/, '$2');
            if (value.length >= 8) values.add(value);
          }
        }
      } catch {
        // No readable project folder: nothing to learn from .env files.
      }
    }
    this.envValues = [...values].sort((a, b) => b.length - a.length);
    return this.envValues;
  }

  private placeholderFor(value: string, category: string, where: string): string {
    const known = this.toPlaceholder.get(value);
    if (known) return known;
    const n = (this.counters.get(category) || 0) + 1;
    this.counters.set(category, n);
    const tag = category.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
    const placeholder = `[REDACTED_${tag}_${n}]`;
    this.toPlaceholder.set(value, placeholder);
    this.toValue.set(placeholder, value);
    this.fresh.push({ category, where });
    return placeholder;
  }

  mask(text: string, where = ''): string {
    if (!text) return text;
    let out = text;
    for (const value of this.loadEnvValues()) {
      if (out.includes(value)) out = out.split(value).join(this.placeholderFor(value, 'envValues', where));
    }
    // Values already known (found earlier, in any form) are always hidden again.
    for (const [value, placeholder] of this.toPlaceholder) {
      if (value.length >= 6 && out.includes(value)) out = out.split(value).join(placeholder);
    }
    for (const rule of this.rules) {
      rule.pattern.lastIndex = 0;
      out = out.replace(rule.pattern, (...args: any[]) => {
        const match = args[0] as string;
        const secret = rule.group ? (args[rule.group] as string | undefined) : match;
        if (!secret || secret.startsWith('[REDACTED_') || (rule.validate && !rule.validate(secret))) return match;
        const placeholder = this.placeholderFor(secret, rule.category, where);
        return rule.group ? match.replace(secret, placeholder) : placeholder;
      });
    }
    return out;
  }

  /** Masks text only to show it (the context viewer): no notice is queued for it. */
  maskQuiet(text: string): string {
    const before = this.fresh.length;
    const out = this.mask(text, '');
    this.fresh.length = before;
    return out;
  }

  /** Puts the real values back. `escape` is for text inside a JSON string. */
  unmask(text: string, escape?: (value: string) => string): string {
    if (!text || this.toValue.size === 0 || !text.includes('[REDACTED_')) return text;
    return text.replace(/\[REDACTED_[A-Z_]+_\d+\]/g, (placeholder) => {
      const value = this.toValue.get(placeholder);
      return value === undefined ? placeholder : escape ? escape(value) : value;
    });
  }

  unmaskDeep<T>(value: T): T {
    if (typeof value === 'string') return this.unmask(value) as unknown as T;
    if (Array.isArray(value)) return value.map((item) => this.unmaskDeep(item)) as unknown as T;
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.unmaskDeep(item)])) as T;
    return value;
  }

  maskMessages(messages: ChatMessage[]): ChatMessage[] {
    const roleName: Record<string, string> = { system: 'the instructions', user: 'your message', assistant: 'a model reply', tool: 'a tool result' };
    return messages.map((message) => {
      const where = roleName[message.role] || '';
      const copy: ChatMessage = { ...message };
      if (typeof message.content === 'string') copy.content = this.mask(message.content, where);
      else if (Array.isArray(message.content)) copy.content = message.content.map((part) => part.type === 'text' && part.text ? { ...part, text: this.mask(part.text, where) } : part);
      if (message.tool_calls) {
        copy.tool_calls = message.tool_calls.map((call) => {
          let args = call.function.arguments;
          try { args = JSON.stringify(this.maskDeep(JSON.parse(args), where)); } catch { args = this.mask(args, where); }
          return { ...call, function: { ...call.function, arguments: args } };
        });
      }
      return copy;
    });
  }

  private maskDeep(value: any, where: string): any {
    if (typeof value === 'string') return this.mask(value, where);
    if (Array.isArray(value)) return value.map((item) => this.maskDeep(item, where));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.maskDeep(item, where)]));
    return value;
  }

  /** What was newly hidden since the last call, as a sentence for the user; undefined when nothing new. */
  takeNotice(): string | undefined {
    if (this.fresh.length === 0) return undefined;
    const counts = new Map<string, number>();
    const places = new Set<string>();
    for (const item of this.fresh) {
      counts.set(item.category, (counts.get(item.category) || 0) + 1);
      if (item.where) places.add(item.where);
    }
    this.fresh = [];
    const parts = [...counts].sort(([x], [y]) => x.localeCompare(y)).map(([category, count]) => `${count} ${LABELS[category]?.[count === 1 ? 0 : 1] || category}`);
    const where = places.size > 0 ? ` (found in ${[...places].join(', ')})` : '';
    return `Arzeno did not send ${parts.join(', ')}${where}: replaced by placeholders, and put back when the model uses them in a tool.`;
  }
}

const jsonEscape = (value: string): string => JSON.stringify(value).slice(1, -1);

/** Wraps a model provider: masks what it is sent, restores what comes back. */
export class RedactingProvider implements IModelProvider {
  constructor(private readonly inner: IModelProvider, private readonly redactor: Redactor, private readonly onNotice: (message: string) => void) {
    if (inner.embedAsync) this.embedAsync = (input, model) => inner.embedAsync!(input, model);
    if (inner.parallelSlots) this.parallelSlots = () => inner.parallelSlots!();
    if (inner.invokeStreamAsync) this.invokeStreamAsync = (request, tools, onContent, signal) => this.stream(request, tools, onContent, signal);
  }

  get providerName(): string { return this.inner.providerName; }
  get modelId(): string { return this.inner.modelId; }

  /** What the model would receive for this text. */
  maskText(text: string): string { return this.redactor.maskQuiet(text); }

  private maskRequest(request: ChatRequest): ChatRequest {
    const masked = { ...request, messages: this.redactor.maskMessages(request.messages) };
    const notice = this.redactor.takeNotice();
    if (notice) this.onNotice(notice);
    return masked;
  }

  private restore(response: ChatCompletionResponse): ChatCompletionResponse {
    const restored: ChatCompletionResponse = { ...response, content: this.redactor.unmask(response.content) };
    if (response.reasoning) restored.reasoning = this.redactor.unmask(response.reasoning);
    restored.tool_calls = (response.tool_calls || []).map((call): ToolCall => ({
      ...call,
      parameters: this.redactor.unmaskDeep(call.parameters),
      ...(call.rawArguments ? { rawArguments: this.redactor.unmask(call.rawArguments, jsonEscape) } : {})
    }));
    return restored;
  }

  invokeAsync(request: ChatRequest, tools?: ToolDefinition[], signal?: AbortSignal): Promise<ChatCompletionResponse> {
    return this.inner.invokeAsync(this.maskRequest(request), tools, signal).then((response) => this.restore(response));
  }

  private stream(request: ChatRequest, tools: ToolDefinition[], onContent: (content: string, metrics?: GenerationMetrics, reasoning?: string, toolProgress?: ToolCallProgress) => void, signal?: AbortSignal): Promise<ChatCompletionResponse> {
    return this.inner.invokeStreamAsync!(this.maskRequest(request), tools, (content, metrics, reasoning, toolProgress) => {
      onContent(this.redactor.unmask(content), metrics, reasoning ? this.redactor.unmask(reasoning) : reasoning, toolProgress);
    }, signal).then((response) => this.restore(response));
  }

  testConnectionAsync(): Promise<boolean> { return this.inner.testConnectionAsync(); }
  listModelsAsync(): Promise<ProviderModel[]> { return this.inner.listModelsAsync(); }
  embedAsync?: (input: string | string[], model?: string) => Promise<number[][]>;
  parallelSlots?: () => Promise<number | undefined>;
  invokeStreamAsync?: IModelProvider['invokeStreamAsync'];
}

/** The provider to use: wrapped when masking is on and the endpoint is not local (or externalOnly is off). */
export function withRedaction(provider: IModelProvider, config: RedactionConfig | undefined, baseUrl: string, projectRoot: string, onNotice: (message: string) => void): IModelProvider {
  const merged: RedactionConfig = { ...DEFAULT_REDACTION, ...config, categories: { ...DEFAULT_REDACTION.categories, ...(config?.categories || {}) } };
  if (!merged.enabled || provider instanceof RedactingProvider) return provider;
  if (merged.externalOnly && isLocalEndpoint(baseUrl)) return provider;
  return new RedactingProvider(provider, new Redactor(merged, projectRoot), onNotice);
}
