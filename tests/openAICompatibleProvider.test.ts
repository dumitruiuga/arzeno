import * as http from 'http';
import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider, effortsFromProps, parseSupportedEfforts, pickEffort, toolCallProgress } from '../src/providers/OpenAICompatibleProvider';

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

  it('keeps file text as text, with its indentation', () => {
    const provider = new OpenAICompatibleProvider('http://localhost:1234', 'test-model');
    const result = (provider as any).extractTextToolCalls(
      '<function=write_file>\n<parameter=file_path>\na.json\n</parameter>\n<parameter=content>\n  {"a": 1}\n</parameter>\n</function>\n<function=read_file><parameter=limit>20</parameter></function>'
    );

    expect(result.tool_calls[0].parameters).toEqual({ file_path: 'a.json', content: '  {"a": 1}' });
    expect(result.tool_calls[1].parameters).toEqual({ limit: 20 });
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

describe('reasoning levels a chat template accepts', () => {
  const qwen4Template = "{%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}\n{{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort ~ '. Supported efforts are xhigh, high, low and off.') -}}";
  const qwen4Error = 'Jinja Exception: Unexpected reasoning effort medium. Supported efforts are xhigh, high, low and off.';

  it('reads them from the template, the server caps or the error', () => {
    expect(effortsFromProps({ chat_template: qwen4Template })).toEqual(['xhigh', 'high', 'low', 'off']);
    expect(effortsFromProps({ chat_template: "x == 'off'", chat_template_caps: { reasoning_effort_levels: ['low', 'high', 'xhigh'] } })).toEqual(['low', 'high', 'xhigh', 'off']);
    expect(effortsFromProps({ chat_template: '{{ messages }}' })).toBeUndefined();
    expect(parseSupportedEfforts(qwen4Error)).toEqual(['xhigh', 'high', 'low', 'off']);
    expect(parseSupportedEfforts('Unknown reasoning_effort: none')).toBeUndefined();
  });

  it('picks the closest accepted level', () => {
    const qwen4 = ['xhigh', 'high', 'low', 'off'];
    expect(pickEffort('medium', qwen4)).toBe('high');
    expect(pickEffort('low', qwen4)).toBe('low');
    expect(pickEffort('off', qwen4)).toBe('off');
    expect(pickEffort('off', ['none', 'low', 'medium', 'high'])).toBe('none');
    expect(pickEffort('high', ['low', 'medium'])).toBe('medium');
  });

  const serve = (handler: (url: string, body: any) => { status: number; json: any }) => new Promise<{ url: string; bodies: any[]; close: () => void }>((resolve) => {
    const bodies: any[] = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : undefined;
        if (body) bodies.push(body);
        const { status, json } = handler(req.url || '', body);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(server.address() as any).port}`, bodies, close: () => server.close() }));
  });
  const reply = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } };

  it('asks a llama.cpp server once which levels it takes, and sends the closest from the first request', async () => {
    let propsCalls = 0;
    const server = await serve((url) => {
      if (url === '/props') { propsCalls++; return { status: 200, json: { chat_template: qwen4Template } }; }
      return { status: 200, json: reply };
    });
    try {
      const provider = new OpenAICompatibleProvider(`${server.url}/v1`, 'qwen4-props');
      await provider.invokeAsync({ messages: [{ role: 'user', content: 'hi' }], reasoning: 'medium' });
      await provider.invokeAsync({ messages: [{ role: 'user', content: 'hi' }], reasoning: 'off' });
      expect(server.bodies.map((body) => body.chat_template_kwargs)).toEqual([
        { enable_thinking: true, reasoning_effort: 'high' },
        { enable_thinking: false, reasoning_effort: 'off' }
      ]);
      expect(propsCalls).toBe(1);
    } finally {
      server.close();
    }
  });

  it('detects the levels before any request, for the picker', async () => {
    const server = await serve((url) => (url === '/props' ? { status: 200, json: { chat_template: qwen4Template } } : { status: 200, json: reply }));
    try {
      const provider = new OpenAICompatibleProvider(`${server.url}/v1`, 'qwen4-detect');
      expect(provider.knownEfforts()).toBeUndefined();
      expect(await provider.detectEfforts()).toEqual(['xhigh', 'high', 'low', 'off']);
      expect(new OpenAICompatibleProvider(`${server.url}/v1`, 'qwen4-detect').knownEfforts()).toEqual(['xhigh', 'high', 'low', 'off']);
      expect(server.bodies).toEqual([]);
    } finally {
      server.close();
    }
  });

  it('learns the levels from the template error and sends the request again at once', async () => {
    const server = await serve((url, body) => {
      if (url === '/props') return { status: 404, json: {} };
      const effort = body?.chat_template_kwargs?.reasoning_effort;
      return ['xhigh', 'high', 'low', 'off'].includes(effort) ? { status: 200, json: reply } : { status: 500, json: { error: { code: 500, message: qwen4Error } } };
    });
    try {
      const provider = new OpenAICompatibleProvider(`${server.url}/v1`, 'qwen4-error');
      const result = await provider.invokeAsync({ messages: [{ role: 'user', content: 'hi' }], reasoning: 'medium' });
      expect(result.content).toBe('ok');
      expect(server.bodies.map((body) => body.chat_template_kwargs.reasoning_effort)).toEqual(['medium', 'high']);
    } finally {
      server.close();
    }
  });
});

describe('reasoning levels with no thinking switch', () => {
  it('sends the lowest level for off where thinking cannot be turned off, and high for xhigh on OpenRouter', () => {
    expect(pickEffort('off', ['low', 'medium', 'high'])).toBe('low');
    const openRouter = new OpenAICompatibleProvider('https://openrouter.ai/api/v1', 'm', 'k', 60, 'openrouter');
    const payload: Record<string, any> = {};
    openRouter.applyReasoning(payload, 'xhigh');
    expect(payload).toEqual({ reasoning: { effort: 'high' } });
    expect(openRouter.knownEfforts()).toBeUndefined();
  });
});

describe('cancelling a request', () => {
  const closedWhen = async (stream: boolean, answerHeadersFirst: boolean) => {
    const http = await import('http');
    let closed = 0;
    const server = http.createServer((req, res) => {
      req.on('data', () => undefined);
      res.on('close', () => { if (!res.writableFinished) closed++; });
      // A server still reading a long context: it sends nothing (or only the headers) until it is done.
      if (answerHeadersFirst) res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (answerHeadersFirst) res.flushHeaders();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    const provider = new OpenAICompatibleProvider(`http://127.0.0.1:${port}/v1`, 'm');
    const controller = new AbortController();
    const request = { messages: [{ role: 'user' as const, content: 'hi' }] };
    const call = stream
      ? provider.invokeStreamAsync(request, [], () => undefined, controller.signal)
      : provider.invokeAsync(request, [], controller.signal);
    const outcome = call.then(() => 'answered', () => 'rejected');
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    const result = await Promise.race([outcome, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 1500))]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    return { result, closed };
  };

  it('closes the connection while the server has sent nothing yet (streaming)', async () => {
    expect(await closedWhen(true, false)).toEqual({ result: 'rejected', closed: 1 });
  });
  it('closes the connection after the headers, before the first token (streaming)', async () => {
    expect(await closedWhen(true, true)).toEqual({ result: 'rejected', closed: 1 });
  });
  it('closes the connection of a non-streaming request', async () => {
    expect(await closedWhen(false, false)).toEqual({ result: 'rejected', closed: 1 });
  });
});

describe('a base URL saved without /v1', () => {
  const serve = async (paths: string[]) => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      req.on('data', () => undefined);
      req.on('end', () => {
        if (req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
        } else {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, seen, port: (server.address() as any).port as number };
  };

  it('retries the chat request under /v1 on a 404 and keeps /v1 afterwards', async () => {
    const { server, seen, port } = await serve([]);
    try {
      const provider = new OpenAICompatibleProvider(`http://127.0.0.1:${port}/`, 'm');
      const request = { messages: [{ role: 'user' as const, content: 'hi' }] };
      expect((await provider.invokeAsync(request)).content).toBe('ok');
      expect(seen).toEqual(['POST /chat/completions', 'POST /v1/chat/completions']);
      seen.length = 0;
      await provider.invokeAsync(request);
      expect(seen).toEqual(['POST /v1/chat/completions']);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('names the address in the error when /v1 is already there and the server still answers 404', async () => {
    const { server, port } = await serve([]);
    try {
      const provider = new OpenAICompatibleProvider(`http://127.0.0.1:${port}/api/v1`, 'm');
      await expect(provider.invokeAsync({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/\/api\/v1\/chat\/completions/);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('the context window of a listed model', () => {
  const listed = async (props?: object) => {
    const server = http.createServer((req, res) => {
      const body = req.url === '/v1/models' ? { data: [{ id: 'qwen', meta: { n_ctx_train: 262144 } }] } : req.url === '/props' ? props : undefined;
      res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body ?? {}));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const models = await new OpenAICompatibleProvider(`http://127.0.0.1:${port}/v1`, 'qwen').listModelsAsync();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    return models[0].contextLength;
  };

  it('is the one the server runs it with, not the maximum it was trained with', async () => {
    expect(await listed({ default_generation_settings: { n_ctx: 32768 } })).toBe(32768);
  });
  it('falls back to the trained maximum when the server says nothing else', async () => {
    expect(await listed()).toBe(262144);
  });
});
