import * as fs from 'fs';
import * as path from 'path';
import { isIgnoredDirectoryName } from '../../utils/WorkspaceFilters';

export interface IndexedPath {
  path: string;
  kind: 'file' | 'folder';
}

export interface IndexOptions {
  /** Stop after this many files and folders. */
  maxEntries?: number;
  maxDepth?: number;
  /** Stop after this long, whatever is left: a huge project gets a partial list, never a frozen window. */
  maxMillis?: number;
  signal?: AbortSignal;
}

/**
 * Lists a project's files and folders for @-mentions and search without blocking the app: breadth first (the
 * top levels, which matter most, come first), asynchronous (the event loop keeps serving the window between
 * directories), skipping dependency and build folders, and bounded by count and time.
 */
export async function indexWorkspace(root: string, options: IndexOptions = {}): Promise<IndexedPath[]> {
  const maxEntries = options.maxEntries ?? 1500;
  const maxDepth = options.maxDepth ?? 6;
  const deadline = Date.now() + (options.maxMillis ?? 4000);
  const found: IndexedPath[] = [];
  let level: string[] = [root];
  for (let depth = 0; depth <= maxDepth && level.length > 0; depth++) {
    const next: string[] = [];
    for (const directory of level) {
      if (options.signal?.aborted || found.length >= maxEntries || Date.now() > deadline) return found;
      let children: fs.Dirent[];
      try { children = await fs.promises.readdir(directory, { withFileTypes: true }); } catch { continue; }
      for (const entry of children) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (isIgnoredDirectoryName(entry.name)) continue;
          found.push({ path: fullPath, kind: 'folder' });
          next.push(fullPath);
        } else if (entry.isFile()) {
          found.push({ path: fullPath, kind: 'file' });
        }
        if (found.length >= maxEntries) return found;
      }
    }
    level = next;
  }
  return found;
}
