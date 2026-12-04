import { describe, expect, it } from 'vitest';
import { applyThinkingEvent, MAX_SAVED_THINKING_CHARS } from '../src/agent/thinkingEvents';
import { ConversationEvent } from '../src/types';

const user: ConversationEvent = { type: 'message', role: 'user', content: 'fă jocul' };

describe('saving thinking in the conversation events', () => {
  it('replaces the streaming entry, then closes it in place when the request ends', () => {
    let events = applyThinkingEvent([user], 'Plan', true);
    events = applyThinkingEvent(events, 'Plan the towers', true);
    expect(events).toEqual([user, { type: 'message', role: 'thinking', content: 'Plan the towers', streaming: true }]);
    events = applyThinkingEvent(events, 'Plan the towers', false);
    expect(events).toEqual([user, { type: 'message', role: 'thinking', content: 'Plan the towers' }]);
    // The next request's reasoning starts a new entry: the first one is not overwritten.
    events = applyThinkingEvent(events, 'Next step', true);
    expect(events.map((event) => event.type === 'message' && event.content)).toEqual(['fă jocul', 'Plan the towers', 'Next step']);
  });

  it('closes an entry still open when a note arrives, and adds the note after it', () => {
    let events = applyThinkingEvent([user], 'class Tower {', true);
    events = applyThinkingEvent(events, 'Stopped the model\'s reasoning', false);
    expect(events).toEqual([
      user,
      { type: 'message', role: 'thinking', content: 'class Tower {' },
      { type: 'message', role: 'thinking', content: 'Stopped the model\'s reasoning' }
    ]);
  });

  it('keeps only the end of a very long reasoning', () => {
    const events = applyThinkingEvent([], 'a'.repeat(MAX_SAVED_THINKING_CHARS) + 'tail', false);
    const content = (events[0] as { content: string }).content;
    expect(content.length).toBe(MAX_SAVED_THINKING_CHARS + 1);
    expect(content.startsWith('…')).toBe(true);
    expect(content.endsWith('tail')).toBe(true);
  });
});
