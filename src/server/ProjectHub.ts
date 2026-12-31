import { UserShell } from './UserShell';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { ChatController } from '../agent/ChatController';
import { agentSpawnOptions } from '../agent/AgentRuntime';
import { HostStorage, ProjectInfo } from '../host/HostAdapter';
import { readStoredProjects, searchConversations, summarizeProjects } from '../agent/ConversationSearch';
import { deleteStoredConversations, storeActiveConversation, workspaceIdFor } from '../settings';
import { ConversationSearchHit, ExtensionMessage, ProjectSummary, WebviewMessage } from '../types';
import { log } from '../utils/Logger';
import { isInside, realPathOf } from './files';
import { getBrowser } from '../agent/browser/BrowserSession';
import { markProjectTrusted, markProjectUntrusted } from '../agent/arzeno/ProjectTrust';
import { BrowserStream, LiveBrowser } from './BrowserStream';
import { FileWatcher } from './FileWatcher';
import { DirEntry, Frame, HostDialog, ServerToUi, UiToServer } from './protocol';
import { WebHost } from './WebHost';

/** A browser tab connected over WebSocket, showing one project. */
export interface UiClient {
  readonly project: string;
  readonly sessionId: string;
  send(frame: Frame): void;
  /** Bytes not yet sent on the socket (the live browser skips frames for a slow tab). */
  backlog?(): number;
}

export interface ProjectHubOptions {
  projectsRoot: string;
  storage: HostStorage;
  /** Gives files and folders the server creates in the projects root to the agent's user. */
  ownForAgent?: (target: string) => void;
  /** Tests replace the controller. */
  createController?: (host: WebHost) => ProjectController;
  /** Poll for file changes instead of OS notifications (network volumes). */
  watchPolling?: boolean;
  /** Tests turn the file watcher off. */
  watchFiles?: boolean;
  /** The agent's browser, for the live view (tests give a fake). */
  browser?: () => LiveBrowser;
  /** The port the server itself listens on: the agent is told not to start servers on it, nor open it. */
  serverPort?: number;
  /** The audit log of approval decisions, and the name to record as the actor. */
  auditFile?: string;
  auditActor?: () => string | undefined;
}

/** The part of ChatController the hub uses. */
export interface ProjectController {
  readonly workspaceId: string;
  handleMessage(message: WebviewMessage): Promise<void>;
  onUiOpened(): void;
  isWorking(): boolean;
  sendProjects(): void;
  openConversation(conversationId: string): void;
  dispose(): void;
  /** A commit message for the given changes, written by the project's model (optional: tests may leave it out). */
  suggestCommitMessage?(changes: string): Promise<string>;
}

export const PROJECT_NAME_RULE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const TRASH_FOLDER = '.arzeno-trash';
const HIDDEN_KEY = 'web.hiddenProjects';
const UNTRUSTED_KEY = 'web.untrustedProjects';
const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * When an entry of the trash was put there, from the end of its name: an ISO time, or milliseconds (the Rust server,
 * which can share the folder). Not its modification time: a move keeps that, so an old project would look expired at
 * once. Undefined for anything else, which is left alone.
 */
export function trashedAt(entry: string): number | undefined {
  const iso = entry.match(/-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/);
  const time = iso ? Date.parse(`${iso[1]}T${iso[2]}:${iso[3]}:${iso[4]}.${iso[5]}Z`) : Number(entry.match(/-(\d{13})$/)?.[1] ?? NaN);
  return Number.isFinite(time) ? time : undefined;
}

interface PendingDialog { project: string; dialog: HostDialog; resolve: (result: unknown) => void }

/**
 * The projects under the projects root and everything live about them: one controller (and agent) per project,
 * created when it is first opened and kept running when its browser tabs close; the tabs connected to each; and the
 * dialogs waiting for an answer (shown on every connected tab, and again to a tab that connects later).
 */
export class ProjectHub {
  private readonly controllers = new Map<string, ProjectController>();
  private readonly hosts = new Map<string, WebHost>();
  private readonly clients = new Set<UiClient>();
  private readonly dialogs = new Map<string, PendingDialog>();
  private readonly watchers = new Map<string, FileWatcher>();
  private readonly browserWatchers = new Map<UiClient, { send: (message: ServerToUi) => void; backlog?: () => number }>();
  readonly browser: BrowserStream;
  /** The Shell view's shell, one per connected tab (closed with the tab). */
  private readonly shells = new Map<UiClient, UserShell>();
  readonly root: string;
  private readonly realRoot: string;

