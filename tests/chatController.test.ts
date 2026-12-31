import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChatController } from '../src/agent/ChatController';
import { conversationsToKeep } from '../src/settings';
import { HostAdapter, HostStorage } from '../src/host/HostAdapter';
import { ExtensionMessage } from '../src/types';

/** A host with no VS Code and no Electron: proves the controller only needs the HostAdapter contract. */
class MemoryHost implements HostAdapter {
  readonly kind = 'desktop' as const;
  readonly sent: ExtensionMessage[] = [];
  readonly notices: string[] = [];
  private readonly state = new Map<string, unknown>();
  private readonly secretValues = new Map<string, string>();
  readonly storage: HostStorage = {
    get: <T>(key: string, defaultValue?: T) => (this.state.has(key) ? this.state.get(key) : defaultValue) as T,
    update: async (key, value) => { this.state.set(key, value); },
    secrets: {
      get: async (key) => this.secretValues.get(key),
      store: async (key, value) => { this.secretValues.set(key, value); },
      delete: async (key) => { this.secretValues.delete(key); }
    }
  };
  constructor(private readonly root: string) {}
  workspaceRoot() { return this.root; }
  relativePath(absolutePath: string) { return path.relative(this.root, absolutePath).replace(/\\/g, '/'); }
  postMessage(message: ExtensionMessage) { this.sent.push(message); }
  isUiVisible() { return true; }
  notify(_level: 'info' | 'warning' | 'error', message: string) { this.notices.push(message); }
  async confirm() { return true; }
  async pickPaths() { return undefined; }
  async pickItems() { return undefined; }
  async inputText() { return undefined; }
  async openFile() { /* not needed */ }
  async revealFolder() { /* not needed */ }
  async showDiff() { /* not needed */ }
  async findFiles() { return []; }
  openDocuments() { return []; }
  activeEditor() { return undefined; }
  onActiveEditorChange() { /* no editor */ }
}

let root: string;
let home: string;
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-project-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-home-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  fs.writeFileSync(path.join(root, 'index.ts'), 'export const x = 1;\n');
});

afterEach(() => {
  process.env.HOME = savedEnv.HOME;
  process.env.USERPROFILE = savedEnv.USERPROFILE;
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

const waitFor = async (check: () => boolean) => {
  for (let attempt = 0; attempt < 50 && !check(); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
};

describe('ChatController on a non-VS Code host', () => {
  it('answers the UI handshake with settings, conversation and workspace files', async () => {
    const host = new MemoryHost(root);
    const controller = new ChatController(host);
    await controller.handleMessage({ type: 'webview-ready' });
    await waitFor(() => host.sent.some((message) => message.type === 'workspace-files'));
    const types = new Set(host.sent.map((message) => message.type));
    for (const expected of ['ready', 'settings', 'conversation', 'agent-status', 'workspace-files']) expect(types.has(expected as ExtensionMessage['type']), expected).toBe(true);
    const files = host.sent.find((message) => message.type === 'workspace-files') as Extract<ExtensionMessage, { type: 'workspace-files' }>;
    expect(files.entries.map((entry) => entry.path)).toContain('index.ts');
  });

  it('stores the selected mode in the host storage and attaches files relative to the workspace', async () => {
    const host = new MemoryHost(root);
    const controller = new ChatController(host);
    await controller.handleMessage({ type: 'mode-change', mode: 'plan' });
    expect(host.storage.get('arzeno.selectedMode')).toBe('plan');
    await controller.addFileToChat(path.join(root, 'index.ts'));
    const attachments = host.sent.find((message) => message.type === 'attachments') as Extract<ExtensionMessage, { type: 'attachments' }>;
    expect(attachments.attachments[0]).toMatchObject({ path: 'index.ts', kind: 'file' });
  });
});

describe('stored conversations', () => {
  it('keeps an old conversation that is used again, and the ones in use', () => {
    const all = Array.from({ length: 35 }, (_, index) => ({ id: `c${index}`, title: '', messages: [], updatedAt: 1000 + index }));
    all[0].updatedAt = 9000;
    const kept = conversationsToKeep(all, ['c1']).map((item) => item.id);
    expect(kept).toHaveLength(30);
    expect(kept.slice(0, 3)).toEqual(['c0', 'c1', 'c7']);
    expect(kept.at(-1)).toBe('c34');
  });
});

describe('runs that go on when the user switches conversation', () => {
  it('keeps the run and its engine when the user switches away, and hands the same engine back', async () => {
    const controller = new ChatController(new MemoryHost(root)) as any;
    await controller.handleMessage({ type: 'webview-ready' });
    await controller.handleMessage({ type: 'new-conversation' });
    const first: string = controller.activeConversationId;
    const stopped: string[] = [];
    const running = {
      stop: () => { stopped.push('stop'); },
      stopEverything: () => { stopped.push('stop'); return 0; },
      canContinue: () => false,
      markConversationLength: () => undefined,
      updateSettings: () => undefined
    };
    controller.agent = running;
    controller.activeWork.set(first, { messageIndex: 0, startedAt: Date.now() });

    await controller.handleMessage({ type: 'new-conversation' });
    expect(stopped).toEqual([]);
    expect(controller.activeConversationId).not.toBe(first);
    expect(controller.backgroundRuns.get(first)).toBe(running);

    await controller.handleMessage({ type: 'select-conversation', id: first });
    expect(controller.agent).toBe(running);
    expect(controller.backgroundRuns.has(first)).toBe(false);
    expect(stopped).toEqual([]);
  });

  it('saves a background run\'s output into its own conversation, not the visible one', async () => {
    const controller = new ChatController(new MemoryHost(root)) as any;
    await controller.handleMessage({ type: 'webview-ready' });
    await controller.handleMessage({ type: 'new-conversation' });
    const first: string = controller.activeConversationId;
    await controller.handleMessage({ type: 'new-conversation' });
    const visible: string = controller.activeConversationId;
    controller.saveToConversation(first, (messages: any[], events: any[]) => controller.withAgentMessage(messages, events, { role: 'agent', content: 'finished in the background' }));
    const saved = controller.conversations.find((item: any) => item.id === first);
    expect(saved.messages.at(-1)).toMatchObject({ role: 'agent', content: 'finished in the background' });
    expect(saved.events.at(-1)).toMatchObject({ type: 'message', content: 'finished in the background' });
    expect(controller.conversations.find((item: any) => item.id === visible).messages).toEqual([]);
  });
});
