import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { foldText, readStoredProjects, searchConversations, StoredProject, summarizeProjects } from '../src/agent/ConversationSearch';
import { ChatController } from '../src/agent/ChatController';
import { HostAdapter, HostStorage } from '../src/host/HostAdapter';
import { workspaceIdFor } from '../src/settings';
import { Conversation, ExtensionMessage } from '../src/types';

const conversation = (id: string, title: string, messages: Array<[ 'user' | 'agent' | 'thinking', string ]>, updatedAt = 1): Conversation => ({
  id,
  title,
  updatedAt,
  messages: messages.map(([role, content]) => ({ role, content }))
});

const projects: StoredProject[] = [
  {
    workspaceId: workspaceIdFor(path.join('D:', 'work', 'shop')),
    path: path.join('D:', 'work', 'shop'),
    conversations: [
      conversation('c1', 'Fix the checkout bug', [['user', 'The payment form crashes on submit'], ['agent', 'The crash comes from an unhandled promise in pay().']], 10),
      conversation('c2', 'Conversație despre facturi', [['user', 'Generează facturile lunare'], ['agent', 'Am adăugat exportul PDF pentru facturi.']], 30),
      conversation('c3', 'New conversation', [], 50)
    ]
  },
  {
    workspaceId: workspaceIdFor(path.join('D:', 'work', 'blog')),
    path: path.join('D:', 'work', 'blog'),
    conversations: [
      conversation('c4', 'Dark mode', [['user', 'Add a dark theme toggle'], ['thinking', 'checkout secret reasoning'], ['agent', 'Added the toggle; the checkout page keeps its colors.']], 20)
    ]
  }
];

describe('conversation search', () => {
  it('folds case and diacritics', () => {
    expect(foldText('Conversație ȘI Țară')).toBe('conversatie si tara');
  });

  it('finds titles before text, across projects, ignoring diacritics and thinking', () => {
    const hits = searchConversations(projects, 'checkout');
    expect(hits.map((hit) => hit.conversationId)).toEqual(['c1', 'c4']);
    expect(hits[0]).toMatchObject({ matchIn: 'title', projectName: 'shop' });
    expect(hits[1]).toMatchObject({ matchIn: 'text', projectName: 'blog', snippetRole: 'agent', matches: 1 });
    expect(hits[1].snippet).toContain('checkout page');

    const romanian = searchConversations(projects, 'conversatie facturi');
    expect(romanian.map((hit) => hit.conversationId)).toEqual(['c2']);
    expect(searchConversations(projects, 'secret reasoning')).toEqual([]);
  });

  it('needs every word, in any order', () => {
    expect(searchConversations(projects, 'crash payment').map((hit) => hit.conversationId)).toEqual(['c1']);
    expect(searchConversations(projects, 'payment toggle')).toEqual([]);
  });

  it('lists the most recent non-empty conversations for an empty query', () => {
    expect(searchConversations(projects, '  ').map((hit) => hit.conversationId)).toEqual(['c2', 'c4', 'c1']);
  });

  it('summarizes projects with history and open ones, active first', () => {
    const summary = summarizeProjects(projects, [{ path: projects[1].path!, active: true, working: true }]);
    expect(summary.map((project) => project.name)).toEqual(['blog', 'shop']);
    expect(summary[0]).toMatchObject({ active: true, open: true, working: true, conversations: 1 });
    expect(summary[1]).toMatchObject({ active: false, open: false, conversations: 2, updatedAt: 50, exists: false });
  });
});

class MemoryHost implements HostAdapter {
  readonly kind = 'vscode' as const;
  readonly sent: ExtensionMessage[] = [];
  private readonly state = new Map<string, unknown>();
  readonly storage: HostStorage = {
    get: <T>(key: string, defaultValue?: T) => (this.state.has(key) ? this.state.get(key) : defaultValue) as T,
    update: async (key, value) => { if (value === undefined) this.state.delete(key); else this.state.set(key, value); },
    secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined }
  };
  constructor(private readonly root: string) {}
  workspaceRoot() { return this.root; }
  relativePath(absolutePath: string) { return path.relative(this.root, absolutePath).replace(/\\/g, '/'); }
  postMessage(message: ExtensionMessage) { this.sent.push(message); }
  isUiVisible() { return true; }
  notify() { /* not needed */ }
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
  lastResults() {
    return [...this.sent].reverse().find((message) => message.type === 'conversation-search-results') as Extract<ExtensionMessage, { type: 'conversation-search-results' }>;
  }
}

