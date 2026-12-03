import { describe, expect, it } from 'vitest';
import { PermissionRulesStore } from '../src/tools/PermissionRulesStore';

describe('PermissionRulesStore', () => {
  it('defaults to ask when no rules exist', () => {
    const store = new PermissionRulesStore([]);
    expect(store.check('run_terminal', { command: 'npm test' })).toBe('ask');
  });

  it('auto-allows an exact tool with an empty matcher', () => {
    const store = new PermissionRulesStore([{ tool: 'read_file', decision: 'allow' }]);
    expect(store.check('read_file', { file_path: '/x/y.ts' })).toBe('allow');
  });

  it('denies a tool matched by glob pattern', () => {
    const store = new PermissionRulesStore([
      { tool: 'run_terminal', matcher: 'npm test*', decision: 'deny' }
    ]);
    expect(store.check('run_terminal', { command: 'npm test -- --run' })).toBe('deny');
    expect(store.check('run_terminal', { command: 'npm run build' })).toBe('ask');
  });

  it('matches a regex wrapped in slashes', () => {
    const store = new PermissionRulesStore([
      { tool: 'fetch_web', matcher: '/^https?:/', decision: 'allow' }
    ]);
    expect(store.check('fetch_web', { url: 'https://example.com' })).toBe('allow');
    expect(store.check('fetch_web', { url: 'ftp://example.com' })).toBe('ask');
  });

  it('uses the file path parameter for file tools', () => {
    const store = new PermissionRulesStore([
      { tool: 'write_file', matcher: 'src/**', decision: 'allow' }
    ]);
    expect(store.check('write_file', { file_path: 'src/foo/bar.ts' })).toBe('allow');
    expect(store.check('write_file', { file_path: 'docs/readme.md' })).toBe('ask');
  });

  it('matches tool names case-insensitively', () => {
    const store = new PermissionRulesStore([{ tool: 'RUN_TERMINAL', decision: 'deny' }]);
    expect(store.check('run_terminal', { command: 'ls' })).toBe('deny');
  });

  it('returns the first matching rule when several apply', () => {
    const store = new PermissionRulesStore([
      { tool: 'run_terminal', matcher: '*', decision: 'allow' },
      { tool: 'run_terminal', matcher: 'rm*', decision: 'deny' }
    ]);
    expect(store.check('run_terminal', { command: 'rm -rf /' })).toBe('allow');
  });

  it('ignores rules for a different tool', () => {
    const store = new PermissionRulesStore([{ tool: 'run_terminal', matcher: '*', decision: 'allow' }]);
    expect(store.check('read_file', { file_path: '/a/b' })).toBe('ask');
  });

  it('handles malformed regexes safely', () => {
    const store = new PermissionRulesStore([{ tool: 'run_terminal', matcher: '/[unclosed/', decision: 'deny' }]);
    expect(store.check('run_terminal', { command: 'ls' })).toBe('ask');
  });
});
