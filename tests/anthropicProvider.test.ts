import { describe, expect, it } from 'vitest';
import { AnthropicProvider } from '../src/providers/AnthropicProvider';
import { ChatMessage } from '../src/types';

const countMarks = (value: unknown): number => JSON.stringify(value).split('cache_control').length - 1;

describe('AnthropicProvider prompt caching', () => {
  const build = (messages: ChatMessage[]) => (new AnthropicProvider('https://api.anthropic.com', 'claude-test', 'key') as any).buildRequest({ messages });

  it('marks the system prompt and only the last two messages, however long the conversation is', () => {
    const conversation: ChatMessage[] = [{ role: 'system', content: 'You are Arzeno.' }];
    for (let index = 0; index < 30; index++) conversation.push({ role: index % 2 === 0 ? 'user' : 'assistant', content: `message ${index}` });
    const built = build(conversation);
    // Anthropic rejects a request with more than four cache_control marks.
    expect(countMarks(built)).toBeLessThanOrEqual(4);
    expect(built.system[0].cache_control).toEqual({ type: 'ephemeral' });
    const marked = built.messages.map((message: any) => message.content.some((block: any) => block.cache_control));
    expect(marked.filter(Boolean)).toHaveLength(2);
    expect(marked.slice(-2)).toEqual([true, true]);
  });

  it('still caches a single system prompt and the tool results of the last turn', () => {
    const built = build([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'read it' },
      { role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"file_path":"a"}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'contents' }
    ]);
    expect(built.system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(built.messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 't1', cache_control: { type: 'ephemeral' } });
    // The assistant turn ends in a tool_use block, which cannot carry the mark: system + the tool result.
    expect(countMarks(built)).toBe(2);
  });
});
