import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AuditLog, sanitizeParameters } from '../src/agent/AuditLog';
import { PermissionRulesStore } from '../src/tools/PermissionRulesStore';
import { ChatController } from '../src/agent/ChatController';
import { HostAdapter, HostStorage } from '../src/host/HostAdapter';
import { ExtensionMessage } from '../src/types';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const lines = (file: string) => fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

describe('AuditLog', () => {
  it('appends one JSON object per line, with the time added', () => {
    const file = path.join(dir, 'a', 'approvals.jsonl');
    const log = new AuditLog(file);
    log.record({ host: 'web', project: '/p', conversationId: 'c1', tool: 'run_terminal', parameters: { command: 'npm test' }, decision: 'approved', via: 'user', actor: 'dana' });
    log.record({ host: 'web', project: '/p', conversationId: 'c1', tool: 'delete_file', parameters: { path: 'x' }, decision: 'denied', via: 'user', feedback: 'no' });
    const entries = lines(file);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ tool: 'run_terminal', decision: 'approved', actor: 'dana', parameters: { command: 'npm test' } });
    expect(new Date(entries[0].time).getTime()).toBeGreaterThan(0);
    expect(entries[1]).toMatchObject({ decision: 'denied', feedback: 'no' });
  });

  it('redacts secrets and cuts long values', () => {
    const clean = sanitizeParameters({ command: 'x'.repeat(2000), apiKey: 'sk-123', headers: { Authorization: 'Bearer abc', accept: 'json' } }) as any;
    expect(clean.apiKey).toBe('[redacted]');
    expect(clean.headers.Authorization).toBe('[redacted]');
    expect(clean.headers.accept).toBe('json');
    expect(clean.command.length).toBeLessThan(600);
    expect(clean.command).toContain('2000 characters');
  });

  it('rolls over to .1 when the file is large, and never throws on an unwritable path', () => {
    const file = path.join(dir, 'approvals.jsonl');
    fs.writeFileSync(file, 'x'.repeat(10 * 1024 * 1024 + 10));
    new AuditLog(file).record({ host: 'web', project: '/p', conversationId: 'c', tool: 't', parameters: {}, decision: 'approved', via: 'rule-allow' });
    expect(fs.existsSync(`${file}.1`)).toBe(true);
    expect(lines(file)).toHaveLength(1);
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, '');
    expect(() => new AuditLog(path.join(blocker, 'sub', 'a.jsonl')).record({ host: 'web', project: '/p', conversationId: 'c', tool: 't', parameters: {}, decision: 'approved', via: 'x' })).not.toThrow();
  });
});

class Host implements HostAdapter {
  readonly kind = 'web' as const;
  readonly sent: ExtensionMessage[] = [];
  private readonly state = new Map<string, unknown>();
  readonly storage: HostStorage = {
    get: <T>(key: string, defaultValue?: T) => (this.state.has(key) ? this.state.get(key) : defaultValue) as T,
    update: async (key, value) => { this.state.set(key, value); },
    secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined }
  };
  constructor(private readonly root: string, private readonly file: string) {}
  workspaceRoot() { return this.root; }
  auditLogFile() { return this.file; }
  auditActor() { return 'dana'; }
  relativePath(p: string) { return p; }
  postMessage(m: ExtensionMessage) { this.sent.push(m); }
  isUiVisible() { return true; }
  notify() { /* none */ }
  async confirm() { return true; }
  async pickPaths() { return undefined; }
  async pickItems() { return undefined; }
  async inputText() { return undefined; }
  async openFile() { /* none */ }
  async revealFolder() { /* none */ }
  async showDiff() { /* none */ }
  async findFiles() { return []; }
  openDocuments() { return []; }
  activeEditor() { return undefined; }
  onActiveEditorChange() { /* none */ }
}

describe('approval decisions are recorded', () => {
  it('asks about a destructive command every time, despite auto-approve and an allow rule', async () => {
    const host = new Host(dir, path.join(dir, 'risky.jsonl'));
    const controller = new ChatController(host) as any;
    const conversation = controller.activeConversationId;
    controller.autoApproveTools = true;
    controller.permissionStore = new PermissionRulesStore([{ tool: 'run_terminal', decision: 'allow' }]);
    const meta = { alwaysAsk: true, critical: true, riskReason: 'Destroys infrastructure.' };
    const decide = () => controller.decideToolApproval(conversation, 'run_terminal', { command: 'terraform destroy' }, meta);

    for (let round = 1; round <= 2; round++) {
      const asking = decide();
      const requests: any[] = host.sent.filter((m) => m.type === 'approval-request');
      expect(requests).toHaveLength(round);
      expect(requests[round - 1].risk).toEqual({ critical: true, reason: 'Destroys infrastructure.' });
      await controller.handleMessage({ type: 'approve', id: requests[round - 1].id, scope: 'once' });
      expect(await asking).toBe(true);
    }

    // Without a chat panel: a modal, twice.
    const asked: string[] = [];
    host.isUiVisible = () => false;
    (host as any).confirm = async (title: string) => { asked.push(title); return true; };
    expect(await decide()).toBe(true);
    expect(asked).toHaveLength(2);
  });

  it('records who decided what: auto-approve, the user, a session grant; not read-only calls', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-home-'));
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home; process.env.USERPROFILE = home;
    try {
      const file = path.join(dir, 'approvals.jsonl');
      const host = new Host(dir, file);
      const controller = new ChatController(host) as any;
      const conversation = controller.activeConversationId;

      expect(await controller.decideToolApproval(conversation, 'read_file', { path: 'a' }, { readOnly: true })).toBe(true);
      expect(fs.existsSync(file)).toBe(false);

      controller.autoApproveTools = true;
      expect(await controller.decideToolApproval(conversation, 'write_file', { path: 'a.ts', content: 'x' })).toBe(true);
      controller.autoApproveTools = false;

      const asking = controller.decideToolApproval(conversation, 'run_terminal', { command: 'npm test' }, { scopeKey: 'run:npm test' });
      const request: any = host.sent.find((m) => m.type === 'approval-request');
      await controller.handleMessage({ type: 'reject', id: request.id, feedback: 'not now' });
      expect(await asking).toBe(false);

      expect(await controller.decideToolApproval('another-conversation', 'run_terminal', { command: 'ls' })).toBe(false);

      const entries = lines(file);
      expect(entries.map((e) => [e.tool, e.decision, e.via])).toEqual([
        ['write_file', 'approved', 'auto-approve'],
        ['run_terminal', 'denied', 'user'],
        ['run_terminal', 'denied', 'conversation-not-in-view']
      ]);
      expect(entries[1]).toMatchObject({ actor: 'dana', host: 'web', feedback: 'not now' });
      expect(entries[1].waitedMs).toBeGreaterThanOrEqual(0);
    } finally {
      process.env.HOME = saved.HOME; process.env.USERPROFILE = saved.USERPROFILE;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
