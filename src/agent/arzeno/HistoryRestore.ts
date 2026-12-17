import { ChatMessage, ConversationEvent, ConversationMessage } from '../../types';
import { REMINDER_SUFFIX } from './AgentConstants';

/** Rebuilds a valid alternating transcript from persisted UI events; tool activity is attached to the preceding user turn as context. */
export function restoreHistory(conversation: ConversationMessage[], events: ConversationEvent[]): ChatMessage[] {
  const source: ConversationEvent[] = events.length > 0
    ? events
    : conversation.map((message) => ({ type: 'message' as const, role: message.role, content: message.content }));
  const restored: ChatMessage[] = [];
  let pendingActivity: string[] = [];
  const flushActivity = () => {
    if (pendingActivity.length === 0) return;
    const note = `<system-reminder>Tool activity from this earlier turn (summarized; results may be stale):\n${pendingActivity.join('\n')}</system-reminder>`;
    const lastUser = [...restored].reverse().find((message) => message.role === 'user');
    if (lastUser) lastUser.content = `${String(lastUser.content)}\n\n${note}`;
    pendingActivity = [];
  };
  for (const event of source) {
    if (event.type === 'tool') {
      if (event.content === 'Executing...' || event.tool.startsWith('dvcr_')) continue;
      pendingActivity.push(`- ${event.tool}: ${event.content.replace(/^FILE_PATH: [^\n]*\n/, '').replace(/\s+/g, ' ').slice(0, 300)}`);
      continue;
    }
    if (event.type === 'file-change') {
      pendingActivity.push(`- changed file ${event.change.filePath}${event.change.created ? ' (created)' : ''}`);
      continue;
    }
    if (event.role === 'thinking' || !event.content?.trim()) continue;
    const role: ChatMessage['role'] = event.role === 'user' ? 'user' : 'assistant';
    if (role === 'assistant') flushActivity();
    const last = restored[restored.length - 1];
    if (last && last.role === role) {
      // The same prompt sent again after an attempt that got no answer is a retry, not a second request.
      if (role === 'user' && String(last.content).replace(REMINDER_SUFFIX, '').endsWith(String(event.content).trim())) continue;
      last.content = role === 'assistant' ? String(event.content) : `${String(last.content)}\n\n${event.content}`;
    } else {
      restored.push({ role, content: event.content });
    }
  }
  flushActivity();
  return restored;
}