  constructor(private readonly options: ProjectHubOptions) {
    this.root = path.resolve(options.projectsRoot);
    fs.mkdirSync(this.root, { recursive: true });
    this.realRoot = fs.realpathSync.native(this.root);
    this.browser = new BrowserStream(options.browser || getBrowser);
    this.purgeTrash();
    for (const name of options.storage.get<string[]>(UNTRUSTED_KEY, [])) markProjectUntrusted(path.join(this.root, name));
  }

  // ===== Trust =====

  /** A cloned or uploaded project is untrusted until its owner trusts it: its own instructions and skills are not loaded. */
  isTrusted(name: string): boolean {
    return !this.options.storage.get<string[]>(UNTRUSTED_KEY, []).includes(name);
  }

  async setTrusted(name: string, trusted: boolean): Promise<void> {
    const current = new Set(this.options.storage.get<string[]>(UNTRUSTED_KEY, []));
    if (trusted) current.delete(name);
    else current.add(name);
    await this.options.storage.update(UNTRUSTED_KEY, [...current]);
    const folder = path.join(this.root, name);
    if (trusted) markProjectTrusted(folder);
    else markProjectUntrusted(folder);
  }

  // ===== Projects =====

  /** Absolute folder of a project, or undefined for a bad name, a missing folder or a link out of the root. */
  projectPath(name: string): string | undefined {
    if (typeof name !== 'string' || !PROJECT_NAME_RULE.test(name)) return undefined;
    const folder = path.join(this.root, name);
    try {
      if (!fs.statSync(folder).isDirectory()) return undefined;
      if (!isInside(fs.realpathSync.native(folder), this.realRoot)) return undefined;
    } catch {
      return undefined;
    }
    return folder;
  }

  /** Project name of a folder (a project folder itself, given by the UI or a search result). */
  projectNameOf(folder: string): string | undefined {
    const relative = path.relative(this.root, path.resolve(folder));
    return relative && !relative.includes(path.sep) && !relative.startsWith('..') && this.projectPath(relative) ? relative : undefined;
  }

