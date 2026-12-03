import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { Writable } from 'stream';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { ArchiveService, archiveBaseName, detectFormat, safeEntryPath } from '../../src/server/ArchiveService';
import { FileService } from '../../src/server/FileService';

let base: string;
let project: string;
let files: FileService;
let archives: ArchiveService;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-archives-'));
  project = path.join(base, 'projects', 'demo');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(path.join(project, 'node_modules', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(project, 'README.md'), '# Demo\n');
  fs.writeFileSync(path.join(project, 'src', 'app.ts'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(project, 'node_modules', 'lib', 'index.js'), 'module.exports = 1;\n');
  files = new FileService({ trashRoot: path.join(base, 'projects', '.arzeno-trash') });
  archives = new ArchiveService(files);
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

async function zipToBuffer(relative: string, all = false): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const out = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  const ended = new Promise((resolve) => out.on('finish', resolve));
  await archives.zipFolder(project, relative, out, { all });
  await ended;
  return Buffer.concat(chunks);
}

/** A tar archive built by hand: ustar headers (checksums are not checked by the reader). */
function tar(entries: Array<{ name: string; type?: string; data?: string; pax?: string }>): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string) => {
    const block = Buffer.alloc(512);
    block.write(name.slice(0, 100), 0, 'utf8');
    block.write(size.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
    block.write(type, 156, 'latin1');
    block.write('ustar\0', 257, 'latin1');
    return block;
  };
  const data = (text: string) => {
    const buffer = Buffer.from(text, 'utf8');
    return Buffer.concat([buffer, Buffer.alloc((512 - (buffer.length % 512)) % 512)]);
  };
  for (const entry of entries) {
    if (entry.pax) {
      const record = ` path=${entry.pax}\n`;
      const line = `${record.length + String(record.length + 3).length}${record}`;
      blocks.push(header('PaxHeader', Buffer.byteLength(line), 'x'), data(line));
    }
    const body = entry.data ?? '';
    blocks.push(header(entry.name, Buffer.byteLength(body), entry.type ?? '0'));
    if (body) blocks.push(data(body));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

describe('archive names and formats', () => {
  it('cleans entry names and refuses the ones that climb out', () => {
    expect(safeEntryPath('src/app.ts')).toBe('src/app.ts');
    expect(safeEntryPath('/etc/passwd')).toBe('etc/passwd');
    expect(safeEntryPath('C:\\Windows\\x.dll')).toBe('Windows/x.dll');
    expect(safeEntryPath('./a/./b.txt')).toBe('a/b.txt');
    expect(safeEntryPath('../evil.txt')).toBeUndefined();
    expect(safeEntryPath('a/../../evil.txt')).toBeUndefined();
    expect(safeEntryPath('__MACOSX/._a')).toBeUndefined();
    expect(archiveBaseName('site.tar.gz')).toBe('site');
    expect(detectFormat(Buffer.from([0x50, 0x4b, 3, 4]))).toBe('zip');
    expect(detectFormat(Buffer.from([0x1f, 0x8b, 8]))).toBe('tar.gz');
    expect(detectFormat(Buffer.from('not an archive'))).toBeUndefined();
  });
});

describe('zip', () => {
  it('downloads a project without dependency folders, or with everything', async () => {
    const names = Object.keys(unzipSync(new Uint8Array(await zipToBuffer('')))).sort();
    expect(names).toEqual(['demo/README.md', 'demo/src/app.ts']);
    const all = Object.keys(unzipSync(new Uint8Array(await zipToBuffer('', true)))).sort();
    expect(all).toContain('demo/node_modules/lib/index.js');
    const folder = unzipSync(new Uint8Array(await zipToBuffer('src')));
    expect(Object.keys(folder)).toEqual(['src/app.ts']);
    expect(Buffer.from(folder['src/app.ts']).toString()).toBe('export const x = 1;\n');
  });

  it('never puts a link (and what it points to) into the download', async () => {
    const outside = path.join(base, 'secret');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'key.txt'), 'secret');
    try {
      fs.symlinkSync(outside, path.join(project, 'leak'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    const names = Object.keys(unzipSync(new Uint8Array(await zipToBuffer('', true))));
    expect(names.some((name) => name.includes('key.txt'))).toBe(false);
  });

  it('extracts safely: climbing entries are skipped, absolute ones land inside', async () => {
    const archive = path.join(base, 'evil.zip');
    fs.writeFileSync(archive, zipSync({ '../evil.txt': strToU8('no'), '/abs.txt': strToU8('abs'), 'site/index.html': strToU8('<h1>hi</h1>'), 'site/empty/': new Uint8Array(0) }));
    const result = await archives.extract(archive, project, 'unpacked');
    expect(result.files).toBe(2);
    expect(fs.readFileSync(path.join(project, 'unpacked', 'site', 'index.html'), 'utf8')).toBe('<h1>hi</h1>');
    expect(fs.readFileSync(path.join(project, 'unpacked', 'abs.txt'), 'utf8')).toBe('abs');
    expect(fs.existsSync(path.join(project, 'evil.txt'))).toBe(false);
    expect(fs.existsSync(path.join(base, 'projects', 'evil.txt'))).toBe(false);
    expect(fs.statSync(path.join(project, 'unpacked', 'site', 'empty')).isDirectory()).toBe(true);
  });

  it('stops at the size limit', async () => {
    const small = new ArchiveService(files, { maxBytes: 1000, maxEntries: 10 });
    const archive = path.join(base, 'big.zip');
    fs.writeFileSync(archive, zipSync({ 'big.txt': strToU8('x'.repeat(5000)) }));
    await expect(small.extract(archive, project, 'big')).rejects.toMatchObject({ status: 413 });
    const many = path.join(base, 'many.zip');
    fs.writeFileSync(many, zipSync(Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`f${index}.txt`, strToU8('x')]))));
    await expect(small.extract(many, project, 'many')).rejects.toMatchObject({ status: 413 });
  });
});

