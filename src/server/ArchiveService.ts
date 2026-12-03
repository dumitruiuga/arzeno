import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { once } from 'events';
import { Writable } from 'stream';
import { Unzip, UnzipInflate, Zip, ZipDeflate } from 'fflate';
import { FileError, FileService } from './FileService';

/**
 * Projects and folders as archives: a folder downloads as a .zip, and a .zip, .tar.gz or .tar extracts into a
 * project. The server runs with more rights than the agent, so extraction trusts nothing in the archive: every entry
 * name is cleaned (no absolute paths, drive letters or "..", no __MACOSX), links in the archive are never created
 * (a tar link is skipped; a zip link is just a small file), each file is written through the same checked writer as
 * the editor, and the total size and number of files are limited (no "zip bomb" fills the disk).
 */

export interface ExtractLimits {
  maxBytes: number;
  maxEntries: number;
}

export const DEFAULT_EXTRACT_LIMITS: ExtractLimits = { maxBytes: 2 * 1024 * 1024 * 1024, maxEntries: 100_000 };

/** Left out of a download unless the user asks for everything: dependencies and build output. */
export const DOWNLOAD_SKIP = new Set(['node_modules', 'dist', 'out', 'build', '.next', '.nuxt', 'target', '__pycache__', '.venv', 'venv', '.gradle', 'bin', 'obj', '.arzeno-trash']);

const READ_CHUNK = 256 * 1024;

/** A clean relative path for an archive entry, or undefined when it must be skipped. */
export function safeEntryPath(name: string): string | undefined {
  const parts = String(name || '').replace(/\\/g, '/').split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..' || part.includes('\0'))) return undefined;
  if (parts.length && /^[a-zA-Z]:$/.test(parts[0])) parts.shift();
  if (!parts.length || parts[0] === '__MACOSX') return undefined;
  return parts.join('/');
}

export type ArchiveFormat = 'zip' | 'tar.gz' | 'tar';

export function detectFormat(head: Buffer): ArchiveFormat | undefined {
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5) && (head[3] === 4 || head[3] === 6)) return 'zip';
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return 'tar.gz';
  if (head.length >= 262 && head.subarray(257, 262).toString('latin1') === 'ustar') return 'tar';
  return undefined;
}

/** Name of the folder an archive extracts into: "site.tar.gz" gives "site". */
export function archiveBaseName(file: string): string {
  return path.basename(file).replace(/\.(zip|tgz|tar\.gz|tar)$/i, '') || 'archive';
}

export class ArchiveService {
  constructor(private readonly files: FileService, private readonly limits: ExtractLimits = DEFAULT_EXTRACT_LIMITS) {}

  // ===== Download =====

