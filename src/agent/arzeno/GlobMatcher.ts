import * as fs from 'fs';
import * as path from 'path';
import { isIgnoredDirectoryName } from '../../utils/WorkspaceFilters';

/**
 * Minimal, dependency-free glob support used by Arzeno's tools (fallback when ripgrep is unavailable).
 * Supports `**`, `*`, `?`, `{a,b}` and `[abc]` and matches against
 * forward-slash, root-relative paths.
 */
export function globToRegExp(pattern: string, caseInsensitive = process.platform === 'win32'): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let source = '';
  let braceDepth = 0;
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index];
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        const followedBySlash = normalized[index + 2] === '/';
        source += followedBySlash ? '(?:.*/)?' : '.*';
        index += followedBySlash ? 2 : 1;
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else if (char === '{') {
      braceDepth++;
      source += '(?:';
    } else if (char === '}' && braceDepth > 0) {
      braceDepth--;
      source += ')';
    } else if (char === ',' && braceDepth > 0) {
      source += '|';
    } else if (char === '[') {
      const close = normalized.indexOf(']', index + 1);
      if (close > index) {
        const body = normalized.slice(index + 1, close).replace(/^!/, '^').replace(/\\/g, '\\\\');
        source += `[${body}]`;
        index = close;
      } else {
        source += '\\[';
      }
    } else if ('.+^$()|\\/'.includes(char)) {
      source += char === '/' ? '/' : `\\${char}`;
    } else {
      source += char;
    }
  }
  return new RegExp(`^${source}$`, caseInsensitive ? 'i' : '');
}

export interface WalkOptions {
  /** Maximum number of files visited before the walk stops. */
  maxFiles?: number;
  /** Include dot-directories/ignored build folders. */
  includeIgnored?: boolean;
}

/** Recursively lists files under `root`, skipping VCS/build/dependency folders. */
export function walkFiles(root: string, options: WalkOptions = {}): string[] {
  const maxFiles = options.maxFiles ?? 50000;
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0 && files.length < maxFiles) {
    const directory = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!options.includeIgnored && isIgnoredDirectoryName(entry.name)) continue;
        stack.push(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
        if (files.length >= maxFiles) break;
      }
    }
  }
  return files;
}

/** Returns files under `searchRoot` whose path relative to `searchRoot` matches `pattern`, newest first. */
export function globFiles(searchRoot: string, pattern: string): string[] {
  const hasSlash = pattern.replace(/\\/g, '/').includes('/');
  // A bare pattern such as "*.ts" matches at any depth, like most glob tools do for basenames.
  const matcher = globToRegExp(hasSlash ? pattern : `**/${pattern}`);
  const includeIgnored = /(^|\/)(\.|node_modules|dist|out|build)/.test(pattern.replace(/\\/g, '/'));
  return walkFiles(searchRoot, { includeIgnored })
    .filter((file) => matcher.test(path.relative(searchRoot, file).replace(/\\/g, '/')))
    .map((file) => ({ file, mtime: safeMtime(file) }))
    .sort((left, right) => right.mtime - left.mtime)
    .map((entry) => entry.file);
}

function safeMtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}
