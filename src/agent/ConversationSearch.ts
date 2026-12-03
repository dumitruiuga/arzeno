import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { HostStorage } from '../host/HostAdapter';
import { readStoredConversations, readWorkspaceFolder, workspaceIdFor, workspacesDirectory } from '../settings';
import { Conversation, ConversationSearchHit, ProjectSummary } from '../types';

/**
 * Search over the saved conversations of every project Arzeno has worked in (~/.arzeno/workspaces), by title
 * and by message text, plus the project list used to open or delete a project's history.
 */

export interface StoredProject {
  workspaceId: string;
  path?: string;
  conversations: Conversation[];
}

/**
 * Every project with saved conversations, plus the known folders (open projects) even when they have none yet.
 * `live` replaces the stored copy of a project whose conversations are in memory (the controller on screen).
 */
export function readStoredProjects(storage: HostStorage, knownFolders: string[], live?: { workspaceId: string; path: string; conversations: Conversation[] }): StoredProject[] {
  const folders = new Map<string, string>();
  for (const folder of knownFolders) folders.set(workspaceIdFor(folder), folder);
  const ids = new Set<string>(folders.keys());
  try {
    for (const entry of fs.readdirSync(workspacesDirectory(), { withFileTypes: true })) {
      if (entry.isDirectory() && /^[0-9a-f]{16}$/.test(entry.name)) ids.add(entry.name);
    }
  } catch { /* no history yet */ }
  if (live) ids.add(live.workspaceId);
  let editorFolders: Map<string, string> | undefined;
  return [...ids].map((workspaceId) => {
    if (live?.workspaceId === workspaceId) return { workspaceId, path: live.path, conversations: live.conversations };
    let folder = folders.get(workspaceId) || readWorkspaceFolder(workspaceId);
    if (!folder) {
      // History saved before projects recorded their folder: VS Code's own list of opened folders usually has it.
      editorFolders ??= editorWorkspaceFolders();
      folder = editorFolders.get(workspaceId);
      if (folder) rememberWorkspaceFolder(workspaceId, folder);
    }
    return { workspaceId, path: folder, conversations: readStoredConversations(storage, workspaceId) };
  });
}

let editorFoldersCache: { at: number; folders: Map<string, string> } | undefined;

/**
 * workspaceIdFor() of every folder VS Code (or Insiders, VSCodium, Cursor) has opened, from their workspaceStorage
 * records. VS Code reports Windows drives in lower case, so both spellings of the drive letter are tried.
 */
export function editorWorkspaceFolders(): Map<string, string> {
  if (editorFoldersCache && Date.now() - editorFoldersCache.at < 60_000) return editorFoldersCache.folders;
  const folders = new Map<string, string>();
  const configRoot = process.platform === 'win32'
    ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  for (const editor of ['Code', 'Code - Insiders', 'VSCodium', 'Cursor']) {
    const storageRoot = path.join(configRoot, editor, 'User', 'workspaceStorage');
    let entries: string[];
    try { entries = fs.readdirSync(storageRoot); } catch { continue; }
    for (const entry of entries) {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(storageRoot, entry, 'workspace.json'), 'utf8')) as { folder?: string };
        if (!record.folder?.startsWith('file:')) continue;
        const folder = fileURLToPath(record.folder);
        const spellings = /^[a-z]:/i.test(folder) ? [folder[0].toUpperCase() + folder.slice(1), folder[0].toLowerCase() + folder.slice(1)] : [folder];
        for (const spelling of spellings) if (!folders.has(workspaceIdFor(spelling))) folders.set(workspaceIdFor(spelling), spelling);
      } catch { /* not a folder workspace */ }
    }
  }
  editorFoldersCache = { at: Date.now(), folders };
  return folders;
}

/** Records a recovered folder next to the history, so the next search does not look it up again. */
function rememberWorkspaceFolder(workspaceId: string, folder: string): void {
  try {
    fs.writeFileSync(path.join(workspacesDirectory(), workspaceId, 'workspace.json'), JSON.stringify({ path: folder }, null, 2), 'utf8');
  } catch { /* the lookup simply runs again next time */ }
}

