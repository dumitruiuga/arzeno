import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'http';
import { AddressInfo } from 'net';
import { OpenAICompatibleProvider } from '../src/providers/OpenAICompatibleProvider';

type Handler = (method: string, url: string, body: string) => { status?: number; json?: unknown } | undefined;

let server: http.Server | undefined;

async function startServer(handler: Handler): Promise<string> {
  server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const result = handler(request.method || 'GET', request.url || '/', body);
      response.writeHead(result?.status ?? (result ? 200 : 404), { 'content-type': 'application/json' });
      response.end(JSON.stringify(result?.json ?? { error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe('model context detection', () => {
  it('reads the context window from Ollama when /v1/models has none (num_ctx wins over the trained maximum)', async () => {
    const root = await startServer((method, url, body) => {
      if (url === '/v1/models') return { json: { data: [{ id: 'qwen2.5-coder:7b' }, { id: 'llama3.1:8b' }] } };
      if (url === '/api/version') return { json: { version: '0.5.1' } };
      if (method === 'POST' && url === '/api/show') {
        const model = JSON.parse(body).model;
        return model === 'qwen2.5-coder:7b'
          ? { json: { parameters: 'num_ctx                        16384\nstop "<|im_end|>"', model_info: { 'qwen2.context_length': 32768 } } }
          : { json: { model_info: { 'llama.context_length': 131072 } } };
      }
      return undefined;
    });
    const models = await new OpenAICompatibleProvider(`${root}/v1`, '', '').listModelsAsync();
    expect(models).toEqual([{ id: 'llama3.1:8b', contextLength: 131072 }, { id: 'qwen2.5-coder:7b', contextLength: 16384 }]);
  });

  it('uses vLLM max_model_len and LM Studio loaded context', async () => {
    const root = await startServer((_method, url) => {
      if (url === '/v1/models') return { json: { data: [{ id: 'served', max_model_len: 32768 }, { id: 'lmstudio-model' }] } };
      if (url === '/api/v0/models') return { json: { data: [{ id: 'lmstudio-model', max_context_length: 131072, loaded_context_length: 8192 }] } };
      return undefined;
    });
    const models = await new OpenAICompatibleProvider(`${root}/v1`, '', '').listModelsAsync();
    expect(models).toEqual([{ id: 'lmstudio-model', contextLength: 8192 }, { id: 'served', contextLength: 32768 }]);
  });

  it('explains why a connection test failed', async () => {
    const root = await startServer((_method, url) => (url === '/v1/models' ? { status: 401, json: { error: { message: 'bad key' } } } : undefined));
    const unauthorized = await new OpenAICompatibleProvider(`${root}/v1`, '', 'wrong').checkConnectionAsync();
    expect(unauthorized.ok).toBe(false);
    expect(unauthorized.message).toContain('authentication failed');
    const missing = await new OpenAICompatibleProvider(root, '', '').checkConnectionAsync();
    expect(missing.message).toContain('HTTP 404');
  });

  it('detects whether a model accepts images (llama.cpp listing, Ollama capabilities)', async () => {
    const llama = await startServer((_method, url) => url === '/v1/models'
      ? { json: { models: [{ name: 'model-turbo', capabilities: ['completion'] }], data: [{ id: 'model-turbo', architecture: { input_modalities: ['text'] } }] } }
      : undefined);
    expect((await new OpenAICompatibleProvider(`${llama}/v1`, '', '').listModelsAsync())[0]).toMatchObject({ id: 'model-turbo', vision: false });
    await new Promise<void>((resolve) => server!.close(() => resolve()));

    const ollama = await startServer((method, url, body) => {
      if (url === '/v1/models') return { json: { data: [{ id: 'gemma3:12b' }, { id: 'llama3.1:8b' }] } };
      if (url === '/api/version') return { json: { version: '0.12.0' } };
      if (method === 'POST' && url === '/api/show') {
        return { json: JSON.parse(body).model === 'gemma3:12b' ? { capabilities: ['completion', 'vision'], parameters: 'num_ctx 8192' } : { capabilities: ['completion', 'tools'], parameters: 'num_ctx 4096' } };
      }
      return undefined;
    });
    const models = await new OpenAICompatibleProvider(`${ollama}/v1`, '', '').listModelsAsync();
    expect(models.find((model) => model.id === 'gemma3:12b')).toMatchObject({ vision: true, contextLength: 8192 });
    expect(models.find((model) => model.id === 'llama3.1:8b')).toMatchObject({ vision: false, contextLength: 4096 });
  });

  it('reads the error body of a failed streaming request (needed to detect a context overflow)', async () => {
    const message = 'request (152052 tokens) exceeds the available context size (131072 tokens), try increasing it';
    const root = await startServer((method, url) => (method === 'POST' && url === '/v1/chat/completions' ? { status: 400, json: { error: { code: 400, message, type: 'exceed_context_size_error' } } } : undefined));
    const provider = new OpenAICompatibleProvider(`${root}/v1`, 'm', '');
    const request = { messages: [{ role: 'user' as const, content: 'hi' }] };
    await expect(provider.invokeStreamAsync(request, [], () => undefined)).rejects.toThrow(message);
    await expect(provider.invokeAsync(request, [])).rejects.toThrow(message);
  });

  it('reports the model count on success', async () => {
    const root = await startServer((_method, url) => (url === '/v1/models' ? { json: { data: [{ id: 'a' }, { id: 'b' }] } } : undefined));
    const result = await new OpenAICompatibleProvider(`${root}/v1`, '', '').checkConnectionAsync();
    expect(result.ok).toBe(true);
    expect(result.modelCount).toBe(2);
    expect(result.message).toMatch(/Connected in \d+ ms · 2 model\(s\) available\./);
  });
});
