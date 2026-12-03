import { describe, expect, it } from 'vitest';
import { isIgnoredDirectoryName, isIgnoredWorkspacePath } from '../src/utils/WorkspaceFilters';

describe('WorkspaceFilters', () => {
  it('ignores hidden and generated dependency directories', () => {
    expect(isIgnoredDirectoryName('.git')).toBe(true);
    expect(isIgnoredDirectoryName('node_modules')).toBe(true);
    expect(isIgnoredDirectoryName('DIST')).toBe(true);
    expect(isIgnoredDirectoryName('src')).toBe(false);
  });

  it('rejects workspace paths inside ignored directories', () => {
    expect(isIgnoredWorkspacePath('src/app.ts')).toBe(false);
    expect(isIgnoredWorkspacePath('.github/workflows/build.yml')).toBe(true);
    expect(isIgnoredWorkspacePath('packages/demo/node_modules/pkg/index.js')).toBe(true);
    expect(isIgnoredWorkspacePath('src/.cache/result.json')).toBe(true);
  });
});
