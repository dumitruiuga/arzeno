import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider } from '../src/providers/OpenAICompatibleProvider';

describe('OpenAICompatibleProvider text tool calls', () => {
  it('parses DSML function_call wrappers emitted by compatible models', () => {
    const provider = new OpenAICompatibleProvider('http://localhost:1234', 'test-model');
    const result = (provider as any).extractTextToolCalls(
      'I will inspect the project.\n<｜DSML｜tool_call>\n<function_call>\n{"name":"get_project_structure","arguments":{}}\n</function_call>\n</｜DSML｜tool_call>'
    );

    expect(result.content).toBe('I will inspect the project.');
    expect(result.tool_calls).toHaveLength(1);
    expect(result.tool_calls[0].name).toBe('get_project_structure');
    expect(result.tool_calls[0].parameters).toEqual({});
  });
});
