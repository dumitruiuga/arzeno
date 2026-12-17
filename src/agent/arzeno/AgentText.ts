import { ChatMessage } from '../../types';
import { TodoItem } from './ArzenoToolExecutor';

/**
 * True when a short reply ends by announcing an action ("Let me check...", "I'll run...", "Voi explora...",
 * "O să verific...") rather than answering. Questions and long or structured answers are never matched.
 */
export function isAnnouncementOnly(content: string): boolean {
  const text = content.trim();
  if (!text || text.length > 600 || /\?\s*$/.test(text)) return false;
  if (text.split(/\r?\n/).filter((line) => line.trim()).length > 6) return false;
  const sentences = text.split(/(?<=[.!:])\s+/).filter((sentence) => sentence.trim());
  const last = (sentences[sentences.length - 1] || text).trim();
  const english = /\b(?:I(?:'ll| will| am going to|'m going to| need to (?:check|look|read|explore|search|find|run|inspect|open))|let me|let's|next,? I|now I|first,? I)\b/i;
  const romanian = /(?:^|[\s,])(?:voi|o să|am să|urmează să|hai să|să (?:verific|caut|citesc|explorez|analizez|rulez|văd|deschid)|acum (?:voi|o să|verific|caut|citesc|explorez|analizez|rulez)|mai întâi|încep (?:cu|prin))\s/iu;
  return english.test(last) || romanian.test(` ${last} `);
}

export function messageText(message: ChatMessage): string {
  return Array.isArray(message.content) ? message.content.map((part) => part.text || '').join('\n') : String(message.content || '');
}

export function formatTodos(todos: TodoItem[]): string {
  if (todos.length === 0) return '(todo list is empty)';
  return todos.map((todo) => `${todo.status === 'completed' ? '[x]' : todo.status === 'in_progress' ? '[~]' : '[ ]'} ${todo.status === 'in_progress' && todo.activeForm ? todo.activeForm : todo.content}`).join('\n');
}
