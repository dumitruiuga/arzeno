import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitError, GitService } from '../src/server/GitService';

let root: string;
let home: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1' } });
const lf = (text: string) => text.replace(/\r\n/g, '\n');
const notes = (second: string, sixth = 'line 6') => `line 1\n${second}\nline 3\nline 4\nline 5\n${sixth}\n`;

/** Two clones of one remote, both with a commit on line 2 of notes.txt: the pull of the second one conflicts. */
function conflictingClones() {
  const remote = path.join(root, 'remote.git');
  const one = path.join(root, 'one');
  const two = path.join(root, 'two');
  fs.mkdirSync(remote);
  git(remote, 'init', '--bare', '-b', 'main');
  git(root, 'clone', remote, one);
  git(one, 'config', 'user.name', 'One');
  git(one, 'config', 'user.email', 'one@example.com');
  fs.writeFileSync(path.join(one, 'notes.txt'), notes('shared line'));
  git(one, 'add', '-A');
  git(one, 'commit', '-m', 'start');
  git(one, 'push', '-u', 'origin', 'main');
  git(root, 'clone', remote, two);
  git(two, 'config', 'user.name', 'Two');
  git(two, 'config', 'user.email', 'two@example.com');
  fs.writeFileSync(path.join(one, 'notes.txt'), notes('changed by one'));
  git(one, 'commit', '-am', 'one');
  git(one, 'push');
  fs.writeFileSync(path.join(two, 'notes.txt'), notes('changed by two'));
  git(two, 'commit', '-am', 'two');
  return two;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-merge-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'git-home-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});
afterEach(() => {
  for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('Git merge with conflicts', () => {
  it('leaves the conflict in the files, refuses to commit it unresolved, and finishes once it is fixed by hand', async () => {
    const two = conflictingClones();
    const service = new GitService();
    await expect(service.pullMerge(two)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('notes.txt') });

    const status = await service.status(two);
    expect(status.repo && status.merging).toBe(true);
    expect(status.repo && status.files.find((file) => file.path === 'notes.txt')).toMatchObject({ index: 'U', worktree: 'U' });
    const marked = fs.readFileSync(path.join(two, 'notes.txt'), 'utf8');
    expect(marked).toContain('<<<<<<<');
    expect(marked).toContain('changed by one');
    expect(marked).toContain('changed by two');

    // Committing with the markers still there is refused, and names the file.
    await expect(service.commit(two, '')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('notes.txt') });
    const still = await service.status(two);
    expect(still.repo && still.merging).toBe(true);

    // The user edits the file by hand; an empty message uses the merge's own.
    fs.writeFileSync(path.join(two, 'notes.txt'), notes('changed by one and two'));
    await service.commit(two, '');
    const after = await service.status(two);
    expect(after.repo && after.merging).toBe(false);
    expect(git(two, 'log', '--oneline', '-1')).toMatch(/Merge/);
    expect(lf(git(two, 'show', 'HEAD:notes.txt'))).toBe(notes('changed by one and two'));
  });

  it('aborts a merge and puts the files back', async () => {
    const two = conflictingClones();
    const service = new GitService();
    await expect(service.pullMerge(two)).rejects.toBeInstanceOf(GitError);
    await service.abortMerge(two);
    expect(lf(fs.readFileSync(path.join(two, 'notes.txt'), 'utf8'))).toBe(notes('changed by two'));
    const status = await service.status(two);
    expect(status.repo && status.merging).toBe(false);
    await expect(service.abortMerge(two)).rejects.toMatchObject({ status: 400 });
  });

  it('merges cleanly when the two sides changed different lines', async () => {
    const two = conflictingClones();
    git(two, 'reset', '--hard', 'HEAD~1');
    fs.writeFileSync(path.join(two, 'notes.txt'), notes('shared line', 'line six by two'));
    git(two, 'commit', '-am', 'two, other line');
    const service = new GitService();
    await service.pullMerge(two);
    expect(lf(fs.readFileSync(path.join(two, 'notes.txt'), 'utf8'))).toBe(notes('changed by one', 'line six by two'));
    const status = await service.status(two);
    expect(status.repo && status.merging).toBe(false);
  });
});

describe('Git: getting out of a stopped operation by hand', () => {
  const read = (folder: string) => lf(fs.readFileSync(path.join(folder, 'notes.txt'), 'utf8'));

  it('leaves a conflicting rebase open, keeps my side and continues it', async () => {
    const two = conflictingClones();
    const service = new GitService();
    await expect(service.pull(two, true)).rejects.toMatchObject({ status: 409 });
    expect(await service.operation(two)).toBe('rebase');
    await expect(service.continueOperation(two)).rejects.toMatchObject({ status: 409 });
    await service.resolve(two, 'notes.txt', 'mine');
    await service.continueOperation(two);
    expect(await service.operation(two)).toBeUndefined();
    expect(read(two)).toContain('changed by two');
  });

  it('takes the incoming side of a merge, or refuses an edit that still has markers', async () => {
    const two = conflictingClones();
    const service = new GitService();
    await expect(service.pullMerge(two)).rejects.toMatchObject({ status: 409 });
    await expect(service.resolve(two, 'notes.txt', 'edited')).rejects.toMatchObject({ status: 409 });
    await service.resolve(two, 'notes.txt', 'incoming');
    await service.continueOperation(two);
    expect(read(two)).toContain('changed by one');
  });

  it('cancels, sets changes aside, switches branch, discards and takes back a commit', async () => {
    const two = conflictingClones();
    const service = new GitService();
    await expect(service.pullMerge(two)).rejects.toMatchObject({ status: 409 });
    await service.abortOperation(two);
    expect(read(two)).toContain('changed by two');

    fs.writeFileSync(path.join(two, 'notes.txt'), 'draft\n');
    fs.writeFileSync(path.join(two, 'new.txt'), 'new\n');
    await service.discard(two, ['new.txt']);
    expect(fs.existsSync(path.join(two, 'new.txt'))).toBe(false);
    await service.stash(two);
    expect((await service.status(two) as { stashes: number }).stashes).toBe(1);
    await service.switchBranch(two, 'side', true);
    expect((await service.branches(two)).local).toContain('side');
    await service.stashPop(two);
    expect(read(two)).toBe('draft\n');
    await service.discard(two, ['notes.txt']);
    expect(read(two)).toContain('changed by two');
    await expect(service.switchBranch(two, '-x', false)).rejects.toMatchObject({ status: 400 });

    await service.switchBranch(two, 'main', false);
    expect((await service.log(two))[0].subject).toBe('two');
    await service.undoCommit(two);
    expect((await service.log(two))[0].subject).toBe('start');
    expect(read(two)).toContain('changed by two');
  });
});
