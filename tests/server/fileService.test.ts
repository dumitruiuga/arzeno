import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FileError, FileService } from '../../src/server/FileService';

let base: string;
let project: string;
let outside: string;
let service: FileService;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-files-'));
  project = path.join(base, 'projects', 'demo');
  outside = path.join(base, 'data');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(path.join(project, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(project, 'src', 'a.ts'), 'const a = 1;\n');
  fs.writeFileSync(path.join(project, 'win.txt'), '﻿one\r\ntwo\r\n');
  fs.writeFileSync(path.join(project, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  fs.writeFileSync(path.join(project, 'blob.bin'), Buffer.from([1, 0, 2, 0, 3]));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  service = new FileService({ trashRoot: path.join(base, 'projects', '.arzeno-trash'), maxEditBytes: 1024 });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const status = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return error instanceof FileError ? error.status : -1;
  }
  return 0;
};

describe('file service', () => {
  it('copies, finds and brings files back from the trash', async () => {
    fs.mkdirSync(path.join(project, 'src', 'deep'));
    fs.writeFileSync(path.join(project, 'src', 'deep', 'A.test.ts'), 'test');
    fs.writeFileSync(path.join(project, 'node_modules', 'pkg', 'a.ts'), 'x');
    const failure = async (work: Promise<unknown>) => work.then(() => 0, (error) => (error instanceof FileError ? error.status : -1));

    await service.copy(project, 'src', 'copy/src');
    expect(fs.readFileSync(path.join(project, 'copy', 'src', 'deep', 'A.test.ts'), 'utf8')).toBe('test');
    await service.copy(project, 'src/a.ts', 'a copy.ts');
    expect(await failure(service.copy(project, 'src/a.ts', 'a copy.ts'))).toBe(409);
    expect(await failure(service.copy(project, 'src', 'src/inside'))).toBe(400);
    expect(await failure(service.copy(project, 'src', '../out'))).toBe(403);

    expect((await service.find(project, 'SRC a.t')).entries.map((entry) => entry.path).sort()).toEqual(['copy/src/a.ts', 'copy/src/deep/A.test.ts', 'src/a.ts', 'src/deep/A.test.ts']);
    expect((await service.find(project, 'node_modules')).entries.map((entry) => entry.path)).toEqual(['node_modules']);
    expect((await service.find(project, ' ')).entries).toEqual([]);

    const { trash } = service.remove(project, 'demo', 'src/deep');
    expect(fs.existsSync(path.join(project, 'src', 'deep'))).toBe(false);
    expect(status(() => service.restore(project, 'other', 'src/deep', trash))).toBe(400);
    expect(status(() => service.restore(project, 'demo', 'src/deep', 'demo-files-../..'))).toBe(400);
    expect(status(() => service.restore(project, 'demo', '../x', trash))).toBe(403);
    service.restore(project, 'demo', 'src/deep', trash);
    expect(fs.existsSync(path.join(project, 'src', 'deep', 'A.test.ts'))).toBe(true);
    expect(status(() => service.restore(project, 'demo', 'src/deep', trash))).toBe(404);
  });

  it('lists a folder with folders first and marks dependency folders', () => {
    const entries = service.tree(project, '');
    expect(entries.map((entry) => entry.name)).toEqual(['node_modules', 'src', 'blob.bin', 'logo.png', 'win.txt']);
    expect(entries.find((entry) => entry.name === 'node_modules')?.ignored).toBe(true);
    expect(service.tree(project, 'src')[0]).toMatchObject({ name: 'a.ts', path: 'src/a.ts', dir: false });
  });

  it('reads text with its line ending and BOM, and tells images, binaries and large files apart', () => {
    const text = service.read(project, 'win.txt');
    expect(text).toMatchObject({ kind: 'text', content: 'one\ntwo\n', eol: 'crlf', bom: true });
    expect(service.read(project, 'logo.png').kind).toBe('image');
    expect(service.read(project, 'blob.bin').kind).toBe('binary');
    fs.writeFileSync(path.join(project, 'big.txt'), 'x'.repeat(2000));
    expect(service.read(project, 'big.txt').kind).toBe('too-large');
  });

  it('saves only over the version the editor opened, keeping CRLF and the BOM', () => {
    const opened = service.read(project, 'win.txt');
    if (opened.kind !== 'text') throw new Error('text expected');
    const saved = service.write(project, 'win.txt', 'one\ntwo\nthree\n', { etag: opened.etag, eol: 'crlf', bom: true });
    expect(fs.readFileSync(path.join(project, 'win.txt'), 'utf8')).toBe('﻿one\r\ntwo\r\nthree\r\n');
    // The agent changes the file meanwhile: the old etag is refused and the disk version comes back.
    fs.writeFileSync(path.join(project, 'win.txt'), 'agent was here\n');
    try {
      service.write(project, 'win.txt', 'mine\n', { etag: saved.etag });
      throw new Error('should have refused');
    } catch (error) {
      expect(error).toBeInstanceOf(FileError);
      expect((error as FileError).status).toBe(409);
      expect((error as FileError).detail?.content).toBe('agent was here\n');
    }
    expect(fs.readFileSync(path.join(project, 'win.txt'), 'utf8')).toBe('agent was here\n');
    // A new file needs etag null; null over an existing file is a conflict too.
    expect(service.write(project, 'src/new/b.ts', 'b\n', { etag: null }).created).toBe(true);
    expect(status(() => service.write(project, 'src/new/b.ts', 'c\n', { etag: null }))).toBe(409);
  });

  it('creates, renames and moves files to the trash', () => {
    service.createFolder(project, 'docs');
    service.createFile(project, 'docs/readme.md');
    expect(status(() => service.createFile(project, 'docs/readme.md'))).toBe(409);
    service.rename(project, 'docs/readme.md', 'docs/README.md');
    expect(fs.existsSync(path.join(project, 'docs', 'README.md'))).toBe(true);
    expect(status(() => service.rename(project, 'docs', 'docs/inner'))).toBe(400);
    service.remove(project, 'demo', 'docs');
    expect(fs.existsSync(path.join(project, 'docs'))).toBe(false);
    const trashed = fs.readdirSync(path.join(base, 'projects', '.arzeno-trash'));
    expect(trashed[0]).toMatch(/^demo-files-/);
    expect(status(() => service.remove(project, 'demo', ''))).toBe(400);
  });

  it('refuses paths that leave the project, also through links', () => {
    expect(status(() => service.read(project, '../../data/secret.txt'))).toBe(403);
    // A leading slash means the project's root, not the machine's.
    expect(status(() => service.read(project, '/etc/passwd'))).toBe(404);
    expect(status(() => service.write(project, '../escape.txt', 'x', { etag: null }))).toBe(403);
    expect(status(() => service.read(project, 'a\0b'))).toBe(400);
    try {
      fs.symlinkSync(outside, path.join(project, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    expect(status(() => service.read(project, 'link/secret.txt'))).toBe(403);
    expect(status(() => service.write(project, 'link/new.txt', 'x', { etag: null }))).toBe(403);
    expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false);
    expect(service.tree(project, '').find((entry) => entry.name === 'link')).toMatchObject({ link: true, dir: false });
  });

  it('streams uploads into place and keeps existing files unless asked', async () => {
    async function* chunks(...parts: string[]) { for (const part of parts) yield Buffer.from(part); }
    const target = service.uploadTarget(project, 'src', 'up.txt');
    expect(await service.saveUpload(project, target, chunks('hello ', 'world'))).toBe(11);
    expect(fs.readFileSync(target, 'utf8')).toBe('hello world');
    expect(status(() => service.uploadTarget(project, 'src', 'up.txt'))).toBe(409);
    expect(status(() => service.uploadTarget(project, 'src', '../x'))).toBe(400);
    const small = new FileService({ maxUploadBytes: 4 });
    await expect(small.saveUpload(project, path.join(project, 'big.bin'), chunks('12345'))).rejects.toMatchObject({ status: 413 });
    expect(fs.existsSync(path.join(project, 'big.bin'))).toBe(false);
  });
});