  projectNames(): string[] {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(this.root, { withFileTypes: true }); } catch { return []; }
    return entries
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && PROJECT_NAME_RULE.test(entry.name))
      .map((entry) => entry.name)
      .filter((name) => this.projectPath(name))
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }

  /** The sidebar list: every project folder except hidden ones (the active one always shows). */
  listProjects(active?: string): ProjectInfo[] {
    const hidden = new Set(this.options.storage.get<string[]>(HIDDEN_KEY, []));
    return this.projectNames()
      .filter((name) => name === active || !hidden.has(name))
      .map((name) => ({ name, path: path.join(this.root, name), active: name === active, working: this.controllers.get(name)?.isWorking() || false }));
  }

  async setHidden(name: string, hidden: boolean): Promise<void> {
    const current = new Set(this.options.storage.get<string[]>(HIDDEN_KEY, []));
    if (hidden) current.add(name);
    else current.delete(name);
    await this.options.storage.update(HIDDEN_KEY, [...current]);
  }

  async createProject(name: string, gitUrl?: string): Promise<string> {
    if (typeof name !== 'string' || !PROJECT_NAME_RULE.test(name)) throw new Error('Use 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.');
    const folder = path.join(this.root, name);
    if (fs.existsSync(folder)) throw new Error(`A project named ${name} already exists.`);
    const url = typeof gitUrl === 'string' ? gitUrl.trim() : '';
    if (url) {
      if (!/^https:\/\/[^\s/@]+\/[^\s]+$/i.test(url)) throw new Error('Only https:// repository addresses can be cloned here.');
      try {
        await runGitClone(url, folder, this.root);
      } catch (error: any) {
        const message = String(error?.message || error);
        if (/Authentication failed|could not read Username|Invalid username or (?:password|token)|terminal prompts disabled|Repository not found|403/i.test(message)) {
          const host = new URL(url).host;
          // The host's own words tell a missing token from one without the right permission or repository.
          const said = message.match(/remote: (.+?)(?= fatal:|$)/)?.[1]?.trim();
          throw Object.assign(new Error(`${host} refused access to this repository${said ? ` ("${said}")` : ''}. If it is private, add an access token for ${host} that can read it (on GitHub: the repository selected and Contents permission) and try again.`), { needsToken: host });
        }
        throw error;
      }
    } else {
      fs.mkdirSync(folder);
    }
    // Something from outside is untrusted at first; a new empty folder is the owner's own.
    await this.setTrusted(name, !url);
    this.options.ownForAgent?.(folder);
    await this.setHidden(name, false);
    log(`server: created project ${name}${url ? ` from ${url}` : ''}`);
    this.refreshProjectLists();
    return folder;
  }

  /** Moves a project folder to the trash (same volume, so a rename); emptied after 7 days. */
  async trashProject(name: string): Promise<void> {
    const folder = this.projectPath(name);
    if (!folder) throw new Error(`There is no project named ${name}.`);
    if (this.controllers.get(name)?.isWorking()) throw new Error('An agent is still working in that project. Stop it first.');
    const trash = path.join(this.root, TRASH_FOLDER);
    fs.mkdirSync(trash, { recursive: true });
    const target = path.join(trash, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    this.dropController(name);
    fs.renameSync(folder, target);
    for (const client of [...this.clients].filter((item) => item.project === name)) client.send({ ch: 'srv', msg: { type: 'navigate' } });
    log(`server: moved project ${name} to the trash`);
    this.refreshProjectLists();
  }

  purgeTrash(): void {
    const trash = path.join(this.root, TRASH_FOLDER);
    try {
      // The agent can write here: a link in place of the trash must not empty the folder it points to.
      if (!fs.lstatSync(trash).isDirectory()) return;
      for (const entry of fs.readdirSync(trash)) {
        const target = path.join(trash, entry);
        const since = trashedAt(entry);
        if (since !== undefined && since < Date.now() - TRASH_RETENTION_MS) fs.rmSync(target, { recursive: true, force: true });
      }
    } catch { /* no trash yet */ }
  }

  // ===== Controllers =====

  controllerFor(name: string): ProjectController {
    let controller = this.controllers.get(name);
    if (!controller) {
      const folder = this.projectPath(name);
      if (!folder) throw new Error(`There is no project named ${name}.`);
      const host = new WebHost(this, name, folder, this.options.storage);
      this.hosts.set(name, host);
      controller = this.options.createController ? this.options.createController(host) : new ChatController(host);
      this.controllers.set(name, controller);
    }
    return controller;
  }

  existingController(name: string): ProjectController | undefined {
    return this.controllers.get(name);
  }

  /** Conversations of every project matching the query, and one row per project (the search on the projects page). */
  searchHistory(query: string): { results: ConversationSearchHit[]; projects: ProjectSummary[] } {
    const names = this.projectNames();
    const stored = readStoredProjects(this.options.storage, names.map((name) => path.join(this.root, name)));
    const open = names.map((name) => ({ path: path.join(this.root, name), active: false, working: this.controllers.get(name)?.isWorking() || false }));
    return { results: searchConversations(stored, query), projects: summarizeProjects(stored, open) };
  }

  /** Makes a conversation the one a project shows when it opens (a running project switches to it at once). */
  async selectConversation(name: string, conversationId: string): Promise<boolean> {
    const folder = this.projectPath(name);
    if (!folder || typeof conversationId !== 'string' || !conversationId) return false;
    await storeActiveConversation(this.options.storage, workspaceIdFor(folder), conversationId);
    this.controllers.get(name)?.openConversation(conversationId);
    await this.setHidden(name, false);
    return true;
  }

  private dropController(name: string): void {
    this.controllers.get(name)?.dispose();
    this.controllers.delete(name);
    this.hosts.delete(name);
  }

  /** Deletes a project's saved conversations (the history of a removed or renamed folder too). */
  async deleteHistory(workspaceId: string, folder?: string): Promise<void> {
    const name = folder ? this.projectNameOf(folder) : undefined;
    const live = [...this.controllers.entries()].find(([, controller]) => controller.workspaceId === workspaceId);
    if (live?.[1].isWorking()) {
      this.toast('warning', 'An agent is still working in that project. Stop it first, then delete the project.');
      return;
    }
    if (live) this.dropController(live[0]);
    await deleteStoredConversations(this.options.storage, workspaceId);
    log(`server: deleted the conversations of ${folder || workspaceId}`);
    // Tabs showing that project start over on an empty history.
    for (const client of this.clients) {
      if (client.project === live?.[0] || client.project === name) client.send({ ch: 'srv', msg: { type: 'navigate', project: client.project } });
    }
    this.refreshProjectLists();
  }

  // ===== Browser tabs =====

  attach(client: UiClient): void {
    this.clients.add(client);
    this.startWatching(client.project);
    for (const [id, pending] of this.dialogs) client.send({ ch: 'srv', msg: { type: 'host-dialog', id, project: pending.project, dialog: pending.dialog } });
  }

  private openShell(client: UiClient): void {
    if (this.shells.has(client)) return;
    if (process.env.ARZENO_DISABLE_SHELL === '1') {
      client.send({ ch: 'srv', msg: { type: 'shell-exit', code: null, message: 'The shell is turned off on this server (ARZENO_DISABLE_SHELL=1).' } });
      return;
    }
    const cwd = this.projectPath(client.project);
    if (!cwd) return;
    const shell = new UserShell(cwd,
      (data) => client.send({ ch: 'srv', msg: { type: 'shell-data', data } }),
      (code) => { this.shells.delete(client); client.send({ ch: 'srv', msg: { type: 'shell-exit', code } }); });
    this.shells.set(client, shell);
    shell.start();
  }

  private closeShell(client: UiClient): void {
    const shell = this.shells.get(client);
    if (!shell) return;
    this.shells.delete(client);
    shell.close();
  }

  detach(client: UiClient): void {
    // The agent keeps running: closing the browser is not stopping the work (unlike closing the desktop window).
    this.clients.delete(client);
    this.closeShell(client);
    const watcher = this.browserWatchers.get(client);
    if (watcher) {
      this.browserWatchers.delete(client);
      void this.browser.watch(watcher, false);
    }
    if (!this.hasClients(client.project)) {
      void this.watchers.get(client.project)?.stop();
      this.watchers.delete(client.project);
    }
  }

  /** Follows the project's files while a tab shows it (file tree, open editors). */
  private startWatching(project: string): void {
    if (this.options.watchFiles === false || this.watchers.has(project)) return;
    const folder = this.projectPath(project);
    if (!folder) return;
    const watcher = new FileWatcher(folder, (events) => this.sendServer(project, { type: 'fs-events', events }), { polling: this.options.watchPolling });
    this.watchers.set(project, watcher);
    try {
      watcher.start();
    } catch (error) {
      log(`server: cannot watch ${project}: ${error}`);
    }
  }

  /** The host of a project whose controller already runs. */
  hostFor(project: string): WebHost | undefined {
    return this.hosts.get(project);
  }

  /** Ends every tab of a session (sign-out, revoked session). */
  clientsOfSession(sessionId: string): UiClient[] {
    return [...this.clients].filter((client) => client.sessionId === sessionId);
  }

  allClients(): UiClient[] {
    return [...this.clients];
  }

  auditFile(): string | undefined {
    return this.options.auditFile;
  }

  auditActor(): string | undefined {
    return this.options.auditActor?.();
  }

  /** The server's own port, which the agent must leave alone. */
  serverPort(): number | undefined {
    return this.options.serverPort;
  }

  hasClients(project: string): boolean {
    return [...this.clients].some((client) => client.project === project);
  }

  async handleFrame(client: UiClient, frame: Frame): Promise<void> {
    if (frame.ch === 'chat') {
      const message = frame.msg as WebviewMessage;
      if (!message || typeof message.type !== 'string') return;
      const controller = this.controllerFor(client.project);
      if (message.type === 'webview-ready') controller.onUiOpened();
      await controller.handleMessage(message);
      return;
    }
    const message = frame.msg as UiToServer;
    if (message?.type === 'host-dialog-answer') this.answerDialog(message.id, message.result);
    else if (message?.type === 'list-dir') client.send({ ch: 'srv', msg: this.listDir(message.requestId, message.path) });
    else if (message?.type === 'browser-watch') {
      let watcher = this.browserWatchers.get(client);
      if (!watcher) {
        watcher = { send: (msg: ServerToUi) => client.send({ ch: 'srv', msg }), backlog: client.backlog ? () => client.backlog!() : undefined };
        this.browserWatchers.set(client, watcher);
      }
      if (!message.on) this.browserWatchers.delete(client);
      await this.browser.watch(watcher, message.on === true);
    }
    else if (message?.type === 'browser-input' && message.event && this.browserWatchers.has(client)) await this.browser.input(message.event);
    else if (message?.type === 'browser-nav' && this.browserWatchers.has(client)) await this.browser.navigate(message.action, typeof message.url === 'string' ? message.url.slice(0, 4000) : undefined);
    else if (message?.type === 'shell-open') this.openShell(client);
    else if (message?.type === 'shell-input' && typeof message.data === 'string') this.shells.get(client)?.write(message.data.slice(0, 100000));
    else if (message?.type === 'shell-interrupt') this.shells.get(client)?.interrupt();
    else if (message?.type === 'shell-close') this.closeShell(client);
    else if (message?.type === 'browser-viewport' && (message.mode === 'phone' || message.mode === 'desktop') && this.browserWatchers.has(client)) await this.browser.setViewport(message.mode);
    else if (message?.type === 'browser-tab' && typeof message.id === 'string' && this.browserWatchers.has(client)) await this.browser.focusTab(message.id);
    else if (message?.type === 'editor-state') {
      this.controllerFor(client.project);
      this.hosts.get(client.project)?.setEditorState(message.state);
    }
  }

  postChat(project: string, message: ExtensionMessage): void {
    for (const client of this.clients) if (client.project === project) client.send({ ch: 'chat', msg: message });
  }

  sendServer(project: string | undefined, message: ServerToUi): void {
    for (const client of this.clients) if (!project || client.project === project) client.send({ ch: 'srv', msg: message });
  }

  toast(level: 'info' | 'warning' | 'error', message: string, project?: string): void {
    this.sendServer(project, { type: 'toast', level, message: message.replace(/^Arzeno:\s*/, '') });
  }

  /** A project without tabs started or finished a run: the sidebars of the open tabs refresh their "working" dots. */
  backgroundActivity(): void {
    this.refreshProjectLists();
  }

  refreshProjectLists(): void {
    const shown = new Set([...this.clients].map((client) => client.project));
    for (const name of shown) this.controllers.get(name)?.sendProjects();
  }

  // ===== Dialogs =====

  /** Shows a dialog on every connected tab (and on tabs that connect later) and resolves with the first answer. */
  dialog(project: string, dialog: HostDialog): Promise<unknown> {
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      this.dialogs.set(id, { project, dialog, resolve });
      this.sendServer(undefined, { type: 'host-dialog', id, project, dialog });
    });
  }

  private answerDialog(id: string, result: unknown): void {
    const pending = this.dialogs.get(id);
    if (!pending) return;
    this.dialogs.delete(id);
    this.sendServer(undefined, { type: 'host-dialog-closed', id });
    pending.resolve(result);
  }

  pendingDialogs(): number {
    return this.dialogs.size;
  }

  // ===== Folder browser (in-page file picker) =====

  /** Resolves a path relative to the projects root, refusing anything that leaves it (also through links). */
  resolveInRoot(relativePath: string): string | undefined {
    if (typeof relativePath !== 'string' || relativePath.includes('\0')) return undefined;
    const target = path.resolve(this.root, relativePath.replace(/^[/\\]+/, ''));
    if (!isInside(target, this.root)) return undefined;
    return isInside(realPathOf(target), this.realRoot) ? target : undefined;
  }

  private listDir(requestId: string, relativePath: string): ServerToUi {
    const folder = this.resolveInRoot(relativePath || '');
    const shown = folder ? path.relative(this.root, folder).replace(/\\/g, '/') : relativePath;
    if (!folder) return { type: 'list-dir-result', requestId, path: shown, entries: [], error: 'Outside the projects folder.' };
    try {
      const entries: DirEntry[] = fs.readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.name !== TRASH_FOLDER && entry.name !== '.git')
        .map((entry) => ({ name: entry.name, dir: entry.isDirectory() || (entry.isSymbolicLink() && Boolean(this.resolveInRoot(path.join(shown, entry.name))) && isDirectory(path.join(folder, entry.name))) }))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      return { type: 'list-dir-result', requestId, path: shown, entries: entries.slice(0, 2000) };
    } catch (error: any) {
      return { type: 'list-dir-result', requestId, path: shown, entries: [], error: error?.message || String(error) };
    }
  }
}

function isDirectory(target: string): boolean {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
}

/** git clone as the agent's user, without prompts; the folder is removed again when it fails. */
function runGitClone(url: string, folder: string, cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    const child = spawn('git', ['clone', '--', url, folder], agentSpawnOptions({ cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' }, stdio: ['ignore', 'pipe', 'pipe'] as Array<'ignore' | 'pipe'> }));
    child.stdout?.on('data', (chunk) => { output += chunk; });
    child.stderr?.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 10 * 60_000);
    child.on('error', (error) => { clearTimeout(timer); reject(new Error(`git could not start: ${error.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      fs.rmSync(folder, { recursive: true, force: true });
      reject(new Error(`git clone failed: ${output.trim().split('\n').slice(-3).join(' ') || `exit code ${code}`}`));
    });
  });
}
