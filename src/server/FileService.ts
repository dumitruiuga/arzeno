import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isInside } from './files';

/**
 * The file API of one server: browse, read, save and change the files of a project, for the built-in editor.
 *
 * Every path is relative to a project folder and must stay in it, also through links. The server runs with more
 * rights than the agent, and the agent's shell can change the tree while a request is on its way (swap a folder for a
 * link to /data). So a path is not only checked before use: each file is opened without following a final link and,
 * on Linux, the descriptor's real location (/proc/self/fd) is checked again before a byte is read or written.
 */

export const IGNORED_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.next', '.nuxt', 'target', '__pycache__', '.venv', 'venv', '.gradle', '.idea', 'bin', 'obj', '.arzeno-trash']);
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon'
};

export interface TreeEntry { name: string; path: string; dir: boolean; size: number; mtime: number; link: boolean; ignored: boolean }

export type ReadResult =
  | { kind: 'text'; path: string; content: string; etag: string; eol: 'lf' | 'crlf'; bom: boolean; size: number; mtime: number }
  | { kind: 'image' | 'binary' | 'too-large'; path: string; etag: string; size: number; mtime: number };

export class FileError extends Error {
  constructor(readonly status: number, message: string, readonly detail?: Record<string, unknown>) {
    super(message);
  }
}

export interface FileServiceOptions {
  /** Files larger than this are not sent to the editor (download only). */
  maxEditBytes?: number;
  maxUploadBytes?: number;
  /** Hands files and folders the server creates to the agent's user. */
  ownForAgent?: (target: string) => void;
  /** Where deleted files go (a folder on the same volume). */
  trashRoot?: string;
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

export function etagOf(data: Buffer): string {
  return crypto.createHash('sha1').update(data).digest('hex');
}

export function looksBinary(data: Buffer): boolean {
  const sample = data.subarray(0, 8000);
  if (sample.includes(0)) return true;
  // Mostly invalid UTF-8 is binary; a stray byte in a text file is not.
  const decoded = sample.toString('utf8');
  const replaced = (decoded.match(/�/g) || []).length;
  return sample.length > 0 && replaced / sample.length > 0.1;
}

export class FileService {
  private readonly maxEditBytes: number;
  private readonly maxUploadBytes: number;

  constructor(private readonly options: FileServiceOptions = {}) {
    this.maxEditBytes = options.maxEditBytes ?? 20 * 1024 * 1024;
    this.maxUploadBytes = options.maxUploadBytes ?? 100 * 1024 * 1024;
  }

  uploadLimit(): number {
    return this.maxUploadBytes;
  }

  /** The absolute path of `relative` inside `projectRoot`, refusing anything that leaves it (also through links). */
  resolve(projectRoot: string, relative: string): string {
    if (typeof relative !== 'string' || relative.includes('\0') || relative.length > 4096) throw new FileError(400, 'Invalid path.');
    const root = path.resolve(projectRoot);
    const target = path.resolve(root, relative.replace(/\\/g, '/').replace(/^\/+/, ''));
    if (!isInside(target, root)) throw new FileError(403, 'That path is outside the project.');
    const realRoot = fs.realpathSync.native(root);
    let existing = target;
    while (!fs.existsSync(existing) && isInside(path.dirname(existing), root) && path.dirname(existing) !== existing) existing = path.dirname(existing);
    let real: string;
    try {
      real = path.join(fs.realpathSync.native(existing), path.relative(existing, target));
    } catch {
      real = target;
    }
    if (!isInside(real, realRoot)) throw new FileError(403, 'That path leads outside the project through a link.');
    return target;
  }

  relative(projectRoot: string, absolute: string): string {
    return path.relative(path.resolve(projectRoot), absolute).replace(/\\/g, '/');
  }

  tree(projectRoot: string, directory = ''): TreeEntry[] {
    const folder = this.resolve(projectRoot, directory);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch (error: any) {
      throw new FileError(error?.code === 'ENOENT' ? 404 : 400, error?.code === 'ENOTDIR' ? 'Not a folder.' : 'Folder not found.');
    }
    const result: TreeEntry[] = [];
    for (const entry of entries.slice(0, 5000)) {
      const absolute = path.join(folder, entry.name);
      let stat: fs.Stats | undefined;
      try { stat = fs.statSync(absolute); } catch { /* dangling link */ }
      const link = entry.isSymbolicLink();
      // A link is shown, but only as a folder when it stays inside the project.
      let dir = Boolean(stat?.isDirectory());
      if (link && dir) {
        try { this.resolve(projectRoot, this.relative(projectRoot, absolute)); } catch { dir = false; }
      }
      result.push({
        name: entry.name,
        path: this.relative(projectRoot, absolute),
        dir,
        size: stat?.size ?? 0,
        mtime: stat?.mtimeMs ?? 0,
        link,
        ignored: dir && IGNORED_DIRECTORIES.has(entry.name)
      });
    }
    return result.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  }

