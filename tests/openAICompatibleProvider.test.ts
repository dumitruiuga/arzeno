import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider, toolCallProgress } from '../src/providers/OpenAICompatibleProvider';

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

describe('OpenAICompatibleProvider reasoning level', () => {
  const payloadFor = (provider: OpenAICompatibleProvider, reasoning?: 'auto' | 'off' | 'low' | 'medium' | 'high') => {
    const payload: Record<string, any> = {};
    provider.applyReasoning(payload, reasoning);
    return payload;
  };

  it('sends chat_template_kwargs to local servers', () => {
    const provider = new OpenAICompatibleProvider('http://localhost:8080/v1', 'qwen3');
    expect(payloadFor(provider, 'auto')).toEqual({});
    expect(payloadFor(provider)).toEqual({});
    expect(payloadFor(provider, 'off')).toEqual({ chat_template_kwargs: { enable_thinking: false, reasoning_effort: 'none' } });
    expect(payloadFor(provider, 'medium')).toEqual({ chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'medium' } });
  });

  it('uses the reasoning parameter on OpenRouter and sends nothing to hosted APIs', () => {
    const openRouter = new OpenAICompatibleProvider('https://openrouter.ai/api/v1', 'm', 'k', 60, 'openrouter');
    expect(payloadFor(openRouter, 'off')).toEqual({ reasoning: { enabled: false } });
    expect(payloadFor(openRouter, 'high')).toEqual({ reasoning: { effort: 'high' } });
    const openAI = new OpenAICompatibleProvider('https://api.openai.com/v1', 'gpt-4o', 'k', 60, 'none');
    expect(payloadFor(openAI, 'off')).toEqual({});
  });

  it('flags tool calls whose arguments are not valid JSON', () => {
    const provider = new OpenAICompatibleProvider('http://localhost:8080/v1', 'm');
    const calls = (provider as any).extractToolCalls([
      { id: 'a', function: { name: 'write_file', arguments: '{"file_path":"index.html","content":"<html>' } },
      { id: 'b', function: { name: 'read_file', arguments: '{"file_path":"a.ts"}' } }
    ]);
    expect(calls[0].invalidArguments).toBe(true);
    expect(calls[0].parameters).toEqual({});
    expect(calls[1].invalidArguments).toBeUndefined();
    expect(calls[1].parameters).toEqual({ file_path: 'a.ts' });
  });
});

describe('tool call progress while streaming', () => {
  it('names the tool and the file once its path is written', () => {
    expect(toolCallProgress([])).toBeUndefined();
    expect(toolCallProgress([{ name: 'write_file', arguments: '{"file_pa' }])).toEqual({ name: 'write_file', tokens: 3, arguments: '{"file_pa' });
    const args = '{"file_path":"src\\\\game\\\\index.html","content":"<!DOCTYPE html>' + 'x'.repeat(400);
    expect(toolCallProgress([{ name: 'read_file', arguments: '{}' }, { id: 'call_1', name: 'write_file', arguments: args }])).toEqual({
      name: 'write_file',
      target: 'src\\game\\index.html',
      tokens: Math.ceil(args.length / 4),
      id: 'call_1',
      arguments: args
    });
  });
});
