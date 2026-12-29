import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { McpBridge } from '../src/mcp/McpBridge';

/** A Streamable HTTP server that wants a key, answering with plain JSON. */
let server: http.Server;
let url = '';
beforeAll(async () => {
  server = http.createServer((request, response) => {
    if (request.headers.authorization !== 'Bearer k') return void response.writeHead(401).end('Missing key');
    if (request.method !== 'POST') return void response.writeHead(405).end();
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const message = JSON.parse(body);
      if (message.id === undefined) return void response.writeHead(202).end();
      const results: Record<string, unknown> = {
        initialize: { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } },
        'tools/list': { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] },
        'tools/call': { content: [{ type: 'text', text: 'over http' }] }
      };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: results[message.method] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterAll(() => { server.close(); });

describe('MCP server given as an address', () => {
  it('is reached over HTTP with its headers', async () => {
    const bridge = new McpBridge([{ id: 'r', name: 'Remote', command: '', url, headers: { Authorization: 'Bearer k' }, enabled: true }]);
    await bridge.start();
    expect(bridge.getTools().map((tool) => tool.name)).toEqual(['echo']);
    await expect(bridge.executeTool({ name: 'echo', parameters: {} } as any)).resolves.toMatchObject({ success: true, output: 'over http' });
    await bridge.dispose();
  });

  it('offers nothing when the key is missing', async () => {
    const bridge = new McpBridge([{ id: 'n', name: 'NoKey', command: '', url, enabled: true }]);
    await bridge.start();
    expect(bridge.getTools()).toEqual([]);
  });
});