  read(projectRoot: string, relative: string): ReadResult {
    const target = this.resolve(projectRoot, relative);
    const shown = this.relative(projectRoot, target);
    const data = this.readVerified(projectRoot, target);
    const stat = data.stat;
    const etag = data.etag;
    const extension = path.extname(target).toLowerCase();
    if (IMAGE_TYPES[extension]) return { kind: 'image', path: shown, etag, size: stat.size, mtime: stat.mtimeMs };
    if (!data.content) return { kind: 'too-large', path: shown, etag, size: stat.size, mtime: stat.mtimeMs };
    if (looksBinary(data.content)) return { kind: 'binary', path: shown, etag, size: stat.size, mtime: stat.mtimeMs };
    let text = data.content.toString('utf8');
    const bom = text.charCodeAt(0) === 0xfeff;
    if (bom) text = text.slice(1);
    const crlf = (text.match(/\r\n/g) || []).length;
    const lf = (text.match(/\n/g) || []).length - crlf;
    // The editor works in \n; the file's own line ending comes back on save.
    return { kind: 'text', path: shown, content: text.replace(/\r\n/g, '\n'), etag, eol: crlf > lf ? 'crlf' : 'lf', bom, size: stat.size, mtime: stat.mtimeMs };
  }

  /**
   * Saves `content` (with \n line endings) when the file on disk still has `expectedEtag` (null: the file must not
   * exist yet). Otherwise 409 with the current version, so the editor can show both.
   */
  write(projectRoot: string, relative: string, content: string, options: { etag: string | null; eol?: 'lf' | 'crlf'; bom?: boolean }): { etag: string; created: boolean } {
    if (typeof content !== 'string') throw new FileError(400, 'content must be text.');
    const target = this.resolve(projectRoot, relative);
    const exists = fs.existsSync(target);
    if (exists && fs.statSync(target).isDirectory()) throw new FileError(400, 'That is a folder.');
    if (exists) {
      const current = this.readVerified(projectRoot, target);
      if (current.etag !== options.etag) {
        const disk = current.content && !looksBinary(current.content) ? current.content.toString('utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n') : undefined;
        throw new FileError(409, 'The file changed on disk since you opened it.', { etag: current.etag, content: disk });
      }
    } else if (options.etag) {
      throw new FileError(409, 'The file was deleted on disk since you opened it.', { etag: null });
    }
    const text = options.eol === 'crlf' ? content.replace(/\r?\n/g, '\r\n') : content;
    const data = Buffer.from(options.bom ? `﻿${text}` : text, 'utf8');
    if (data.length > this.maxEditBytes) throw new FileError(413, 'The file is too large to save from the editor.');
    const firstNew = exists ? undefined : fs.mkdirSync(path.dirname(target), { recursive: true });
    this.writeVerified(projectRoot, target, data, !exists);
    if (!exists) this.ownCreated(target, firstNew);
    return { etag: etagOf(data), created: !exists };
  }

  createFile(projectRoot: string, relative: string): void {
    const target = this.resolve(projectRoot, relative);
    if (fs.existsSync(target)) throw new FileError(409, 'Something with that name already exists.');
    const firstNew = fs.mkdirSync(path.dirname(target), { recursive: true });
    this.writeVerified(projectRoot, target, Buffer.alloc(0), true);
    this.ownCreated(target, firstNew);
  }

  createFolder(projectRoot: string, relative: string): void {
    const target = this.resolve(projectRoot, relative);
    if (fs.existsSync(target)) throw new FileError(409, 'Something with that name already exists.');
    const firstNew = fs.mkdirSync(target, { recursive: true });
    this.ownCreated(target, firstNew === target ? undefined : firstNew);
  }

