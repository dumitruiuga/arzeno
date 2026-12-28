import { searchConversations } from '../ConversationSearch';
import { Conversation } from '../../types';

const PER_MESSAGE = 1500;
const PER_CALL = 12000;

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)} …[${text.length - limit} more characters]` : text);
const day = (time: number) => (time ? new Date(time).toISOString().slice(0, 10) : 'unknown date');

/**
 * The session_search tool: finds earlier conversations of this project and reads them. It returns the stored
 * messages themselves, so it costs no model call and cannot invent what was said.
 */
export function searchSessions(conversations: Conversation[], query: string, conversationId: string, from: number): string {
  if (conversationId) {
    const conversation = conversations.find((item) => item.id === conversationId);
    if (!conversation) throw new Error(`No earlier conversation has the id "${conversationId}". Search first.`);
    const messages = (conversation.messages || []).filter((message) => message.role !== 'thinking' && message.content);
    const lines: string[] = [];
    let used = 0;
    let index = Math.max(0, from - 1);
    for (; index < messages.length && used < PER_CALL; index++) {
      const line = `[${index + 1}. ${messages[index].role === 'user' ? 'user' : 'agent'}]\n${clip(messages[index].content, PER_MESSAGE)}`;
      used += line.length;
      lines.push(line);
    }
    const more = index < messages.length ? `\n\n${messages.length - index} more messages: call again with from: ${index + 1}.` : '';
    return `${conversation.title || 'Conversation'} (${day(conversation.updatedAt || 0)}, ${messages.length} messages)\n\n${lines.join('\n\n') || 'No messages there.'}${more}`;
  }
  const hits = searchConversations([{ workspaceId: 'current', conversations }], query, 8);
  if (!hits.length) return query ? `No earlier conversation of this project mentions all of: ${query}. Try fewer or different words.` : 'This project has no earlier conversations.';
  const rows = hits.map((hit) => `- ${hit.conversationId} | ${day(hit.updatedAt)} | ${hit.title} (${hit.messageCount} messages)${hit.snippet ? `\n  ${hit.snippetRole === 'user' ? 'user' : 'agent'}: ${hit.snippet}` : ''}`);
  return `${query ? 'Matching' : 'Most recent'} conversations of this project. Read one with conversation_id.\n${rows.join('\n')}`;
}
