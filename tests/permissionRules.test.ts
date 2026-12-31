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

  it('does not let an allow rule cover commands chained after the allowed one', () => {
    const chained = ['&& rm -rf x', '; rm -rf x', '| sh', '|| rm x', '& rm x', '\nrm x', '$(rm x)', '`rm x`', '> src/a.ts', '-- (rm x)'];
    for (const matcher of ['npm test*', '/^npm test/']) {
      const store = new PermissionRulesStore([{ tool: 'run_terminal', matcher, decision: 'allow' }]);
      for (const tail of chained) expect(store.check('run_terminal', { command: `npm test ${tail}` }), `${matcher}: ${tail}`).toBe('ask');
      for (const command of ['npm test', 'npm test -- --run', 'npm test 2>&1', 'npm test > /dev/null', 'npm test | tail -5', 'npm test && git status']) {
        expect(store.check('run_terminal', { command }), `${matcher}: ${command}`).toBe('allow');
      }
    }
  });

  it('allows a chain when every command in it is allowed, or the rule names the chain', () => {
    const store = new PermissionRulesStore([
      { tool: 'run_terminal', matcher: 'npm test*', decision: 'allow' },
      { tool: 'run_terminal', matcher: 'npm run build', decision: 'allow' },
      { tool: 'run_terminal', matcher: 'cd app && make*', decision: 'allow' }
    ]);
    expect(store.check('run_terminal', { command: 'npm test && npm run build' })).toBe('allow');
    expect(store.check('run_terminal', { command: 'cd app && make all' })).toBe('allow');
    expect(store.check('run_terminal', { command: 'cd app && make all && rm x' })).toBe('ask');
    expect(new PermissionRulesStore([{ tool: 'run_terminal', matcher: '*', decision: 'allow' }]).check('run_terminal', { command: 'a && b > c' })).toBe('allow');
  });

  it('applies a deny rule to any command of the line', () => {
    const store = new PermissionRulesStore([{ tool: 'run_terminal', matcher: 'rm*', decision: 'deny' }]);
    for (const command of ['rm x', 'ls && rm x', 'ls; rm x', 'echo $(rm x)', 'ls | rm x']) expect(store.check('run_terminal', { command }), command).toBe('deny');
    expect(store.check('run_terminal', { command: 'npm run rm' })).toBe('ask');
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
