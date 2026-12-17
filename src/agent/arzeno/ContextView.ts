import { ChatMessage, GenerationMetrics } from '../../types';
import { estimateTokens } from '../../utils/TokenCounter';

/** System prompt and tool definitions sent with every request (fixed context cost). */
export interface FixedContext { systemPrompt: string; toolNames: string[]; systemTokens: number; toolTokens: number }

/** The reply being generated right now. */
export interface LiveRequest { startedAt: number; reply: string; reasoning: string; status: string }

/** Estimated tokens by kind (before scaling to real tokens): messages, tool results, and the fixed system part. */
export function sumContextTokens(history: ChatMessage[], fixed: FixedContext): { messagesTokens: number; toolTokens: number; systemTokens: number } {
  return history.reduce((totals, message) => {
    const tokens = estimateTokens([message]);
    if (message.role === 'tool') totals.toolTokens += tokens;
    else totals.messagesTokens += tokens;
    return totals;
  }, { messagesTokens: 0, toolTokens: 0, systemTokens: fixed.systemTokens + fixed.toolTokens });
}

/** Everything the model receives, in order, plus the reply being generated right now. */
export function formatContextSnapshot(fixed: FixedContext, history: ChatMessage[], liveRequest: LiveRequest | undefined): string {
  const parts = [
    `===== SYSTEM PROMPT (~${fixed.systemTokens} tokens) =====\n${fixed.systemPrompt}`,
    `===== TOOLS (${fixed.toolNames.length} definitions, ~${fixed.toolTokens} tokens) =====\n${fixed.toolNames.join(', ')}`,
    ...history.map((message, index) => {
      const content = Array.isArray(message.content) ? message.content.map((part) => part.text || '[image]').join('\n') : String(message.content || '');
      const calls = message.tool_calls?.length ? `\nTool calls: ${message.tool_calls.map((call) => `${call.function.name} ${call.function.arguments}`).join('\n')}` : '';
      return `===== ${index + 1}. ${message.role.toUpperCase()}${message.name ? ` (${message.name})` : ''} =====\n${content}${calls}`;
    })
  ];
  if (liveRequest) {
    const seconds = Math.round((Date.now() - liveRequest.startedAt) / 1000);
    const label = `ASSISTANT (generating, ${seconds}s${liveRequest.status ? `, ${liveRequest.status}` : ''})`;
    const body = [
      liveRequest.reasoning ? `[reasoning]\n${liveRequest.reasoning}` : '',
      liveRequest.reply || (liveRequest.reasoning ? '' : 'Waiting for the model to start answering...')
    ].filter(Boolean).join('\n\n');
    parts.push(`===== ${label} =====\n${body}`);
  }
  return parts.join('\n\n');
}

/** Metrics for a reply whose server reported none, from the estimated token counts. */
export function estimateMetrics(messages: ChatMessage[], content: string, durationMs: number): GenerationMetrics {
  const promptTokens = estimateTokens(messages);
  const completionTokens = estimateTokens([{ role: 'assistant', content }]);
  return { tokens: completionTokens, durationMs, tokensPerSecond: completionTokens / Math.max(durationMs / 1000, 0.001), promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, promptTokensEstimated: true };
}