  rename(projectRoot: string, from: string, to: string): void {
    const source = this.resolve(projectRoot, from);
    const target = this.resolve(projectRoot, to);
    if (source === path.resolve(projectRoot)) throw new FileError(400, 'The project folder itself cannot be renamed here.');
    if (!fs.existsSync(source)) throw new FileError(404, 'Not found.');
    // On a case-insensitive volume readme.md → README.md "exists" already: it is the same file, not a clash.
    const targetExists = fs.existsSync(target);
    const caseOnly = targetExists && source !== target && source.toLowerCase() === target.toLowerCase() && fs.realpathSync.native(source) === fs.realpathSync.native(target);
    if (targetExists && !caseOnly) throw new FileError(409, 'Something with that name already exists.');
    if (!caseOnly && isInside(target, source)) throw new FileError(400, 'A folder cannot move into itself.');
    const firstNew = fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(source, target);
    if (firstNew) this.ownCreated(path.dirname(target), firstNew);
  }

  /** Moves a file or folder to the trash (kept 7 days with the deleted projects), never deletes it outright. */
  remove(projectRoot: string, projectName: string, relative: string): void {
    const target = this.resolve(projectRoot, relative);
    if (target === path.resolve(projectRoot)) throw new FileError(400, 'Delete the project from the project list instead.');
    if (!fs.existsSync(target) && !isLink(target)) throw new FileError(404, 'Not found.');
    const trashRoot = this.options.trashRoot || path.join(path.dirname(path.resolve(projectRoot)), '.arzeno-trash');
    const destination = path.join(trashRoot, `${projectName}-files-${new Date().toISOString().replace(/[:.]/g, '-')}`, this.relative(projectRoot, target));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.renameSync(target, destination);
  }

  /** An open descriptor of a file for download, checked like every other access. */
  openForDownload(projectRoot: string, relative: string): { fd: number; size: number; name: string; contentType?: string } {
    const target = this.resolve(projectRoot, relative);
    const fd = this.openChecked(projectRoot, target, fs.constants.O_RDONLY);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      fs.closeSync(fd);
      throw new FileError(400, 'Not a file.');
    }
    return { fd, size: stat.size, name: path.basename(target), contentType: IMAGE_TYPES[path.extname(target).toLowerCase()] };
  }

  /** Where an upload goes; refuses existing files unless `overwrite`. */
  uploadTarget(projectRoot: string, directory: string, name: string, overwrite = false): string {
    if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\') || name === '.' || name === '..' || name.length > 255) throw new FileError(400, 'Invalid file name.');
    const target = this.resolve(projectRoot, path.posix.join(directory || '', name));
    if (!overwrite && fs.existsSync(target)) throw new FileError(409, `${name} already exists.`);
    return target;
  }

