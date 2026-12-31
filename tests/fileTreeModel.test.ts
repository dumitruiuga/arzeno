import { describe, expect, it } from 'vitest';
import { copyName, sortEntries, topmost } from '../src/web/files/treeModel';

const entry = (name: string, more: Partial<{ dir: boolean; size: number; mtime: number; ignored: boolean }> = {}) => ({ name, path: name, dir: false, size: 0, mtime: 0, link: false, ignored: false, ...more });

describe('file tree model', () => {
  it('sorts folders first, then by the chosen key', () => {
    const entries = [entry('file10.txt', { size: 1, mtime: 3 }), entry('file2.txt', { size: 9, mtime: 1 }), entry('a.md', { size: 5, mtime: 2 }), entry('src', { dir: true }), entry('dist', { dir: true, ignored: true })];
    const names = (key: Parameters<typeof sortEntries>[1], hide = false) => sortEntries(entries, key, hide).map((item) => item.name);
    expect(names('name')).toEqual(['dist', 'src', 'a.md', 'file2.txt', 'file10.txt']);
    expect(names('modified', true)).toEqual(['src', 'file10.txt', 'a.md', 'file2.txt']);
    expect(names('size', true)).toEqual(['src', 'file2.txt', 'a.md', 'file10.txt']);
    expect(names('type', true)).toEqual(['src', 'a.md', 'file2.txt', 'file10.txt']);
  });

  it('gives a copy a name of its own', () => {
    expect(copyName('a.ts', new Set())).toBe('a.ts');
    expect(copyName('a.test.ts', new Set(['a.test.ts']))).toBe('a copy.test.ts');
    expect(copyName('a copy.ts', new Set(['a.ts', 'a copy.ts']))).toBe('a copy 2.ts');
    expect(copyName('.env', new Set(['.env']))).toBe('.env copy');
    expect(copyName('SRC', new Set(['src']))).toBe('SRC copy');
  });

  it('leaves out what is inside another selected folder', () => {
    expect(topmost(['src/a.ts', 'src', 'src2/b.ts', 'src/deep/c.ts'])).toEqual(['src', 'src2/b.ts']);
  });
});
