import { describe, expect, it } from 'vitest';
import { compressHistory } from '../src/utils/TokenCounter';

describe('compressHistory', () => {
  it('keeps all user messages intact while compressing older assistant and tool output', () => {
    const firstRequest = { role: 'user' as const, content: 'Create the demo data.' };
    const secondRequest = { role: 'user' as const, content: 'Also update the frontend.' };
    const thirdRequest = { role: 'user' as const, content: 'Run the focused verification.' };
    const history = [
      { role: 'system' as const, content: 'System instructions' },
      firstRequest,
      { role: 'assistant' as const, content: 'A'.repeat(5000) },
      { role: 'tool' as const, content: 'B'.repeat(5000), tool_call_id: 'tool-1', name: 'read_file' },
      secondRequest,
      { role: 'assistant' as const, content: 'C'.repeat(5000) },
      thirdRequest,
      { role: 'assistant' as const, content: 'D'.repeat(5000) }
    ];

    const compressed = compressHistory(history, 32768);

    expect(compressed).toContainEqual(firstRequest);
    expect(compressed).toContainEqual(secondRequest);
    expect(compressed).toContainEqual(thirdRequest);
  });
});