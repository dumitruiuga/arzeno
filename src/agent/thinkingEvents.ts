import { ConversationEvent } from '../types';

/** The most reasoning kept per thinking entry in a saved conversation: a runaway model can think for hundreds of KB. */
export const MAX_SAVED_THINKING_CHARS = 40000;

const keep = (content: string): string => content.length > MAX_SAVED_THINKING_CHARS
  ? `…${content.slice(-MAX_SAVED_THINKING_CHARS)}`
  : content;

/**
 * Applies one thinking update to a conversation's events, the way the webview applies it to its timeline:
 * a streamed update replaces the entry still streaming (or starts one); a final update with the same text
 * closes that entry in place, and any other final update closes it and is added after it. Closing an entry
 * matters: an open one would be overwritten by the next request's reasoning.
 */
export function applyThinkingEvent(events: ConversationEvent[], content: string, streaming: boolean): ConversationEvent[] {
  const text = keep(content);
  let open = -1;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type === 'message' && event.role === 'thinking' && event.streaming) { open = index; break; }
  }
  const replaceAt = (index: number, event: ConversationEvent) => [...events.slice(0, index), event, ...events.slice(index + 1)];
  if (streaming) {
    return open >= 0
      ? replaceAt(open, { type: 'message', role: 'thinking', content: text, streaming: true })
      : [...events, { type: 'message', role: 'thinking', content: text, streaming: true }];
  }
  if (open >= 0 && (events[open] as { content: string }).content === text) {
    return replaceAt(open, { type: 'message', role: 'thinking', content: text });
  }
  const closed = events.map((event) => event.type === 'message' && event.role === 'thinking' && event.streaming
    ? { type: 'message' as const, role: 'thinking' as const, content: event.content }
    : event);
  return [...closed, { type: 'message', role: 'thinking', content: text }];
}