  /** Streams a folder of the project as a zip (its name as the top folder), respecting back-pressure. */
  async zipFolder(projectRoot: string, relative: string, out: Writable, options: { all?: boolean } = {}): Promise<number> {
    const folder = this.files.resolve(projectRoot, relative);
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new FileError(404, 'Folder not found.');
    const top = relative ? path.basename(folder) : path.basename(path.resolve(projectRoot));
    let failure: Error | undefined;
    const zip = new Zip((error, chunk, final) => {
      if (error) { failure = error; return; }
      out.write(Buffer.from(chunk));
      if (final) out.end();
    });
    let count = 0;
    const buffer = Buffer.alloc(READ_CHUNK);
    const skip = options.all ? () => false : (name: string) => DOWNLOAD_SKIP.has(name);
    for (const file of this.files.walkFiles(projectRoot, relative, skip)) {
      if (failure) throw failure;
      const inside = path.relative(folder, path.join(path.resolve(projectRoot), file.path)).replace(/\\/g, '/');
      const entry = new ZipDeflate(`${top}/${inside}`, { level: 6 });
      entry.mtime = file.mtime;
      zip.add(entry);
      let fd: number | undefined;
      try {
        fd = this.files.openReadable(projectRoot, file.path);
        let position = 0;
        for (;;) {
          const read = fs.readSync(fd, buffer, 0, READ_CHUNK, position);
          position += read;
          const last = read < READ_CHUNK;
          entry.push(new Uint8Array(buffer.subarray(0, read)), last);
          if ((out as any).writableNeedDrain) await once(out, 'drain');
          if (last) break;
        }
      } catch {
        // A file that vanished or cannot be read: closed empty, the download goes on.
        try { entry.push(new Uint8Array(0), true); } catch { /* already ended */ }
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
      count++;
    }
    zip.end();
    if (failure) throw failure;
    return count;
  }

  // ===== Extraction =====

  /**
   * Extracts an archive file (already on the server) into a folder of the project. Returns how many files and
   * bytes were written. On a limit or a broken archive it throws; the caller removes the half-made folder.
   */
  async extract(archivePath: string, projectRoot: string, destination: string): Promise<{ files: number; bytes: number }> {
    const head = Buffer.alloc(512);
    const headFd = fs.openSync(archivePath, 'r');
    const headLength = fs.readSync(headFd, head, 0, 512, 0);
    fs.closeSync(headFd);
    const format = detectFormat(head.subarray(0, headLength));
    if (!format) throw new FileError(415, 'Not a .zip, .tar.gz or .tar archive.');
    this.files.ensureFolder(projectRoot, destination);
    const counters = { files: 0, bytes: 0 };
    const join = (name: string) => (destination ? `${destination}/${name}` : name);
    const account = (bytes: number) => {
      counters.bytes += bytes;
      if (counters.bytes > this.limits.maxBytes) throw new FileError(413, `The archive unpacks to more than ${Math.round(this.limits.maxBytes / 1048576)} MB.`);
    };
    const nextFile = () => {
      counters.files++;
      if (counters.files > this.limits.maxEntries) throw new FileError(413, `The archive has more than ${this.limits.maxEntries} files.`);
    };
    if (format === 'zip') await this.extractZip(archivePath, projectRoot, join, nextFile, account);
    else await this.extractTar(archivePath, format === 'tar.gz', projectRoot, join, nextFile, account);
    return counters;
  }

  private async extractZip(archivePath: string, projectRoot: string, join: (name: string) => string, nextFile: () => void, account: (bytes: number) => void): Promise<void> {
    let failure: unknown;
    let open: { fd: number } | undefined;
    const unzip = new Unzip((file) => {
      if (failure) return;
      const name = safeEntryPath(file.name);
      if (!name) return;
      try {
        if (file.name.endsWith('/')) {
          this.files.ensureFolder(projectRoot, join(name));
          return;
        }
        nextFile();
        const fd = this.files.openWritable(projectRoot, join(name));
        open = { fd };
        file.ondata = (error, data, final) => {
          if (failure) return;
          try {
            if (error) throw error;
            account(data.length);
            if (data.length) fs.writeSync(fd, data);
            if (final) {
              fs.closeSync(fd);
              open = undefined;
            }
          } catch (problem) {
            failure = problem;
            try { fs.closeSync(fd); } catch { /* closed */ }
            open = undefined;
            file.terminate();
          }
        };
        file.start();
      } catch (problem) {
        failure = problem;
      }
    });
    unzip.register(UnzipInflate);
    const stream = fs.createReadStream(archivePath, { highWaterMark: READ_CHUNK });
    for await (const chunk of stream) {
      if (failure) break;
      unzip.push(new Uint8Array(chunk as Buffer));
    }
    if (!failure) unzip.push(new Uint8Array(0), true);
    stream.destroy();
    if (open) try { fs.closeSync(open.fd); } catch { /* closed */ }
    if (failure) throw failure instanceof FileError ? failure : new FileError(400, `The zip archive could not be read: ${(failure as Error)?.message || failure}`);
  }

  /**
   * A minimal tar reader (ustar, GNU long names, pax paths): regular files and folders are written, everything else
   * (links, devices) is skipped. File data is streamed, never held whole in memory.
   */
  private async extractTar(archivePath: string, gzip: boolean, projectRoot: string, join: (name: string) => string, nextFile: () => void, account: (bytes: number) => void): Promise<void> {
    const source = fs.createReadStream(archivePath, { highWaterMark: READ_CHUNK });
    const stream = gzip ? source.pipe(zlib.createGunzip()) : source;
    let pending: Buffer = Buffer.alloc(0);
    let data: { remaining: number; padding: number; fd?: number; collect?: Buffer[]; kind?: 'pax' | 'longname' } | undefined;
    let nextName: string | undefined;
    let ended = false;
    const finishData = () => {
      if (!data) return;
      if (data.fd !== undefined) fs.closeSync(data.fd);
      if (data.kind === 'pax' && data.collect) {
        const records = Buffer.concat(data.collect).toString('utf8');
        const match = records.match(/(?:^|\n)\d+ path=([^\n]*)\n/);
        if (match) nextName = match[1];
      } else if (data.kind === 'longname' && data.collect) {
        nextName = Buffer.concat(data.collect).toString('utf8').replace(/\0.*$/s, '');
      }
    };
    try {
      for await (const chunk of stream) {
        pending = pending.length ? Buffer.concat([pending, chunk as Buffer]) : (chunk as Buffer);
        let offset = 0;
        while (!ended) {
          if (data) {
            if (data.remaining > 0) {
              const take = Math.min(data.remaining, pending.length - offset);
              if (take <= 0) break;
              const piece = pending.subarray(offset, offset + take);
              if (data.fd !== undefined) { account(piece.length); fs.writeSync(data.fd, piece); }
              else if (data.collect) data.collect.push(Buffer.from(piece));
              data.remaining -= take;
              offset += take;
              if (data.remaining > 0) break;
            }
            if (pending.length - offset < data.padding) break;
            offset += data.padding;
            finishData();
            data = undefined;
            continue;
          }
          if (pending.length - offset < 512) break;
          const header = pending.subarray(offset, offset + 512);
          offset += 512;
          if (header.every((byte) => byte === 0)) { ended = true; break; }
          const text = (start: number, length: number) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
          const size = parseInt(text(124, 12).trim() || '0', 8) || 0;
          const type = String.fromCharCode(header[156] || 48);
          const prefix = header.subarray(257, 262).toString('latin1') === 'ustar' ? text(345, 155) : '';
          const rawName = nextName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
          const padding = (512 - (size % 512)) % 512;
          if (type === 'x' || type === 'L') {
            data = { remaining: size, padding, collect: [], kind: type === 'x' ? 'pax' : 'longname' };
            continue;
          }
          nextName = undefined;
          const name = safeEntryPath(rawName);
          if (type === '0' || type === '\0' || type === '7') {
            if (name) {
              nextFile();
              data = { remaining: size, padding, fd: this.files.openWritable(projectRoot, join(name)) };
            } else {
              data = { remaining: size, padding };
            }
          } else {
            if (type === '5' && name) this.files.ensureFolder(projectRoot, join(name));
            // Links, devices, global pax headers: skipped, with whatever data they carry.
            data = { remaining: size, padding };
          }
        }
        pending = pending.subarray(offset);
        if (ended) break;
      }
    } catch (error) {
      if (data?.fd !== undefined) try { fs.closeSync(data.fd); } catch { /* closed */ }
      throw error instanceof FileError ? error : new FileError(400, `The tar archive could not be read: ${(error as Error)?.message || error}`);
    } finally {
      source.destroy();
    }
    if (data?.fd !== undefined) fs.closeSync(data.fd);
  }

  /** A project imported from "repo-main.zip" usually has one top folder: its content moves up to the project root. */
  liftSingleFolder(projectRoot: string): void {
    const root = path.resolve(projectRoot);
    const entries = fs.readdirSync(root, { withFileTypes: true });
    if (entries.length !== 1 || !entries[0].isDirectory() || entries[0].isSymbolicLink()) return;
    const inner = path.join(root, entries[0].name);
    for (const name of fs.readdirSync(inner)) {
      const from = this.files.resolve(root, `${entries[0].name}/${name}`);
      const to = this.files.resolve(root, name === entries[0].name ? `${name}.moved` : name);
      fs.renameSync(from, to);
    }
    fs.rmdirSync(inner);
    if (fs.existsSync(path.join(root, `${entries[0].name}.moved`))) fs.renameSync(path.join(root, `${entries[0].name}.moved`), path.join(root, entries[0].name));
  }
}
