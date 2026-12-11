import * as fs from 'fs';
import * as path from 'path';
import { BrowserWindow, dialog, ipcMain, Notification, shell } from 'electron';
import { ActiveEditorInfo, HostAdapter, HostStorage, PickItem, PickPathsOptions, ProjectInfo } from '../host/HostAdapter';
import { ExtensionMessage, FileChange } from '../types';
import { globFiles, globToRegExp } from '../agent/arzeno/GlobMatcher';
import { installUpdate, updateCapability } from './Updater';
import { diffLines } from '../webview/diff';

/** A small modal window used for free-text input on the desktop, where Electron has no native input dialog. */
let inputWindow: BrowserWindow | undefined;

function closeInputWindow(): void {
  if (inputWindow && !inputWindow.isDestroyed()) inputWindow.close();
  inputWindow = undefined;
}

/** The app's project list, owned by the main process and shared by every project's host. */
export interface DesktopProjects {
  list(): ProjectInfo[];
  add(): Promise<void>;
  switchTo(projectPath: string): Promise<void>;
  remove(projectPath: string): Promise<void>;
  openConversation(projectPath: string, workspaceId: string, conversationId: string): Promise<void>;
  deleteProject(workspaceId: string, projectPath?: string): Promise<void>;
  /** A project that is not on screen started or finished a run: the sidebar refreshes its "working" dots. */
  backgroundActivity(): void;
}

/**
 * Desktop implementation of the host: Electron dialogs and notifications, files opened in their default app.
 * Each open project has its own host and controller; only the project on screen talks to the window, the others
 * keep running in the background.
 */
export class DesktopHost implements HostAdapter {
  readonly kind = 'desktop' as const;

  constructor(
    private readonly window: BrowserWindow,
    private readonly folder: string,
    readonly storage: HostStorage,
    private readonly projects?: DesktopProjects,
    private readonly isActive: () => boolean = () => true
  ) {}

  updateCapability(): { canInstall: boolean; installHint?: string } {
    return updateCapability();
  }

  installUpdate(): Promise<string> {
    return installUpdate();
  }

  chooseWorkspaceFolder(): Promise<void> {
    return this.projects ? this.projects.add() : Promise.resolve();
  }

  listProjects(): ProjectInfo[] {
    return this.projects?.list() || [{ name: path.basename(this.folder), path: this.folder, active: true }];
  }

  switchProject(projectPath: string): Promise<void> {
    return this.projects ? this.projects.switchTo(projectPath) : Promise.resolve();
  }

  removeProject(projectPath: string): Promise<void> {
    return this.projects ? this.projects.remove(projectPath) : Promise.resolve();
  }

  openProjectConversation(projectPath: string, workspaceId: string, conversationId: string): Promise<void> {
    return this.projects ? this.projects.openConversation(projectPath, workspaceId, conversationId) : Promise.resolve();
  }

  deleteProject(workspaceId: string, projectPath?: string): Promise<void> {
    return this.projects ? this.projects.deleteProject(workspaceId, projectPath) : Promise.resolve();
  }

  workspaceRoot(): string | undefined {
    return this.folder;
  }

  relativePath(absolutePath: string): string {
    const relative = path.relative(this.folder, absolutePath);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.replace(/\\/g, '/') : absolutePath;
  }

  postMessage(message: ExtensionMessage): void {
    if (this.window.isDestroyed()) return;
    if (this.isActive()) {
      this.window.webContents.send('host-message', message);
    } else if (message.type === 'agent-status' || message.type === 'conversation-work') {
      this.projects?.backgroundActivity();
    }
  }

  /** Only the project on screen shows approval cards; a background project asks with a dialog instead. */
  isUiVisible(): boolean {
    return !this.window.isDestroyed() && this.isActive();
  }

  notify(level: 'info' | 'warning' | 'error', message: string): void {
    // A system notification when the window is in the background; the chat already shows the details.
    if (Notification.isSupported() && !this.window.isFocused()) {
      new Notification({ title: level === 'error' ? 'Arzeno: error' : 'Arzeno', body: message.replace(/^Arzeno:\s*/, '') }).show();
    } else if (level === 'error') {
      void dialog.showMessageBox(this.window, { type: 'error', message: 'Arzeno', detail: message.replace(/^Arzeno:\s*/, '') });
    }
  }