describe('tar', () => {
  it('extracts files, folders and long pax names; skips links and climbing names', async () => {
    const longName = `deep/${'n'.repeat(120)}.txt`;
    const archive = path.join(base, 'site.tar.gz');
    fs.writeFileSync(archive, zlib.gzipSync(tar([
      { name: 'site/', type: '5' },
      { name: 'site/index.html', data: '<p>tar</p>' },
      { name: 'ignored', pax: longName, data: 'long' },
      { name: 'site/link', type: '2' },
      { name: '../escape.txt', data: 'no' }
    ])));
    const result = await archives.extract(archive, project, 'out');
    expect(result.files).toBe(2);
    expect(fs.readFileSync(path.join(project, 'out', 'site', 'index.html'), 'utf8')).toBe('<p>tar</p>');
    expect(fs.readFileSync(path.join(project, 'out', ...longName.split('/')), 'utf8')).toBe('long');
    expect(fs.existsSync(path.join(project, 'out', 'site', 'link'))).toBe(false);
    expect(fs.existsSync(path.join(project, 'escape.txt'))).toBe(false);
  });

  it('refuses something that is not an archive', async () => {
    const file = path.join(base, 'notes.txt');
    fs.writeFileSync(file, 'just text');
    await expect(archives.extract(file, project, 'x')).rejects.toMatchObject({ status: 415 });
  });
});

describe('imported projects', () => {
  it('lifts the one top folder of an archive to the project root', () => {
    const imported = path.join(base, 'projects', 'imported');
    fs.mkdirSync(path.join(imported, 'repo-main', 'src'), { recursive: true });
    fs.writeFileSync(path.join(imported, 'repo-main', 'package.json'), '{}');
    fs.writeFileSync(path.join(imported, 'repo-main', 'src', 'a.ts'), '');
    archives.liftSingleFolder(imported);
    expect(fs.readdirSync(imported).sort()).toEqual(['package.json', 'src']);
  });
});