  /** Streams an upload into place (through a temporary file next to it, so a cut connection leaves nothing half-written). */
  async saveUpload(projectRoot: string, target: string, body: AsyncIterable<Buffer>): Promise<number> {
    const firstNew = fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.upload`);
    const fd = this.openChecked(projectRoot, temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
    let size = 0;
    try {
      for await (const chunk of body) {
        size += chunk.length;
        if (size > this.maxUploadBytes) throw new FileError(413, `Uploads are limited to ${Math.round(this.maxUploadBytes / 1048576)} MB.`);
        fs.writeSync(fd, chunk);
      }
      fs.closeSync(fd);
    } catch (error) {
      try { fs.closeSync(fd); } catch { /* closed */ }
      fs.rmSync(temporary, { force: true });
      throw error;
    }
    this.resolve(projectRoot, this.relative(projectRoot, target));
    fs.renameSync(temporary, target);
    this.ownCreated(target, firstNew);
    return size;
  }

  /**
   * Opens a file for writing (created, or emptied when it exists), creating its folders, for writers that stream
   * (archive extraction). Checked like every other access; whatever it creates goes to the agent's user.
   */
  openWritable(projectRoot: string, relative: string): number {
    const target = this.resolve(projectRoot, relative);
    if (fs.existsSync(target) && fs.lstatSync(target).isDirectory()) throw new FileError(409, `${relative} is a folder.`);
    const existed = fs.existsSync(target);
    const firstNew = fs.mkdirSync(path.dirname(target), { recursive: true });
    const fd = this.openChecked(projectRoot, target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC);
    if (!existed) this.ownCreated(target, firstNew);
    else if (firstNew) this.ownCreated(path.dirname(target), firstNew);
    return fd;
  }

  /** Creates a folder (and its parents) inside the project, for the agent's user. */
  ensureFolder(projectRoot: string, relative: string): void {
    const target = this.resolve(projectRoot, relative);
    if (fs.existsSync(target)) {
      if (!fs.lstatSync(target).isDirectory()) throw new FileError(409, `${relative} is a file.`);
      return;
    }
    const firstNew = fs.mkdirSync(target, { recursive: true });
    if (firstNew) this.ownCreated(target, firstNew === target ? undefined : firstNew);
  }

  /**
   * Every file under a folder (project-relative paths), never following links (a link is skipped, so a download
   * cannot pick up anything outside), leaving out folders `skip` names.
   */
  *walkFiles(projectRoot: string, relative: string, skip: (name: string) => boolean = () => false): Generator<{ path: string; size: number; mtime: Date }> {
    const start = this.resolve(projectRoot, relative);
    const stack = [start];
    while (stack.length) {
      const folder = stack.pop()!;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const absolute = path.join(folder, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!skip(entry.name)) stack.push(absolute);
        } else if (entry.isFile()) {
          const stat = fs.lstatSync(absolute);
          yield { path: this.relative(projectRoot, absolute), size: stat.size, mtime: stat.mtime };
        }
      }
    }
  }

  /** An open, checked descriptor of a file for reading (archive downloads). */
  openReadable(projectRoot: string, relative: string): number {
    return this.openChecked(projectRoot, this.resolve(projectRoot, relative), fs.constants.O_RDONLY);
  }

  // ===== Checked file access =====

  private readVerified(projectRoot: string, target: string): { content?: Buffer; etag: string; stat: fs.Stats } {
    let fd: number;
    try {
      fd = this.openChecked(projectRoot, target, fs.constants.O_RDONLY);
    } catch (error: any) {
      if (error instanceof FileError) throw error;
      throw new FileError(error?.code === 'ENOENT' ? 404 : 400, error?.code === 'ENOENT' ? 'File not found.' : error?.code === 'EISDIR' ? 'That is a folder.' : 'The file cannot be read.');
    }
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isDirectory()) throw new FileError(400, 'That is a folder.');
      if (stat.size > this.maxEditBytes) {
        // Too large for the editor: an etag from size and time is enough to notice changes.
        return { etag: `size-${stat.size}-${Math.round(stat.mtimeMs)}`, stat };
      }
      const content = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const read = fs.readSync(fd, content, offset, stat.size - offset, offset);
        if (read === 0) break;
        offset += read;
      }
      const data = content.subarray(0, offset);
      return { content: data, etag: etagOf(data), stat };
    } finally {
      fs.closeSync(fd);
    }
  }

  private writeVerified(projectRoot: string, target: string, data: Buffer, create: boolean): void {
    // In place (not through a rename): the file keeps its owner and permissions.
    const flags = fs.constants.O_WRONLY | (create ? fs.constants.O_CREAT | fs.constants.O_EXCL : 0);
    const fd = this.openChecked(projectRoot, target, flags);
    try {
      fs.ftruncateSync(fd, 0);
      let offset = 0;
      while (offset < data.length) offset += fs.writeSync(fd, data, offset, data.length - offset, offset);
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Opens without following a final link, then (Linux) asks the kernel where the descriptor really points: a path
   * swapped for a link after the check above cannot reach outside the project.
   */
  private openChecked(projectRoot: string, target: string, flags: number): number {
    const fd = fs.openSync(target, flags | O_NOFOLLOW, 0o644);
    if (process.platform === 'linux') {
      let real = '';
      try { real = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { /* /proc not mounted: the path checks remain */ }
      if (real && !isInside(real, fs.realpathSync.native(path.resolve(projectRoot)))) {
        fs.closeSync(fd);
        throw new FileError(403, 'That path leads outside the project through a link.');
      }
    }
    return fd;
  }

  private ownCreated(target: string, firstNewFolder?: string): void {
    const own = this.options.ownForAgent;
    if (!own) return;
    const chain: string[] = [];
    if (firstNewFolder) {
      for (let folder = path.dirname(target); isInside(folder, firstNewFolder); folder = path.dirname(folder)) {
        chain.unshift(folder);
        if (folder === firstNewFolder || folder === path.dirname(folder)) break;
      }
    }
    for (const item of [...chain, target]) {
      try { own(item); } catch { /* best effort */ }
    }
  }
}

function isLink(target: string): boolean {
  try { return fs.lstatSync(target).isSymbolicLink(); } catch { return false; }
}
