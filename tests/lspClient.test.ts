import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ArzenoToolExecutor } from '../src/agent/arzeno/ArzenoToolExecutor';
import { LspClient } from '../src/agent/arzeno/LspClient';
import { AppSettings, DEFAULT_SETTINGS } from '../src/types';

/** A language server in a few lines: answers initialize, definition and documentSymbol, and publishes one diagnostic. */
const FAKE_SERVER = `
let buffer = Buffer.alloc(0);
const send = (message) => { const body = Buffer.from(JSON.stringify(message)); process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n'), body])); };
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const length = Number(/Content-Length: (\\d+)/.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
    buffer = buffer.subarray(end + 4 + length);
    if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } });
    else if (message.method === 'textDocument/didOpen') send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: message.params.textDocument.uri, diagnostics: [{ severity: 2, message: 'unused', range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } } }] } });
    else if (message.method === 'textDocument/definition') send({ jsonrpc: '2.0', id: message.id, result: [{ uri: message.params.textDocument.uri, range: { start: { line: 4, character: 2 }, end: { line: 4, character: 5 } } }] });
    else if (message.method === 'textDocument/documentSymbol') send({ jsonrpc: '2.0', id: message.id, result: [{ name: 'Thing', kind: 5, selectionRange: { start: { line: 1, character: 0 } } }] });
    else if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, result: null });
  }
});
`;

let root: string;
let settings: AppSettings;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-lsp-'));
  fs.writeFileSync(path.join(root, 'server.js'), FAKE_SERVER);
  fs.writeFileSync(path.join(root, 'a.fake'), 'let a = 1;\nclass Thing {}\n');
  settings = { ...DEFAULT_SETTINGS, lspServers: { fake: { command: process.execPath, args: [path.join(root, 'server.js')], extensions: ['.fake'], languageId: 'fake' } } };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));

describe('lsp tool', () => {
  it('talks to a language server over stdio', async () => {
    const executor = new ArzenoToolExecutor(root, settings);
    try {
      const definition = await executor.execute({ id: '1', name: 'lsp', parameters: { action: 'definition', file_path: 'a.fake', line: 1, character: 5 } });
      expect(definition).toMatchObject({ success: true, output: 'a.fake:5:3' });
      const symbols = await executor.execute({ id: '2', name: 'lsp', parameters: { action: 'symbols', file_path: 'a.fake' } });
      expect(symbols.output).toBe('class Thing  line 2');
      const diagnostics = await executor.execute({ id: '3', name: 'lsp', parameters: { action: 'diagnostics', file_path: 'a.fake' } });
      expect(diagnostics.output).toBe('warning 1:7  unused');
    } finally {
      executor.stopLanguageServers();
    }
  }, 20000);

  it('says so when no server handles the file type', async () => {
    fs.writeFileSync(path.join(root, 'a.unknownext'), 'x');
    const result = await new ArzenoToolExecutor(root, settings).execute({ id: '1', name: 'lsp', parameters: { action: 'hover', file_path: 'a.unknownext', line: 1, character: 1 } });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/No language server/);
  });

  it('reports a server that cannot start', async () => {
    const client = new LspClient({ command: 'arzeno-no-such-server', extensions: ['.x'] }, root);
    await expect(client.start()).rejects.toBeTruthy();
    client.stop();
  }, 20000);
});

describe('LspClient.key', () => {
  it('treats the spellings servers use for one file as the same key', () => {
    expect(LspClient.key('file:///d%3A/proj/greet.ts')).toBe(LspClient.key('file:///D:/proj/greet.ts'));
  });
});
