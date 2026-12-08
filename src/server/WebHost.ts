import * as fs from 'fs';
import * as path from 'path';
import { ActiveEditorInfo, HostAdapter, HostStorage, PickItem, PickPathsOptions, ProjectInfo } from '../host/HostAdapter';
import { ExtensionMessage, FileChange } from '../types';
import { globFiles } from '../agent/arzeno/GlobMatcher';
import type { ProjectHub } from './ProjectHub';
import type { EditorState } from './protocol';

const LANGUAGES: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript',
  '.json': 'json', '.md': 'markdown', '.css': 'css', '.scss': 'scss', '.less': 'less', '.html': 'html', '.vue': 'vue', '.py': 'python',
  '.rs': 'rust', '.go': 'go', '.java': 'java', '.kt': 'kotlin', '.cs': 'csharp', '.cpp': 'cpp', '.cc': 'cpp', '.c': 'c', '.h': 'c',
  '.php': 'php', '.rb': 'ruby', '.sh': 'shellscript', '.ps1': 'powershell', '.sql': 'sql', '.xml': 'xml', '.yml': 'yaml', '.yaml': 'yaml',
  '.toml': 'toml', '.swift': 'swift', '.dart': 'dart'
};

/**
 * The self-hosted server's host for one project: the chat UI is a browser tab (or several, or none) connected over
 * WebSocket, and Electron's dialogs become dialogs in that page. Every project has its own host and controller,
 * as in the desktop app; the hub owns the tabs and the project list.
 */
export class WebHost implements HostAdapter {
  readonly kind = 'web' as const;
  private editorState: EditorState = { open: [] };
  private readonly editorListeners: Array<() => void> = [];

  constructor(
    private readonly hub: ProjectHub,
    readonly projectName: string,
    private readonly folder: string,
    readonly storage: HostStorage
  ) {}

  workspaceRoot(): string | undefined {
    return this.folder;
  }

  auditLogFile(): string | undefined {
    return this.hub.auditFile();
  }

  auditActor(): string | undefined {
    return this.hub.auditActor();
  }

  reservedPorts(): number[] {
    const port = this.hub.serverPort();
    return port ? [port] : [];
  }

  relativePath(absolutePath: string): string {
    const relative = path.relative(this.folder, absolutePath);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.replace(/\\/g, '/') : absolutePath;
  }

  postMessage(message: ExtensionMessage): void {
    if (this.hub.hasClients(this.projectName)) this.hub.postChat(this.projectName, message);
    else if (message.type === 'agent-status' || message.type === 'conversation-work') this.hub.backgroundActivity();
  }

  /** A tab shows this project: approvals, questions and plans appear as cards in its chat. */
  isUiVisible(): boolean {
    return this.hub.hasClients(this.projectName);
  }

  notify(level: 'info' | 'warning' | 'error', message: string): void {
    this.hub.toast(level, message);
  }

  async confirm(message: string, detail: string, action: string): Promise<boolean> {
    return (await this.hub.dialog(this.projectName, { kind: 'confirm', message, detail, action })) === true;
  }

  /** The in-page picker browses the projects root only; every path it returns is checked again here. */
  async pickPaths(options: PickPathsOptions): Promise<string[] | undefined> {
    const result = await this.hub.dialog(this.projectName, {
      kind: 'pick-paths',
      title: options.title,
      files: options.files,
      folders: options.folders,
      many: options.many,
      openLabel: options.openLabel,
      start: this.projectName
    });
    if (!Array.isArray(result) || result.length === 0) return undefined;
    const paths = result
      .filter((item): item is string => typeof item === 'string')
      .map((item) => this.hub.resolveInRoot(item))
      .filter((item): item is string => Boolean(item) && fs.existsSync(item!));
    return paths.length > 0 ? (options.many ? paths : paths.slice(0, 1)) : undefined;
  }

  async pickItems<T extends PickItem>(items: T[], options: { title: string; placeHolder?: string; canPickMany?: boolean }): Promise<T[] | undefined> {
    const result = await this.hub.dialog(this.projectName, {
      kind: 'pick-items',
      title: options.title,
      placeHolder: options.placeHolder,
      canPickMany: Boolean(options.canPickMany),
      items: items.map(({ label, description, detail }) => ({ label, description, detail }))
    });
    if (!Array.isArray(result)) return undefined;
    const picked = result.filter((index): index is number => Number.isInteger(index) && index >= 0 && index < items.length).map((index) => items[index]);
    return picked.length > 0 ? (options.canPickMany ? picked : picked.slice(0, 1)) : undefined;
  }

  async inputText(title: string, prompt: string): Promise<string | undefined> {
    const result = await this.hub.dialog(this.projectName, { kind: 'input-text', title, prompt });
    return typeof result === 'string' ? result : undefined;
  }

