import * as vscode from 'vscode';
import * as path from 'path';
import { ActiveEditorInfo, HostAdapter, HostStorage, PickItem, PickPathsOptions, ProjectInfo } from '../host/HostAdapter';
import { ExtensionMessage, FileChange } from '../types';

/** VS Code implementation of the host: native dialogs, editors, diff view, globalState and SecretStorage. */
export class VsCodeHost implements HostAdapter {
  readonly kind = 'vscode' as const;
  readonly storage: HostStorage;
  /** Set by the chat view while it is open. */
  private sendToUi?: (message: ExtensionMessage) => void;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.storage = {
      get: <T>(key: string, defaultValue?: T) => (defaultValue === undefined ? context.globalState.get<T>(key) : context.globalState.get<T>(key, defaultValue)) as T,
      update: async (key, value) => { await context.globalState.update(key, value); },
      secrets: {
        get: async (key) => context.secrets.get(key),
        store: async (key, value) => { await context.secrets.store(key, value); },
        delete: async (key) => { await context.secrets.delete(key); }
      },
      legacyStoragePath: context.globalStorageUri.fsPath
    };
  }

  attachUi(send: ((message: ExtensionMessage) => void) | undefined): void {
    this.sendToUi = send;
  }

  workspaceRoot(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  /** In a multi-root workspace the other folders are projects the agent may read (with the user's approval). */
  listProjects(): ProjectInfo[] {
    return (vscode.workspace.workspaceFolders || []).map((folder, index) => ({ name: folder.name, path: folder.uri.fsPath, active: index === 0 }));
  }

  /** Another project's conversation opens in a new VS Code window on that folder (it starts on that conversation). */
  async openProjectConversation(projectPath: string): Promise<void> {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(projectPath), { forceNewWindow: true });
  }

  relativePath(absolutePath: string): string {
    return vscode.workspace.asRelativePath(vscode.Uri.file(absolutePath));
  }

  postMessage(message: ExtensionMessage): void {
    this.sendToUi?.(message);
  }

  isUiVisible(): boolean {
    return !!this.sendToUi;
  }

  notify(level: 'info' | 'warning' | 'error', message: string): void {
    if (level === 'error') void vscode.window.showErrorMessage(message);
    else if (level === 'warning') void vscode.window.showWarningMessage(message);
    else void vscode.window.showInformationMessage(message);
  }

  async confirm(message: string, detail: string, action: string): Promise<boolean> {
    return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
  }

  async pickPaths(options: PickPathsOptions): Promise<string[] | undefined> {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: options.files,
      canSelectFolders: options.folders,
      canSelectMany: options.many,
      title: options.title,
      openLabel: options.openLabel,
      filters: options.filters
    });
    return uris?.filter((uri) => uri.scheme === 'file').map((uri) => uri.fsPath);
  }

  async pickItems<T extends PickItem>(items: T[], options: { title: string; placeHolder?: string; canPickMany?: boolean }): Promise<T[] | undefined> {
    if (options.canPickMany) {
      return vscode.window.showQuickPick(items, { title: options.title, placeHolder: options.placeHolder, canPickMany: true, ignoreFocusOut: true });
    }
    const picked = await vscode.window.showQuickPick(items, { title: options.title, placeHolder: options.placeHolder, ignoreFocusOut: true });
    return picked ? [picked] : undefined;
  }

  inputText(title: string, prompt: string): Promise<string | undefined> {
    return Promise.resolve(vscode.window.showInputBox({ title, prompt, ignoreFocusOut: true }));
  }

  async openFile(absolutePath: string, line?: number): Promise<void> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(absolutePath));
    const position = line ? new vscode.Position(Math.min(line - 1, Math.max(0, document.lineCount - 1)), 0) : undefined;
    const editor = await vscode.window.showTextDocument(document, { preview: true, selection: position ? new vscode.Range(position, position) : undefined });
    if (position) editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
  }

  async revealFolder(absolutePath: string): Promise<void> {
    const root = this.workspaceRoot();
    const insideWorkspace = !!root && !path.relative(root, absolutePath).startsWith('..');
    if (insideWorkspace) await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(absolutePath));
    else await vscode.env.openExternal(vscode.Uri.file(absolutePath));
  }

  async showDiff(change: FileChange, absolutePath: string): Promise<void> {
    const fileName = path.basename(change.filePath);
    const language = path.extname(fileName).slice(1) || 'text';
    const oldDocument = await vscode.workspace.openTextDocument({ content: change.oldContent, language });
    const newDocument = await vscode.workspace.openTextDocument({ content: change.newContent, language });
    await vscode.commands.executeCommand('vscode.diff', oldDocument.uri, newDocument.uri, `${fileName} | original -> modified`, { preview: false });
    if (change.created) await vscode.window.showTextDocument(vscode.Uri.file(absolutePath), { preview: false, preserveFocus: true });
  }

  async findFiles(include: string, exclude: string, maxResults: number): Promise<string[]> {
    return (await vscode.workspace.findFiles(include, exclude, maxResults)).map((uri) => uri.fsPath);
  }

  openDocuments(): string[] {
    const active = vscode.window.activeTextEditor?.document.uri;
    const open = vscode.workspace.textDocuments.filter((document) => document.uri.scheme === 'file').map((document) => document.uri.fsPath);
    return active?.scheme === 'file' ? [active.fsPath, ...open.filter((file) => file !== active.fsPath)] : open;
  }

  activeEditor(): ActiveEditorInfo | undefined {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== 'file') return undefined;
    const document = editor.document;
    const visible = editor.visibleRanges[0];
    return {
      absolutePath: document.uri.fsPath,
      languageId: document.languageId,
      lineCount: document.lineCount,
      cursorLine: editor.selection.active.line,
      cursorColumn: editor.selection.active.character,
      selectionText: editor.selection.isEmpty ? '' : document.getText(editor.selection),
      selectionStartLine: editor.selection.start.line,
      selectionEndLine: editor.selection.end.line,
      visibleStartLine: visible?.start.line,
      visibleEndLine: visible?.end.line,
      getText: (startLine?: number, endLine?: number) => startLine === undefined || endLine === undefined
        ? document.getText()
        : document.getText(new vscode.Range(startLine, 0, endLine, document.lineAt(endLine).text.length))
    };
  }

  onActiveEditorChange(listener: () => void): void {
    this.context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(listener),
      vscode.window.onDidChangeTextEditorSelection(listener)
    );
  }
}
