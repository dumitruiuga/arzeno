import * as path from 'path';
import * as fs from 'fs';
import { ExtensionMessage, PromptAttachment, WorkspaceFileEntry } from '../../types';
import { HostAdapter } from '../../host/HostAdapter';
import { log } from '../../utils/Logger';
import { isIgnoredDirectoryName, isIgnoredWorkspacePath } from '../../utils/WorkspaceFilters';
import { readAttachment, readAttachmentFile } from '../attachments/DocumentReader';
import { getBrowser } from '../browser/BrowserSession';
import { indexWorkspace } from '../arzeno/WorkspaceIndex';

type Post = (message: ExtensionMessage) => void;

export async function pickFiles(host: HostAdapter, postMessage: Post): Promise<void> {
  const files = await host.pickPaths({ files: true, folders: false, many: true, title: 'Attach files', openLabel: 'Attach files' });
  if (!files) return;
  const attachments = await Promise.all(files.slice(0, 10).map((file) => readAttachmentFile(file, host.relativePath(file))));
  postMessage({ type: 'attachments', attachments });
}

/**
 * The user points at an element in the agent's browser window; it arrives in the chat as a reference (selector,
 * text, HTML, styles) plus a screenshot of it.
 */
export async function pickBrowserElement(postMessage: Post): Promise<void> {
  const browser = getBrowser();
  try {
    postMessage({ type: 'browser-pick-state', state: 'waiting' });
    const url = await browser.activeUrl();
    if (!/^(https?|file):/i.test(url)) {
      postMessage({ type: 'browser-pick-state', state: 'error', message: 'The browser window is open: go to the page you want, then press "Pick element" again.' });
      return;
    }
    const picked = await browser.pickElement();
    if (!picked) {
      postMessage({ type: 'browser-pick-state', state: 'cancelled' });
      return;
    }
    let host = picked.url;
    try { host = new URL(picked.url).host || picked.url; } catch { /* keep the URL */ }
    const label = `<${picked.tag}${picked.attributes.id ? `#${picked.attributes.id}` : ''}> · ${host}`;
    const attributes = Object.entries(picked.attributes).map(([name, value]) => `${name}="${value}"`).join(' ');
    const content = [
      'Element the user picked in the browser:',
      `Page: ${picked.title || '(untitled)'} — ${picked.url}`,
      `Selector: ${picked.selector}`,
      `Tag: ${picked.tag}${attributes ? ` (${attributes})` : ''}`,
      picked.text ? `Text: "${picked.text}"` : '',
      `Box: ${Math.round(picked.rect.width)}×${Math.round(picked.rect.height)} at (${Math.round(picked.rect.x)}, ${Math.round(picked.rect.y)})`,
      `Computed style: ${Object.entries(picked.style).map(([name, value]) => `${name}: ${value}`).join('; ')}`,
      'HTML:',
      picked.html,
      '(The browser tool can act on it with selector=<the selector above>.)'
    ].filter(Boolean).join('\n');
    const attachments: PromptAttachment[] = [{ path: label, kind: 'element', content }];
    if (picked.screenshot) attachments.push({ path: `#element-${Date.now().toString(36)}`, kind: 'image', content: picked.screenshot });
    postMessage({ type: 'attachments', attachments });
    postMessage({ type: 'browser-pick-state', state: 'done' });
  } catch (error: any) {
    postMessage({ type: 'browser-pick-state', state: 'error', message: error?.message || String(error) });
  }
}

/** Files dropped on the chat arrive as bytes (the UI cannot see their paths); documents are converted to text here. */
export async function attachDroppedFiles(postMessage: Post, files: Array<{ name: string; data: string }>): Promise<void> {
  const attachments = await Promise.all((files || []).slice(0, 10).map((file) => readAttachment(file.name, Buffer.from(file.data, 'base64'))));
  if (attachments.length > 0) postMessage({ type: 'attachments', attachments });
}