describe('ChatController global search', () => {
  let root: string;
  let other: string;
  let home: string;
  const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'search-project-'));
    other = fs.mkdtempSync(path.join(os.tmpdir(), 'search-other-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'search-home-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // Another project's history, as another window (or the VS Code extension) saved it.
    const folder = path.join(home, '.arzeno', 'workspaces', workspaceIdFor(other));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'conversations.json'), JSON.stringify([
      conversation('o1', 'Deploy script', [['user', 'Write a deploy script for the staging server'], ['agent', 'Done: scripts/deploy.sh']], 5),
      conversation('o2', 'Old notes', [['user', 'Remember the staging password rules']], 4)
    ]));
    fs.writeFileSync(path.join(folder, 'workspace.json'), JSON.stringify({ path: other }));
  });

  afterEach(() => {
    process.env.HOME = savedEnv.HOME;
    process.env.USERPROFILE = savedEnv.USERPROFILE;
    for (const folder of [root, other, home]) fs.rmSync(folder, { recursive: true, force: true });
  });

  it('searches the other projects\' saved conversations and names their folder', async () => {
    const host = new MemoryHost(root);
    const controller = new ChatController(host);
    await controller.handleMessage({ type: 'conversation-search', query: 'staging' });
    const { results, projects: summary } = host.lastResults();
    expect(results.map((hit) => hit.conversationId).sort()).toEqual(['o1', 'o2']);
    expect(results[0]).toMatchObject({ projectPath: other, projectName: path.basename(other) });
    expect(summary.find((project) => project.path === other)).toMatchObject({ conversations: 2, exists: true, open: false });
    expect(summary.find((project) => project.path === root)).toMatchObject({ active: true, open: true });
  });

  it('opens a stored conversation of another project on its next start', async () => {
    const host = new MemoryHost(root);
    const opened: string[] = [];
    (host as HostAdapter).openProjectConversation = async (projectPath) => { opened.push(projectPath); };
    const controller = new ChatController(host);
    await controller.handleMessage({ type: 'conversation-open', workspaceId: workspaceIdFor(other), conversationId: 'o2', projectPath: other });
    expect(opened).toEqual([other]);
    // That project's chat now starts on o2 instead of its most recent conversation.
    const otherHost = new MemoryHost(other);
    (otherHost as any).storage = host.storage;
    const otherController = new ChatController(otherHost);
    await otherController.handleMessage({ type: 'webview-ready' });
    const list = otherHost.sent.find((message) => message.type === 'conversation-list') as Extract<ExtensionMessage, { type: 'conversation-list' }>;
    expect(list.activeId).toBe('o2');
  });

  it('deletes another project\'s history, and empties the one on screen', async () => {
    const own = path.join(home, '.arzeno', 'workspaces', workspaceIdFor(root));
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'conversations.json'), JSON.stringify([conversation('r1', 'Mine', [['user', 'hello'], ['agent', 'hi']], 9)]));
    const host = new MemoryHost(root);
    const controller = new ChatController(host);

    await controller.handleMessage({ type: 'project-delete', workspaceId: workspaceIdFor(other), projectPath: other });
    expect(fs.existsSync(path.join(home, '.arzeno', 'workspaces', workspaceIdFor(other)))).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
    expect(host.lastResults().results.some((hit) => hit.projectPath === other)).toBe(false);

    await controller.handleMessage({ type: 'project-delete', workspaceId: workspaceIdFor(root) });
    const stored = readStoredProjects(host.storage, [root]).find((project) => project.path === root)!;
    expect(stored.conversations.map((item) => item.id)).not.toContain('r1');
    expect(stored.conversations.every((item) => item.messages.length === 0)).toBe(true);
    const list = [...host.sent].reverse().find((message) => message.type === 'conversation-list') as Extract<ExtensionMessage, { type: 'conversation-list' }>;
    expect(list.conversations.map((item) => item.id)).not.toContain('r1');
    expect(fs.existsSync(root)).toBe(true);
  });
});