/** Lower case without diacritics, so "conversatie" finds "conversație". */
export function foldText(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

const SNIPPET_RADIUS = 70;

function snippetAround(text: string, folded: string, word: string): string {
  const index = folded.indexOf(word);
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(text.length, index + word.length + SNIPPET_RADIUS);
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}

/**
 * Conversations whose title or messages contain every word of the query (any order, case and diacritics ignored).
 * Title matches come first, then the most recent. An empty query lists the most recent conversations.
 */
export function searchConversations(projects: StoredProject[], query: string, limit = 80): ConversationSearchHit[] {
  const words = foldText(query).split(/\s+/).filter(Boolean);
  const hits: Array<ConversationSearchHit & { rank: number }> = [];
  for (const project of projects) {
    const projectName = project.path ? path.basename(project.path) : project.workspaceId;
    for (const conversation of project.conversations) {
      const base = {
        workspaceId: project.workspaceId,
        projectName,
        projectPath: project.path,
        conversationId: conversation.id,
        title: conversation.title || 'Conversation',
        updatedAt: conversation.updatedAt || 0,
        messageCount: conversation.messages?.length || 0
      };
      if (words.length === 0) {
        if (base.messageCount > 0) hits.push({ ...base, matchIn: 'title', matches: 0, rank: 0 });
        continue;
      }
      const title = foldText(base.title);
      const messages = (conversation.messages || []).filter((message) => message.role !== 'thinking' && message.content);
      const foldedMessages = messages.map((message) => foldText(message.content));
      const everywhere = `${title}\n${foldedMessages.join('\n')}`;
      if (!words.every((word) => everywhere.includes(word))) continue;
      const titleMatch = words.every((word) => title.includes(word));
      let matches = 0;
      for (const folded of foldedMessages) if (words.some((word) => folded.includes(word))) matches++;
      // The snippet shows the message that holds the most query words.
      let best = -1;
      let bestScore = 0;
      foldedMessages.forEach((folded, index) => {
        const score = words.filter((word) => folded.includes(word)).length;
        if (score > bestScore) { best = index; bestScore = score; }
      });
      const message = best >= 0 ? messages[best] : undefined;
      const word = message ? words.find((item) => foldedMessages[best].includes(item))! : '';
      hits.push({
        ...base,
        matchIn: titleMatch ? 'title' : 'text',
        matches,
        snippet: message ? snippetAround(message.content, foldedMessages[best], word) : undefined,
        snippetRole: message?.role === 'user' ? 'user' : message ? 'agent' : undefined,
        rank: titleMatch ? 1 : 0
      });
    }
  }
  return hits
    .sort((a, b) => b.rank - a.rank || b.updatedAt - a.updatedAt)
    .slice(0, limit)
    .map(({ rank: _rank, ...hit }) => hit);
}

/** One row per project: how many conversations it has, when it was last used, whether its folder still exists. */
export function summarizeProjects(projects: StoredProject[], open: Array<{ path: string; active: boolean; working?: boolean }>): ProjectSummary[] {
  const openById = new Map(open.map((item) => [workspaceIdFor(item.path), item]));
  return projects
    .map((project) => {
      const opened = openById.get(project.workspaceId);
      return {
        workspaceId: project.workspaceId,
        name: project.path ? path.basename(project.path) : project.workspaceId,
        path: project.path,
        conversations: project.conversations.filter((conversation) => conversation.messages?.length).length,
        updatedAt: Math.max(0, ...project.conversations.map((conversation) => conversation.updatedAt || 0)),
        open: Boolean(opened),
        active: Boolean(opened?.active),
        working: Boolean(opened?.working),
        exists: project.path ? isDirectory(project.path) : false
      };
    })
    .filter((project) => project.conversations > 0 || project.open)
    .sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAt - a.updatedAt);
}

function isDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}
