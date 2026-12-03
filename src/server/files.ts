import * as fs from 'fs';
import * as path from 'path';

/** Small helpers for the server's own files: private permissions and atomic writes. */

export function ensurePrivateDir(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(directory, 0o700); } catch { /* not supported (Windows) */ }
}

export function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Writes through a temporary file and a rename, so a crash never leaves half a file; readable by the owner only. */
export function writePrivateFile(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  try { fs.chmodSync(temporary, 0o600); } catch { /* not supported (Windows) */ }
  fs.renameSync(temporary, filePath);
}

export function writeJsonFile(filePath: string, value: unknown): void {
  writePrivateFile(filePath, JSON.stringify(value, null, 2));
}

export function isInside(candidate: string, base: string): boolean {
  const relative = path.relative(base, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Real location of a path that may not exist yet (deepest existing ancestor resolved on disk, plus the rest). */
export function realPathOf(target: string): string {
  let existing = target;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  try {
    return path.join(fs.realpathSync.native(existing), path.relative(existing, target));
  } catch {
    return target;
  }
}
