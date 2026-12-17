import { Conversation, ConversationEvent, ConversationMessage } from '../../types';

export const isExecutingPlaceholder = (content: string): boolean =>
  /^(?:FILE_PATH: [^\n]+\n)?\s*Executing\.\.\.\s*$/.test(content);

/** The events of a saved conversation: its stored events merged with the messages (older saves have only messages). */
export function restoreConversationEvents(conversation: Conversation): ConversationEvent[] {
  const fallbackEvents = [
    ...conversation.messages.map((message): ConversationEvent => ({
      type: 'message',
      role: message.role,
      content: message.content,
      references: message.references,
      metrics: message.metrics
    })),
    ...(conversation.activity || []).map((entry): ConversationEvent => ({
      type: 'tool',
      tool: entry.tool,
      content: entry.content
    }))
  ];
  if (!Array.isArray(conversation.events) || conversation.events.length === 0) return fallbackEvents;

  let messageIndex = 0;
  const restored: ConversationEvent[] = [];
  const toMessageEvent = (message: ConversationMessage): ConversationEvent => ({
    type: 'message',
    role: message.role,
    content: message.content,
    references: message.references,
    metrics: message.metrics
  });
  const matches = (message: ConversationMessage | undefined, event: ConversationEvent): message is ConversationMessage => Boolean(
    message && event.type === 'message' && message.role === event.role && message.content === event.content
  );

  for (const event of conversation.events) {
    if (event.type !== 'message') {
      if (event.type === 'tool' && isExecutingPlaceholder(event.content)) continue;
      restored.push(event);
      continue;
    }
    while (messageIndex < conversation.messages.length && !matches(conversation.messages[messageIndex], event)) {
      restored.push(toMessageEvent(conversation.messages[messageIndex++]));
    }
    const message = conversation.messages[messageIndex];
    if (matches(message, event)) {
      restored.push({ ...event, references: message.references, metrics: message.metrics });
      messageIndex++;
    } else {
      restored.push(event);
    }
  }
  while (messageIndex < conversation.messages.length) restored.push(toMessageEvent(conversation.messages[messageIndex++]));
  return restored;
}

export function retainConversationMessages(messages: ConversationMessage[]): ConversationMessage[] {
  if (messages.length <= 200) return messages;
  const firstUser = messages.find((message) => message.role === 'user');
  return firstUser ? [firstUser, ...messages.slice(-199)] : messages.slice(-200);
}

export function retainConversationEvents(events: ConversationEvent[]): ConversationEvent[] {
  if (events.length <= 300) return events;
  const firstUserIndex = events.findIndex((event) => event.type === 'message' && event.role === 'user');
  if (firstUserIndex < 0) return events.slice(-300);
  const firstUser = events[firstUserIndex];
  return [firstUser, ...events.slice(-299)];
}

/** The agent reply still streaming, when only thinking entries follow it (a tool call ends it, as in the webview), or -1. */
export function openAgentEventIndex(events: ConversationEvent[]): number {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type === 'message' && event.role === 'thinking') continue;
    return event.type === 'message' && event.role === 'agent' && event.streaming ? index : -1;
  }
  return -1;
}

/** Messages and events with one more agent message, merged the way the chat shows them. */
export function withAgentMessage(messages: ConversationMessage[], events: ConversationEvent[], message: ConversationMessage): { messages: ConversationMessage[]; events: ConversationEvent[] } {
  const last = messages[messages.length - 1];
  const nextMessages = message.role === 'agent' && last?.role === 'agent'
    ? [...messages.slice(0, -1), message]
    : retainConversationMessages([...messages, message]);
  const lastEvent = events[events.length - 1];
  const event = { type: 'message' as const, role: message.role, content: message.content, metrics: message.metrics };
  const nextEvents = lastEvent?.type === 'message' && message.role === 'agent' && lastEvent.role === 'agent'
    ? [...events.slice(0, -1), event]
    : retainConversationEvents([...events, event]);
  return { messages: nextMessages, events: nextEvents };
}

/** The visible conversation with one more message (a final agent reply replaces the one streamed before it). */
export function addMessageToConversation(conversation: ConversationMessage[], events: ConversationEvent[], message: ConversationMessage): { messages: ConversationMessage[]; events: ConversationEvent[] } {
  const lastMessage = conversation[conversation.length - 1];
  let messages: ConversationMessage[];
  if (message.role === 'agent' && lastMessage?.role === 'agent') {
    messages = [...conversation.slice(0, -1), message];
  } else {
    messages = retainConversationMessages([...conversation, message]);
  }
  const lastEvent = events[events.length - 1];
  const event = { type: 'message' as const, role: message.role, content: message.content, references: message.references, metrics: message.metrics };
  // The streamed reply this final one replaces may no longer be the last event: thinking entries are saved too.
  const streamed = message.role === 'agent' ? openAgentEventIndex(events) : -1;
  const nextEvents = streamed >= 0
    ? [...events.slice(0, streamed), event, ...events.slice(streamed + 1)]
    : lastEvent?.type === 'message' && message.role === 'agent' && lastEvent.role === 'agent'
      ? [...events.slice(0, -1), event]
      : retainConversationEvents([...events, event]);
  return { messages, events: nextEvents };
}

/** The visible conversation with the streaming agent reply updated (or added). */
export function streamMessageInConversation(conversation: ConversationMessage[], events: ConversationEvent[], message: ConversationMessage): { messages: ConversationMessage[]; events: ConversationEvent[] } {
  let messages: ConversationMessage[];
  const last = conversation[conversation.length - 1];
  if (last?.role === 'agent') {
    messages = [...conversation.slice(0, -1), message];
  } else {
    messages = retainConversationMessages([...conversation, message]);
  }
  const lastEvent = events[events.length - 1];
  const streamed = openAgentEventIndex(events);
  let nextEvents: ConversationEvent[];
  if (streamed >= 0) {
    nextEvents = [...events.slice(0, streamed), { type: 'message' as const, role: message.role, content: message.content, streaming: true, metrics: message.metrics }, ...events.slice(streamed + 1)];
  } else if (lastEvent?.type === 'message' && lastEvent.role === 'agent') {
    nextEvents = [...events.slice(0, -1), { type: 'message' as const, role: message.role, content: message.content, streaming: true, metrics: message.metrics }];
  } else {
    nextEvents = retainConversationEvents([...events, { type: 'message' as const, role: message.role, content: message.content, streaming: true, metrics: message.metrics }]);
  }
  return { messages, events: nextEvents };
}
