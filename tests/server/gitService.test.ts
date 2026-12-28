import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { configureAgentRuntime, resetAgentRuntime } from '../../src/agent/AgentRuntime';
import { GitService, parseStatus } from '../../src/server/GitService';

let base: string;
let project: string;
const git = new GitService();
const hasGit = (() => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-git-svc-'));
  project = path.join(base, 'project');
  fs.mkdirSync(project);
  // The agent's own HOME and Git config, never the developer's.
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  configureAgentRuntime({
    process: {
      env: (env) => ({ ...env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' })
    }
  });
});

afterEach(() => {
  resetAgentRuntime();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('git status parsing', () => {
  it('reads the branch, upstream, ahead/behind and renames', () => {
    const parsed = parseStatus('## main...origin/main [ahead 2, behind 1]\0 M src/a.ts\0R  new.ts\0old.ts\0?? notes.md\0');
    expect(parsed).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 });
    expect(parsed.files).toEqual([
      { index: ' ', worktree: 'M', path: 'src/a.ts' },
      { index: 'R', worktree: ' ', path: 'new.ts', from: 'old.ts' },
      { index: '?', worktree: '?', path: 'notes.md' }
    ]);
    expect(parseStatus('## No commits yet on main\0').branch).toBe('main');
  });
});

describe.skipIf(!hasGit)('git service', { timeout: 30_000 }, () => {
  it('initialises, needs an author, commits all or some files, and shows the committed version', async () => {
    expect(await git.status(project)).toEqual({ repo: false });
    await git.init(project);
    fs.writeFileSync(path.join(project, 'a.txt'), 'one\n');
    fs.writeFileSync(path.join(project, 'b.txt'), 'two\n');
    const first = await git.status(project);
    expect(first.repo && first.files.map((file) => `${file.index}${file.worktree} ${file.path}`)).toEqual(['?? a.txt', '?? b.txt']);
    await expect(git.commit(project, 'first', undefined)).rejects.toThrow(/author/);
    await git.setIdentity(project, 'Ana Pop', 'ana@example.com');
    await expect(git.setIdentity(project, 'X', 'not-an-email')).rejects.toThrow(/email/);
    await expect(git.commit(project, '  ')).rejects.toThrow(/message/);

    await git.commit(project, 'add a only', ['a.txt']);
    const second = await git.status(project);
    expect(second.repo && second.files.map((file) => file.path)).toEqual(['b.txt']);
    expect(second.repo && second.identity).toEqual({ name: 'Ana Pop', email: 'ana@example.com' });
    expect(await git.committedContent(project, 'a.txt')).toBe('one\n');
    expect(await git.committedContent(project, 'b.txt')).toBe('');
    await expect(git.committedContent(project, '../outside')).rejects.toThrow(/outside/);

    await git.commit(project, 'the rest');
    const clean = await git.status(project);
    expect(clean.repo && clean.files).toEqual([]);
  });

  it('pushes to a new upstream and pulls (fast-forward only) what another clone pushed', async () => {
    const remote = path.join(base, 'remote.git');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    await git.init(project);
    await git.setIdentity(project, 'Ana Pop', 'ana@example.com');
    fs.writeFileSync(path.join(project, 'a.txt'), 'one\n');
    await git.commit(project, 'first');
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: project });
    await git.push(project);
    const pushed = await git.status(project);
    expect(pushed.repo && pushed.upstream).toMatch(/^origin\//);

    const other = path.join(base, 'other');
    execFileSync('git', ['clone', remote, other], { stdio: 'ignore' });
    fs.writeFileSync(path.join(other, 'a.txt'), 'one\ntwo\n');
    execFileSync('git', ['-c', 'user.name=B', '-c', 'user.email=b@example.com', 'commit', '-am', 'second'], { cwd: other, stdio: 'ignore' });
    execFileSync('git', ['push'], { cwd: other, stdio: 'ignore' });

    await git.pull(project);
    expect(fs.readFileSync(path.join(project, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
  });
});

describe.skipIf(!hasGit)('git service with diverged history', { timeout: 30_000 }, () => {
  async function diverged(conflicting: boolean) {
    const remote = path.join(base, 'remote.git');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    await git.init(project);
    await git.setIdentity(project, 'Ana Pop', 'ana@example.com');
    fs.writeFileSync(path.join(project, 'a.txt'), 'one\n');
    await git.commit(project, 'first');
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: project });
    await git.push(project);
    // Someone else pushes...
    const other = path.join(base, 'other');
    execFileSync('git', ['clone', remote, other], { stdio: 'ignore' });
    fs.writeFileSync(path.join(other, conflicting ? 'a.txt' : 'b.txt'), 'theirs\n');
    execFileSync('git', ['add', '-A'], { cwd: other });
    execFileSync('git', ['-c', 'user.name=B', '-c', 'user.email=b@example.com', 'commit', '-m', 'theirs'], { cwd: other, stdio: 'ignore' });
    execFileSync('git', ['push'], { cwd: other, stdio: 'ignore' });
    // ...while we commit here.
    fs.writeFileSync(path.join(project, 'a.txt'), 'mine\n');
    await git.commit(project, 'mine');
    await git.fetch(project);
  }

  it('refuses a plain pull and the push with clear messages, then rebases', async () => {
    await diverged(false);
    const before = await git.status(project);
    expect(before.repo && [before.ahead, before.behind]).toEqual([1, 1]);
    await expect(git.pull(project)).rejects.toThrow(/Pull \(rebase\)/);
    await expect(git.push(project)).rejects.toThrow(/Pull first/);
    await git.pull(project, true);
    await git.push(project);
    const after = await git.status(project);
    expect(after.repo && [after.ahead, after.behind]).toEqual([0, 0]);
    expect(fs.readFileSync(path.join(project, 'b.txt'), 'utf8')).toBe('theirs\n');
    expect(fs.readFileSync(path.join(project, 'a.txt'), 'utf8')).toBe('mine\n');
  });

  it('leaves a conflicting rebase open to settle, and cancelling puts everything back', async () => {
    await diverged(true);
    await expect(git.pull(project, true)).rejects.toThrow(/a\.txt/);
    expect(await git.operation(project)).toBe('rebase');
    await git.abortOperation(project);
    const after = await git.status(project);
    expect(after.repo && [after.ahead, after.behind, after.files.length]).toEqual([1, 1, 0]);
    expect(fs.readFileSync(path.join(project, 'a.txt'), 'utf8')).toBe('mine\n');
  });
});
