import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { ChatController } from '../src/agent/ChatController';
import { HostAdapter, HostStorage } from '../src/host/HostAdapter';
import { ExtensionMessage } from '../src/types';

class MemoryHost implements HostAdapter {
  readonly kind = 'desktop' as const;
  readonly sent: ExtensionMessage[] = [];
  private readonly state = new Map<string, unknown>();
  readonly storage: HostStorage = {
    get: <T>(key: string, defaultValue?: T) => (this.state.has(key) ? this.state.get(key) : defaultValue) as T,
    update: async (key, value) => { this.state.set(key, value); },
    secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined }
  };
  constructor(private readonly root: string) {}
  workspaceRoot() { return this.root; }
  relativePath(p: string) { return path.relative(this.root, p).replace(/\\/g, '/'); }
  postMessage(message: ExtensionMessage) { this.sent.push(message); }
  isUiVisible() { return true; }
  notify() { /* */ }
  async confirm() { return true; }
  async pickPaths() { return undefined; }
  async pickItems() { return undefined; }
  async inputText() { return undefined; }
  async openFile() { /* */ }
  async revealFolder() { /* */ }
  async showDiff() { /* */ }
  async findFiles() { return []; }
  openDocuments() { return []; }
  activeEditor() { return undefined; }
  onActiveEditorChange() { /* */ }
}

let root: string;
let home: string;
let server: http.Server;
let port: number;
let requests = 0;
let closed = 0;
const sockets = new Set<import('net').Socket>();
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-project-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-home-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  requests = 0;
  closed = 0;
  // A model server that is "reading the context": it answers only after 1.5 s, and notes when the client hangs up.
  server = http.createServer((req, res) => {
    if (!req.url?.includes('chat/completions')) { res.writeHead(404); res.end(); return; }
    requests++;
    req.on('data', () => undefined);
    res.on('close', () => { if (!res.writableFinished) closed++; });
    const timer = setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'late answer' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
      res.end();
    }, 1500);
    res.on('close', () => clearTimeout(timer));
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as any).port;
});

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  process.env.HOME = saved.HOME;
  process.env.USERPROFILE = saved.USERPROFILE;
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits for something to happen instead of for a fixed time: a busy CI machine can be many times slower. */
const until = async (check: () => boolean) => {
  for (let round = 0; round < 500 && !check(); round++) await wait(20);
  expect(check()).toBe(true);
};

async function controllerWithServer(host: MemoryHost): Promise<any> {
  const controller = new ChatController(host) as any;
  await controller.settingsStore.ready();
  await wait(100); // the controller loads its stored settings in the background first
  controller.settings = { ...controller.settings, providers: [{ id: 'p', name: 'fake', type: 'OpenAICompatible', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'm', apiKey: '' }], activeProviderId: 'p', streamResponses: true, reasoning: 'off' };
  controller.agent = controller.createAgent();
  return controller;
}

const agentTexts = (host: MemoryHost) => host.sent.filter((m) => m.type === 'agent-message' && (m as any).role === 'agent').map((m) => (m as any).content);
const lastStatus = (host: MemoryHost) => [...host.sent].reverse().find((m) => m.type === 'agent-status') as any;

describe('Stop, end to end through the controller', () => {
  it('stops the run in the same conversation: server sees the hang-up, nothing is written afterwards', async () => {
    const host = new MemoryHost(root);
    const controller = await controllerWithServer(host);
    await controller.handleMessage({ type: 'webview-ready' });
    await controller.handleMessage({ type: 'user-message', content: 'citește tot', mode: 'agent' });
    await until(() => requests === 1);
    expect(requests).toBe(1);
    await controller.handleMessage({ type: 'stop-agent' });
    await wait(2200);
    expect(closed).toBe(1);
    expect(requests).toBe(1);
    expect(agentTexts(host)).not.toContain('late answer');
    expect(lastStatus(host).status).toBe('idle');
  }, 15000);

  it('a run left in the background keeps going by design, and Stop works once the user is back on that conversation', async () => {
    const host = new MemoryHost(root);
    const controller = await controllerWithServer(host);
    await controller.handleMessage({ type: 'webview-ready' });
    await controller.handleMessage({ type: 'user-message', content: 'citește tot', mode: 'agent' });
    await until(() => requests === 1);
    const first: string = controller.activeConversationId;
    await controller.handleMessage({ type: 'new-conversation' });
    await controller.handleMessage({ type: 'select-conversation', id: first });
    await controller.handleMessage({ type: 'stop-agent' });
    await wait(2200);
    expect(closed, 'the background run kept going after Stop').toBe(1);
  }, 15000);
});

describe('Stop after tools, an error and a suggestion sent mid-work', () => {
  const toolCall = (name: string, args: object) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${name}`, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`;
  const reply = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;

  async function scripted(steps: Array<{ body: string; delayMs: number }>) {
    await new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    const hangups: number[] = [];
    let index = 0;
    server = http.createServer((req, res) => {
      if (!req.url?.includes('chat/completions')) { res.writeHead(404); res.end(); return; }
      const mine = index++;
      const step = steps[Math.min(mine, steps.length - 1)];
      req.on('data', () => undefined);
      res.on('close', () => { if (!res.writableFinished) hangups.push(mine); });
      const timer = setTimeout(() => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(step.body); }, step.delayMs);
      res.on('close', () => clearTimeout(timer));
    });
    server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    return { hangups, requests: () => index };
  }

  it('Stop ends a run that had a failed tool, a mid-work suggestion and a slow model', async () => {
    const script = await scripted([
      { body: toolCall('read_file', { file_path: 'missing.txt' }), delayMs: 50 },
      { body: reply('late answer'), delayMs: 1500 }
    ]);
    const host = new MemoryHost(root);
    const controller = await controllerWithServer(host);
    await controller.handleMessage({ type: 'webview-ready' });
    await controller.handleMessage({ type: 'user-message', content: 'lucreaza cu tools', mode: 'agent' });
    await until(() => script.requests() === 2);
    await controller.handleMessage({ type: 'agent-guidance', content: 'fa altfel' });
    await wait(500);
    await controller.handleMessage({ type: 'stop-agent' });
    await wait(2000);
    expect(agentTexts(host)).not.toContain('late answer');
    expect(lastStatus(host).status).toBe('idle');
    expect(script.hangups.length).toBeGreaterThan(0);
    expect(script.hangups).toContain(script.requests() - 1);
  }, 20000);

  it('Stop ends a run that is waiting on a slow tool after a suggestion', async () => {
    const script = await scripted([
      { body: toolCall('run_terminal', { command: 'node -e "setTimeout(()=>{},20000)"' }), delayMs: 50 },
      { body: reply('late answer'), delayMs: 50 }
    ]);
    const host = new MemoryHost(root);
    const controller = await controllerWithServer(host);
    controller.autoApproveTools = true;
    await controller.handleMessage({ type: 'webview-ready' });
    await controller.handleMessage({ type: 'user-message', content: 'lucreaza cu tools', mode: 'agent' });
    await wait(800);
    await controller.handleMessage({ type: 'agent-guidance', content: 'fa altfel' });
    await wait(500);
    const stoppedAt = Date.now();
    await controller.handleMessage({ type: 'stop-agent' });
    for (let i = 0; i < 40 && lastStatus(host).status !== 'idle'; i++) await wait(100);
    expect(lastStatus(host).status).toBe('idle');
    await wait(1500);
    expect(agentTexts(host)).not.toContain('late answer');
    expect(script.requests()).toBe(1);
  }, 30000);
});
