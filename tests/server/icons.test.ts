import { describe, expect, it } from 'vitest';
import { iconFile } from '../../src/web/files/icons';

const table = (overrides: Partial<Record<string, Record<string, string>>> = {}) => ({
  fileExtensions: { ts: 'typescript', 'spec.ts': 'test-ts', 'd.ts': 'typescript-def', md: 'markdown' },
  fileNames: { 'package.json': 'nodejs', dockerfile: 'docker' },
  folderNames: { src: 'folder-src', node_modules: 'folder-node' },
  folderNamesExpanded: { src: 'folder-src-open' },
  languageIds: { python: 'python' },
  ...overrides
});
const manifest = { ...table(), file: 'file', folder: 'folder', folderExpanded: 'folder-open', light: { ...table({ fileExtensions: {}, fileNames: {}, folderNames: {}, folderNamesExpanded: {}, languageIds: {} }) } };

describe('Material icon choice', () => {
  it('follows the theme: file name, longest extension, language, default', () => {
    expect(iconFile(manifest, 'package.json', 'file')).toBe('nodejs');
    expect(iconFile(manifest, 'Dockerfile', 'file')).toBe('docker');
    expect(iconFile(manifest, 'app.spec.ts', 'file')).toBe('test-ts');
    expect(iconFile(manifest, 'types.d.ts', 'file')).toBe('typescript-def');
    expect(iconFile(manifest, 'index.ts', 'file')).toBe('typescript');
    expect(iconFile(manifest, 'main.py', 'file')).toBe('python');
    expect(iconFile(manifest, 'notes.unknown', 'file')).toBe('file');
  });

  it('uses folder icons by name, open or closed', () => {
    expect(iconFile(manifest, 'src', 'folder')).toBe('folder-src');
    expect(iconFile(manifest, 'src', 'folder-open')).toBe('folder-src-open');
    expect(iconFile(manifest, 'node_modules', 'folder')).toBe('folder-node');
    expect(iconFile(manifest, 'misc', 'folder-open')).toBe('folder-open');
  });
});