  /** Opens the file in the built-in editor of the tabs on this project (another project's file: that project). */
  async openFile(absolutePath: string, line?: number): Promise<void> {
    const inside = this.insideProject(absolutePath);
    if (inside !== undefined) {
      this.hub.sendServer(this.projectName, { type: 'open-file', path: inside, line });
      return;
    }
    const relative = path.relative(this.hub.root, path.resolve(absolutePath)).replace(/\\/g, '/');
    const [project, ...rest] = relative.split('/');
    if (project && !relative.startsWith('..') && this.hub.projectPath(project) && rest.length) {
      this.hub.sendServer(this.projectName, { type: 'navigate', project, file: rest.join('/'), line });
      return;
    }
    this.hub.toast('info', `${this.displayPath(absolutePath)} is outside the projects folder, so it cannot be opened here.`, this.projectName);
  }

  async revealFolder(absolutePath: string): Promise<void> {
    const inside = this.insideProject(absolutePath);
    if (inside !== undefined) this.hub.sendServer(this.projectName, { type: 'reveal', path: inside });
    else this.hub.toast('info', `${this.displayPath(absolutePath)} is outside this project.`, this.projectName);
  }

  /** The tabs report what the editor shows; the agent then sees the active file and selection as in VS Code. */
  setEditorState(state: EditorState): void {
    const open = Array.isArray(state?.open) ? state.open.filter((item) => typeof item === 'string').slice(0, 50) : [];
    const active = state?.active && typeof state.active.path === 'string' ? state.active : undefined;
    this.editorState = { open, active };
    for (const listener of this.editorListeners) listener();
  }

  async showDiff(change: FileChange): Promise<void> {
    this.hub.sendServer(this.projectName, { type: 'show-diff', change });
  }

  async findFiles(include: string, _exclude: string, maxResults: number): Promise<string[]> {
    return globFiles(this.folder, include).slice(0, maxResults).filter((file) => fs.existsSync(file));
  }

  openDocuments(): string[] {
    return this.editorState.open.map((item) => path.join(this.folder, item)).filter((item) => this.insideProject(item) !== undefined);
  }

  activeEditor(): ActiveEditorInfo | undefined {
    const active = this.editorState.active;
    if (!active) return undefined;
    const absolutePath = path.join(this.folder, active.path);
    if (this.insideProject(absolutePath) === undefined) return undefined;
    let lines: string[];
    try {
      const stat = fs.statSync(absolutePath);
      if (!stat.isFile() || stat.size > 5 * 1024 * 1024) return undefined;
      lines = fs.readFileSync(absolutePath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    } catch {
      return undefined;
    }
    return {
      absolutePath,
      languageId: LANGUAGES[path.extname(absolutePath).toLowerCase()] || 'plaintext',
      lineCount: lines.length,
      cursorLine: Math.max(0, active.line - 1),
      cursorColumn: Math.max(0, active.column - 1),
      selectionText: String(active.selection || '').slice(0, 100_000),
      selectionStartLine: Math.max(0, active.selectionStartLine - 1),
      selectionEndLine: Math.max(0, active.selectionEndLine - 1),
      visibleStartLine: active.visibleStartLine !== undefined ? Math.max(0, active.visibleStartLine - 1) : undefined,
      visibleEndLine: active.visibleEndLine !== undefined ? Math.max(0, active.visibleEndLine - 1) : undefined,
      getText: (startLine?: number, endLine?: number) => (startLine === undefined ? lines : lines.slice(startLine, (endLine ?? lines.length - 1) + 1)).join('\n')
    };
  }

  onActiveEditorChange(listener: () => void): void {
    this.editorListeners.push(listener);
  }

  /** Project-relative path of a file inside this project, or undefined. */
  private insideProject(absolutePath: string): string | undefined {
    const relative = path.relative(this.folder, path.resolve(absolutePath));
    if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
    return relative.replace(/\\/g, '/');
  }

  async chooseWorkspaceFolder(): Promise<void> {
    this.hub.sendServer(this.projectName, { type: 'new-project' });
  }

  listProjects(): ProjectInfo[] {
    return this.hub.listProjects(this.projectName);
  }

  async switchProject(projectPath: string): Promise<void> {
    const name = this.hub.projectNameOf(projectPath);
    if (name) this.hub.sendServer(this.projectName, { type: 'navigate', project: name });
  }

  /** "Remove" in the sidebar hides the project there; the folder stays (delete it from the project list). */
  async removeProject(projectPath: string): Promise<void> {
    const name = this.hub.projectNameOf(projectPath);
    if (!name || name === this.projectName) return;
    await this.hub.setHidden(name, true);
    this.hub.refreshProjectLists();
  }

  async openProjectConversation(projectPath: string, _workspaceId: string, conversationId: string): Promise<void> {
    const name = this.hub.projectNameOf(projectPath);
    if (!name) {
      this.notify('warning', 'That project folder no longer exists.');
      return;
    }
    // A project that is already running shows the conversation itself; a new one starts on it (stored as active).
    this.hub.existingController(name)?.openConversation(conversationId);
    await this.hub.setHidden(name, false);
    if (name !== this.projectName) this.hub.sendServer(this.projectName, { type: 'navigate', project: name });
  }

  deleteProject(workspaceId: string, projectPath?: string): Promise<void> {
    return this.hub.deleteHistory(workspaceId, projectPath);
  }

  private displayPath(absolutePath: string): string {
    return path.relative(this.hub.root, absolutePath).replace(/\\/g, '/') || absolutePath;
  }
}