  async confirm(message: string, detail: string, action: string): Promise<boolean> {
    const result = await dialog.showMessageBox(this.window, { type: 'warning', message, detail, buttons: [action, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true });
    return result.response === 0;
  }

  async pickPaths(options: PickPathsOptions): Promise<string[] | undefined> {
    const properties: Array<'openFile' | 'openDirectory' | 'multiSelections'> = [];
    if (options.files) properties.push('openFile');
    if (options.folders) properties.push('openDirectory');
    if (options.many) properties.push('multiSelections');
    const result = await dialog.showOpenDialog(this.window, {
      title: options.title,
      buttonLabel: options.openLabel,
      defaultPath: this.folder,
      properties,
      filters: options.filters ? Object.entries(options.filters).map(([name, extensions]) => ({ name, extensions })) : undefined
    });
    return result.canceled ? undefined : result.filePaths;
  }

  /** Electron has no quick pick: a short list becomes dialog buttons (the chat UI covers the long cases). */
  async pickItems<T extends PickItem>(items: T[], options: { title: string; placeHolder?: string; canPickMany?: boolean }): Promise<T[] | undefined> {
    const shown = items.slice(0, 6);
    const result = await dialog.showMessageBox(this.window, {
      type: 'question',
      message: options.title,
      detail: [options.placeHolder, ...shown.map((item) => item.description ? `${item.label}: ${item.description}` : '')].filter(Boolean).join('\n'),
      buttons: [...shown.map((item) => item.label), 'Cancel'],
      cancelId: shown.length,
      noLink: true
    });
    return result.response < shown.length ? [shown[result.response]] : undefined;
  }

  async inputText(title: string, prompt: string): Promise<string | undefined> {
    // Electron has no native text-input dialog: open a small modal window that posts the answer back via IPC.
    const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const safeTitle = escape(title);
    const safePrompt = escape(prompt);
    return new Promise((resolve) => {
      const channel = `desktop-input-answer-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      closeInputWindow();
      inputWindow = new BrowserWindow({
        width: 460,
        height: 220,
        parent: this.window,
        modal: true,
        show: false,
        autoHideMenuBar: true,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, 'preload.js') }
      });
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${safeTitle}</title>
<style>
body { margin: 0; font: 14px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #151517; color: #e6e6e9; }
header { padding: 14px 18px; border-bottom: 1px solid #2a2a2e; font-weight: 600; }
main { padding: 24px 28px; display: flex; flex-direction: column; gap: 14px; }
label { font-size: 12px; color: #8a8a93; margin-bottom: 4px; }
input { width: 100%; padding: 8px 10px; border: 1px solid #3a3a3f; border-radius: 6px; background: #0f0f11; color: #e6e6e9; box-sizing: border-box; font-size: 14px; }
input:focus { outline: none; border-color: #4a90d9; }
footer { padding: 12px 28px; border-top: 1px solid #2a2a2e; display: flex; justify-content: flex-end; gap: 10px; }
button { padding: 8px 16px; border: 1px solid #3a3a3f; border-radius: 6px; background: #2a2a2e; color: #e6e6e9; cursor: pointer; font-size: 14px; }
button:hover { background: #3a3a3f; }
button.primary { background: #4a90d9; border-color: #4a90d9; }
button.primary:hover { background: #3a7bc8; }
button.cancel { color: #8a8a93; }
button.cancel:hover { background: #252528; }
</style></head><body>
<header>${safeTitle}</header>
<main><label>${safePrompt}</label><input id="answer" autofocus></main>
<footer><button class="cancel" id="cancel">Cancel</button><button class="primary" id="ok">OK</button></footer>
<script>
const answer = document.getElementById('answer');
const ok = document.getElementById('ok');
const cancel = document.getElementById('cancel');
const channel = ${JSON.stringify(channel)};
const send = (value: string | null) => { window.postMessage({ type: 'desktop-input-answer', channel, value }, '*'); };
ok.addEventListener('click', () => send(answer.value));
cancel.addEventListener('click', () => send(null));
answer.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(answer.value); if (e.key === 'Escape') send(null); });
</script>
</body></html>`;
      inputWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      inputWindow.show();

      const handler = (_event: Electron.IpcMainEvent, message: any) => {
        if (message?.channel === channel) {
          ipcMain.removeListener(channel, handler);
          closeInputWindow();
          resolve(message.value === null ? undefined : message.value);
        }
      };
      ipcMain.on(channel, handler);
      inputWindow.on('closed', () => {
        ipcMain.removeListener(channel, handler);
        inputWindow = undefined;
        resolve(undefined);
      });
    });
  }

  async openFile(absolutePath: string): Promise<void> {
    const error = await shell.openPath(absolutePath);
    if (error) throw new Error(error);
  }

  async revealFolder(absolutePath: string): Promise<void> {
    const error = await shell.openPath(absolutePath);
    if (error) throw new Error(error);
  }

  /** Opens a window with the change as a unified diff, computed with the same algorithm as the chat UI. */
  async showDiff(change: FileChange): Promise<void> {
    const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const rows = diffLines(change.oldContent, change.newContent).map((line) => {
      const sign = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';
      const number = line.type === 'del' ? line.oldNo : line.newNo;
      return `<div class="row ${line.type}"><span class="no">${number ?? ''}</span><span class="sign">${sign}</span><code>${escape(line.text) || ' '}</code></div>`;
    }).join('');
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escape(change.filePath)}</title>
<style>
:root { color-scheme: light dark; --bg: #fbfbfc; --text: #1c1c21; --muted: #8a8a93; --add: rgb(29 138 88 / 13%); --del: rgb(211 63 71 / 12%); --green: #1d8a58; --red: #d33f47; }
@media (prefers-color-scheme: dark) { :root { --bg: #151517; --text: #e6e6e9; --muted: #77777f; --add: rgb(66 184 131 / 15%); --del: rgb(240 106 112 / 15%); --green: #42b883; --red: #f06a70; } }
body { margin: 0; background: var(--bg); color: var(--text); font: 12.5px/1.55 "Cascadia Code", Consolas, Menlo, monospace; }
header { position: sticky; top: 0; padding: 10px 14px; background: var(--bg); border-bottom: 1px solid color-mix(in srgb, var(--text) 12%, transparent); font-family: system-ui, sans-serif; font-weight: 600; }
.row { display: flex; } .row code { flex: 1; white-space: pre-wrap; overflow-wrap: anywhere; padding-right: 12px; }
.no { flex: 0 0 48px; padding-right: 10px; text-align: right; color: var(--muted); user-select: none; } .sign { flex: 0 0 16px; color: var(--muted); user-select: none; }
.add { background: var(--add); } .add .sign, .add .no { color: var(--green); } .del { background: var(--del); } .del .sign, .del .no { color: var(--red); }
</style></head><body><header>${escape(change.filePath)}</header>${rows}</body></html>`;
    const diffWindow = new BrowserWindow({ width: 900, height: 700, title: `${change.filePath} · Arzeno`, parent: this.window, autoHideMenuBar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    await diffWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  }

  async findFiles(include: string, exclude: string, maxResults: number): Promise<string[]> {
    const excludeMatcher = exclude ? globToRegExp(exclude) : undefined;
    return globFiles(this.folder, include)
      .filter((file) => {
        const relative = path.relative(this.folder, file).replace(/\\/g, '/');
        return !(excludeMatcher && excludeMatcher.test(relative));
      })
      .slice(0, maxResults)
      .filter((file) => fs.existsSync(file));
  }

  openDocuments(): string[] {
    return [];
  }

  activeEditor(): ActiveEditorInfo | undefined {
    return undefined;
  }

  onActiveEditorChange(): void {
    // The desktop app has no editor.
  }
}
