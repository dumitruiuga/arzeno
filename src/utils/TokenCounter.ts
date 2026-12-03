import { ChatMessage } from '../types';

const DEFAULT_WARNING_THRESHOLD = 0.85;
const COMPRESSION_TARGET_RATIO = 0.8;
const RECENT_MESSAGE_LIMIT = 8;

/** What one image costs the model, roughly (OpenAI ~765 for a detailed 1024px image, local vision models 256-1500). */
export const IMAGE_TOKEN_ESTIMATE = 1000;

export function estimateTokens(history: ChatMessage[]): number {
  // Rough estimate: 1 token ~= 4 characters. An image is counted at a fixed cost, not by its base64 length
  // (a screenshot is hundreds of KB of base64 but about a thousand tokens for the model).
  return Math.ceil(
    history.reduce((acc, msg) => {
      if (!Array.isArray(msg.content)) return acc + JSON.stringify(msg).length / 4;
      const images = msg.content.filter((part) => part.type === 'image_url').length;
      const text = JSON.stringify({ ...msg, content: msg.content.filter((part) => part.type !== 'image_url') }).length / 4;
      return acc + text + images * IMAGE_TOKEN_ESTIMATE;
    }, 0)
  );
}

export function isOverBudget(history: ChatMessage[], maxContextTokens = 120000, threshold = DEFAULT_WARNING_THRESHOLD, estimatedTokenCount?: number): boolean {
  return (estimatedTokenCount ?? estimateTokens(history)) > maxContextTokens * threshold;
}

/**
 * Compresses the chat history when it grows too large, keeping the
 * system prompt and recent messages while summarising older tool results.
 */
export function compressHistory(history: ChatMessage[], maxContextTokens = 120000, pinnedUserContentKey = ''): ChatMessage[] {
  if (history.length < 2) {
    return history;
  }

  const system = history[0];
  const userMessages = history.slice(1).filter((message) => message.role === 'user');
  const pinnedUserIndex = pinnedUserContentKey
    ? history.findIndex((message, index) => index > 0 && message.role === 'user' && JSON.stringify(message.content) === pinnedUserContentKey)
    : -1;
  const pinnedUser = pinnedUserIndex >= 0 ? history[pinnedUserIndex] : undefined;
  const targetTokens = Math.max(4000, Math.floor(maxContextTokens * (maxContextTokens <= 32768 ? 0.5 : COMPRESSION_TARGET_RATIO)));
  const recent: ChatMessage[] = [];
  let recentTokens = estimateTokens([system]);
  for (let index = history.length - 1; index >= 1; index--) {
    const candidate = history[index];
    if (candidate.role === 'user') continue;
    const candidateTokens = estimateTokens([candidate]);
    if (recent.length >= RECENT_MESSAGE_LIMIT || recentTokens + candidateTokens > targetTokens) break;
    recent.unshift(candidate);
    recentTokens += candidateTokens;
  }
  const recentStart = history.length - recent.length;
  const middle = history.slice(1, recentStart).filter((message) => message.role !== 'user');
  const summaryCharacterBudget = Math.max(12000, Math.floor((targetTokens - recentTokens) * 4 * 0.65));

  const summary = middle
    .map((m) => {
      const role = m.role === 'tool' ? 'tool' : m.role;
      return `[${role}] ${String(m.content).slice(0, 1000)}`;
    })
    .join('\n')
    .slice(0, summaryCharacterBudget);

  return [
    system,
    ...userMessages,
    ...(pinnedUser && !userMessages.includes(pinnedUser) ? [pinnedUser] : []),
    {
      role: 'user',
      content: `Summarised earlier steps:\n${summary}`
    },
    ...recent
  ];
}

/** Ensures chat templates that only allow a leading system message accept the history. */
export function normalizeSystemMessages(history: ChatMessage[]): ChatMessage[] {
  const systemMessages = history.filter((message) => message.role === 'system');
  const nonSystemMessages = history.filter((message) => message.role !== 'system');
  if (systemMessages.length === 0) return history;
  return [{
    role: 'system',
    content: systemMessages.map((message) => String(message.content || '')).join('\n\n')
  }, ...nonSystemMessages.map(msg => ({
    role: msg.role,
    content: msg.content,
    name: msg.name,
    tool_call_id: msg.tool_call_id,
    tool_calls: msg.tool_calls
  }))];
}