export async function pickFolder(host: HostAdapter, postMessage: Post): Promise<void> {
  const [folder] = await host.pickPaths({ files: false, folders: true, many: false, title: 'Attach folder', openLabel: 'Attach folder' }) || [];
  if (!folder) return;
  const entries: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || entries.length >= 200) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entries.length >= 200) return;
      if (entry.isDirectory() && isIgnoredDirectoryName(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      entries.push(path.relative(folder, fullPath) + (entry.isDirectory() ? '/' : ''));
      if (entry.isDirectory()) walk(fullPath, depth + 1);
    }
  };
  try { walk(folder, 0); } catch { /* folder may no longer be available */ }
  postMessage({ type: 'attachments', attachments: [{ path: host.relativePath(folder), kind: 'folder', content: entries.join('\n') }] });
}

/** Files and folders offered by @-mentions and the workspace search. */
export class WorkspaceFileIndex {
  constructor(private readonly host: HostAdapter, private readonly postMessage: Post) {}

  private workspaceFilesRun: Promise<void> | undefined;
  private workspaceFilesCache: { at: number; root: string | undefined; entries: WorkspaceFileEntry[] } | undefined;

  /** One index at a time: the window asks again on every reload and while typing, and a second walk must not start on top of the first. */
  sendWorkspaceFiles(): Promise<void> {
    // The @ picker asks again on every keystroke: a list built in the last few seconds is sent as it is.
    const cached = this.workspaceFilesCache;
    if (cached && Date.now() - cached.at < 8000 && cached.root === this.host.workspaceRoot()) {
      this.postMessage({ type: 'workspace-files', entries: cached.entries });
      return Promise.resolve();
    }
    this.workspaceFilesRun ??= this.indexAndSendWorkspaceFiles().finally(() => { this.workspaceFilesRun = undefined; });
    return this.workspaceFilesRun;
  }

  private async indexAndSendWorkspaceFiles(): Promise<void> {
    const paths = new Set<string>();
    const addPath = (absolutePath: string, kind: 'file' | 'folder', root?: string) => {
      const relativePath = (root ? path.relative(root, absolutePath) : this.host.relativePath(absolutePath)).replace(/\\/g, '/');
      if (relativePath && relativePath !== '.' && !relativePath.startsWith('../') && !path.isAbsolute(relativePath) && !isIgnoredWorkspacePath(relativePath)) {
        paths.add(`${kind}:|${relativePath}`);
      }
    };
    // Asynchronous and bounded: a project with hundreds of thousands of files must not freeze the app.
    const walk = async (directory: string, root: string) => {
      for (const entry of await indexWorkspace(directory)) addPath(entry.path, entry.kind, root);
    };
    const workspaceRoot = this.host.workspaceRoot();
    if (workspaceRoot) await walk(workspaceRoot, workspaceRoot);

    if (paths.size === 0) {
      // No folder open: offer the open documents and the project around the active one.
      const openDocuments = this.host.openDocuments();
      for (const file of openDocuments) addPath(file, 'file');
      if (openDocuments[0]) {
        let directory = path.dirname(openDocuments[0]);
        while (directory !== path.dirname(directory)) {
          if (fs.existsSync(path.join(directory, 'package.json')) || fs.existsSync(path.join(directory, '.git'))) {
            await walk(directory, directory);
            break;
          }
          directory = path.dirname(directory);
        }
      }
    }

    try {
      // VS Code has its own fast, native file search; the other hosts were indexed above.
      if (this.host.kind === 'vscode') for (const file of await this.host.findFiles('**/*', '**/{.git,node_modules,out,.arzeno}/**', 1500)) addPath(file, 'file');
    } catch (error: any) {
      log(`Could not index workspace files: ${error?.message || error}`);
    }

    const entryMap = new Map<string, WorkspaceFileEntry>();
    for (const encodedPath of paths) {
      const separator = encodedPath.indexOf(':|');
      const kind = separator > 0 ? encodedPath.slice(0, separator) as 'file' | 'folder' : 'file';
      const filePath = separator > 0 ? encodedPath.slice(separator + 2) : encodedPath;
      entryMap.set(filePath, { path: filePath, kind });
      let parent = path.posix.dirname(filePath);
      while (parent !== '.' && parent !== '/') {
        if (!entryMap.has(parent)) entryMap.set(parent, { path: parent, kind: 'folder' });
        parent = path.posix.dirname(parent);
      }
    }
    const entries = Array.from(entryMap.values()).sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || a.path.localeCompare(b.path));
    this.workspaceFilesCache = { at: Date.now(), root: this.host.workspaceRoot(), entries };
    this.postMessage({ type: 'workspace-files', entries });
  }
}
