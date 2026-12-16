/**
 * Cost metering: what a generation costs, priced from a small table of per-million-token rates plus whatever the
 * user saved per model (ProviderConfig.modelPricing). A model without a price is counted but not priced - no cost
 * field is set, never a wrong one. Rates are USD per 1M tokens; local servers (Ollama, llama.cpp) are free.
 */

export interface ModelPrice {
  /** USD per 1M prompt tokens. */
  input: number;
  /** USD per 1M generated tokens. */
  output: number;
}

/** Well-known hosted models with public rates (USD per 1M tokens). Kept small on purpose; extend as needed. */
const PRICE_TABLE: Record<string, ModelPrice> = {
  // OpenAI
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4.1': { input: 2, output: 8 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4 },
  'o3': { input: 1.5, output: 6 },
  'o3-mini': { input: 1.1, output: 4.4 },
  'o4-mini': { input: 1.1, output: 4.4 },
  // Anthropic
  'claude-sonnet-4.5': { input: 3, output: 15 },
  'claude-opus-4.1': { input: 15, output: 75 },
  'claude-3.7-sonnet': { input: 3, output: 15 },
  'claude-3.5-sonnet': { input: 3, output: 15 },
  'claude-3.5-haiku': { input: 0.8, output: 4 },
  // Google
  'gemini-2.5-pro': { input: 1.25, output: 10 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  // OpenRouter-hosted open models (approximate list prices)
  'deepseek-r1': { input: 0.55, output: 2.2 },
  'deepseek-v3': { input: 0.27, output: 1.1 },
  'qwen3-235b': { input: 0.35, output: 1.38 },
  'llama-4-maverick': { input: 0.4, output: 1.15 }
};

/** Lowercases and strips vendor prefixes ("openai/gpt-4o", "anthropic.claude-...") so table keys match. */
export function normalizeModelName(model: string): string {
  return model
    .toLowerCase()
    .replace(/^(openai|anthropic|google|gemini|meta|x-ai|mistral(-ai)?|deepseek|qwen)[-_.]/, '')
    .replace(/^models[-_]/, '')
    .replace(/^\w+\//, '') // strip vendor/model-id format like "openai/gpt-4o"
    .trim();
}

/** The table price of a model when one matches exactly or by prefix; undefined for unknown models. */
export function lookupTablePrice(model: string): ModelPrice | undefined {
  const normalized = normalizeModelName(model);
  const exact = PRICE_TABLE[normalized];
  if (exact) return exact;
  // Longest key first so "gpt-4o-mini" wins over "gpt-4o" when the model is a variant of both.
  const keys = Object.keys(PRICE_TABLE).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (normalized.startsWith(key)) return PRICE_TABLE[key];
  }
  return undefined;
}

/**
 * The price used for a model: what the user saved per model first, then the table. undefined means "no price known",
 * which is why callers must leave cost fields unset instead of guessing zero.
 */
export function resolveModelPrice(model: string | undefined, saved?: Record<string, ModelPrice>): ModelPrice | undefined {
  if (!model) return undefined;
  const savedPrice = saved?.[model];
  if (savedPrice && savedPrice.input >= 0 && savedPrice.output >= 0) return savedPrice;
  return lookupTablePrice(model);
}

/** Cost of one generation in USD, or undefined when the model has no known price. */
export function estimateCostUsd(model: string | undefined, promptTokens: number, completionTokens: number, saved?: Record<string, ModelPrice>): number | undefined {
  const price = resolveModelPrice(model, saved);
  if (!price) return undefined;
  return (promptTokens / 1_000_000) * price.input + (completionTokens / 1_000_000) * price.output;
}
