import * as fs from 'fs';
import * as path from 'path';
import { spawn, SpawnOptionsWithStdioTuple, StdioNull, StdioPipe } from 'child_process';
import { agentSpawnOptions } from '../agent/AgentRuntime';
import { isInside } from './files';

/**
 * Git for the page's Git panel: status, the committed version of a file, commit, pull and push. Commands run as the
 * agent's user with its HOME, so they use the same saved access token and author name as the agent's own git in its
 * shell, and files stay owned by that user. Arguments go straight to git (no shell); paths come after "--".
 */

export interface GitFile {
  path: string;
  /** Previous path of a rename. */
  from?: string;
  /** Index (staged) and work tree letters, as in git status --short. */
  index: string;
  worktree: string;
}

export type GitStatus =
  | { repo: false }
  | { repo: true; branch?: string; upstream?: string; ahead: number; behind: number; files: GitFile[]; identity: { name?: string; email?: string }; merging: boolean; operation?: GitOperation; stashes: number };

/** What git is in the middle of: it must be continued or aborted before the branch can move again. */
export type GitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

export interface GitCommit { hash: string; author: string; when: string; subject: string }

const CONFLICT_MARKERS = /^(<{7}|={7}|>{7})( |$)/m;

export class GitError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface RunResult { code: number | null; stdout: string; stderr: string }

export class GitService {
  constructor(private readonly options: { gitBinary?: string } = {}) {}

  private run(cwd: string, args: string[], timeoutMs = 60_000): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.gitBinary || 'git', args, agentSpawnOptions<SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>>({
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', GIT_EDITOR: 'true', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      }));
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { if (stdout.length < 20_000_000) stdout += chunk; });
      child.stderr.on('data', (chunk: string) => { if (stderr.length < 200_000) stderr += chunk; });
      const timer = setTimeout(() => child.kill(), timeoutMs);
      child.on('error', (error) => { clearTimeout(timer); reject(new GitError(500, `git could not start: ${error.message}`)); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
  }

  private async must(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
    const result = await this.run(cwd, args, timeoutMs);
    if (result.code !== 0) throw new GitError(400, cleanMessage(result.stderr || result.stdout) || `git ${args[0]} failed (exit ${result.code}).`);
    return [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  }

  async status(folder: string): Promise<GitStatus> {
    const inside = await this.run(folder, ['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0 || inside.stdout.trim() !== 'true') return { repo: false };
    const result = await this.run(folder, ['status', '--porcelain=v1', '--branch', '-z', '--untracked-files=all']);
    if (result.code !== 0) throw new GitError(400, cleanMessage(result.stderr) || 'git status failed.');
    const operation = await this.operation(folder);
    const stashes = (await this.run(folder, ['stash', 'list'])).stdout.split('\n').filter(Boolean).length;
    return { repo: true, ...parseStatus(result.stdout), identity: await this.identity(folder), merging: operation === 'merge', operation, stashes };
  }

  private async gitDirectory(folder: string): Promise<string> {
    return path.resolve(folder, (await this.must(folder, ['rev-parse', '--git-dir'])).trim());
  }

  async operation(folder: string): Promise<GitOperation | undefined> {
    const directory = await this.gitDirectory(folder);
    const has = (name: string) => fs.existsSync(path.join(directory, name));
    // A rebase first: while it replays a commit it may leave the other markers too.
    if (has('rebase-merge') || has('rebase-apply')) return 'rebase';
    if (has('MERGE_HEAD')) return 'merge';
    if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
    if (has('REVERT_HEAD')) return 'revert';
    return undefined;
  }

  private async unmerged(folder: string): Promise<string[]> {
    return (await this.run(folder, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout.split('\0').filter(Boolean);
  }

  private async hasMarkers(folder: string, file: string): Promise<boolean> {
    try {
      return CONFLICT_MARKERS.test(await fs.promises.readFile(path.resolve(folder, file), 'utf8'));
    } catch {
      return false; // deleted on one side: nothing to scan
    }
  }

  /**
   * Settles one conflicted file: `mine` or `incoming` takes that side whole (also when that side deleted the file),
   * `edited` takes it as it is now, once no conflict markers are left in it.
   */
  async resolve(folder: string, relative: string, side: string): Promise<string> {
    const target = checkedPath(folder, relative);
    if (!(await this.unmerged(folder)).includes(target)) throw new GitError(400, `${target} has no conflict.`);
    if (side === 'edited') {
      if (await this.hasMarkers(folder, target)) throw new GitError(409, `${target} still has <<<<<<<, ======= or >>>>>>> lines.`);
      await this.must(folder, ['add', '--all', '--', target]);
      return `${target} marked as resolved.`;
    }
    if (side !== 'mine' && side !== 'incoming') throw new GitError(400, 'Choose which version to keep.');
    // During a rebase git's "ours" is the branch being rebased onto, so your own change is "theirs".
    // The same when stashed changes are brought back (conflicts with no operation): yours are the stashed ones.
    const operation = await this.operation(folder);
    const ours = (side === 'mine') !== (operation === 'rebase' || !operation);
    const stages = (await this.must(folder, ['ls-files', '-u', '--', target])).split('\n').map((line) => line.split(/\s+/)[2]);
    if (stages.includes(ours ? '2' : '3')) {
      await this.must(folder, ['--literal-pathspecs', 'checkout', ours ? '--ours' : '--theirs', '--', target]);
      await this.must(folder, ['add', '--', target]);
      return `${target}: kept ${side === 'mine' ? 'your' : 'the incoming'} version.`;
    }
    await this.must(folder, ['rm', '-f', '-q', '--', target]);
    return `${target} removed: ${side === 'mine' ? 'your' : 'the incoming'} side had deleted it.`;
  }

  /** Finishes the step git stopped at, once every conflict is settled. */
  async continueOperation(folder: string, message = ''): Promise<string> {
    const operation = await this.operation(folder);
    if (!operation) throw new GitError(400, 'There is nothing to continue.');
    if (operation === 'merge') return this.finishMerge(folder, message.trim());
    await this.settleAll(folder);
    return this.must(folder, [operation, '--continue'], 180_000);
  }

  /** Cancels what git is in the middle of; the branch goes back to where it was. */
  async abortOperation(folder: string): Promise<string> {
    const operation = await this.operation(folder);
    if (!operation) throw new GitError(400, 'There is nothing to cancel.');
    await this.must(folder, [operation, '--abort']);
    return `The ${operation} was cancelled.`;
  }

  /** Leaves out the commit the rebase (or cherry-pick, revert) stopped at. */
  async skip(folder: string): Promise<string> {
    const operation = await this.operation(folder);
    if (!operation || operation === 'merge') throw new GitError(400, 'There is no commit to skip.');
    return this.must(folder, [operation, '--skip'], 180_000);
  }

  /** Refuses while a conflicted file still has markers, so a conflict is never committed by accident; then adds all. */
  private async settleAll(folder: string): Promise<void> {
    const unresolved: string[] = [];
    for (const file of await this.unmerged(folder)) {
      if (await this.hasMarkers(folder, file)) unresolved.push(file);
    }
    if (unresolved.length) throw new GitError(409, `Fix the conflicts first (look for <<<<<<<, ======= and >>>>>>> lines) in:\n${unresolved.join('\n')}`);
    await this.must(folder, ['add', '-u']);
  }

  /** Throws away the changes of one file: back to the last commit, or deleted when it is new. */
  async discard(folder: string, paths: string[]): Promise<string> {
    if (!paths.length) throw new GitError(400, 'Choose a file.');
    const targets = paths.map((item) => checkedPath(folder, item));
    for (const target of targets) {
      if ((await this.run(folder, ['cat-file', '-e', `HEAD:${target}`])).code === 0) {
        await this.must(folder, ['--literal-pathspecs', 'checkout', '-q', 'HEAD', '--', target]);
      } else {
        await this.must(folder, ['--literal-pathspecs', 'rm', '-r', '-f', '-q', '--cached', '--ignore-unmatch', '--', target]);
        await fs.promises.rm(path.resolve(folder, target), { force: true });
      }
    }
    return `Changes discarded in ${targets.join(', ')}.`;
  }

  async branches(folder: string): Promise<{ local: string[]; remote: string[] }> {
    const list = async (ref: string) => (await this.run(folder, ['for-each-ref', '--format=%(refname:short)', ref])).stdout.split('\n').filter(Boolean);
    const local = await list('refs/heads');
    // Only the remote branches with no local one yet; switching to one creates it.
    const remote = (await list('refs/remotes')).filter((name) => name.includes('/') && !name.endsWith('/HEAD'))
      .map((name) => name.slice(name.indexOf('/') + 1)).filter((name) => !local.includes(name));
    return { local, remote: [...new Set(remote)] };
  }

  async switchBranch(folder: string, name: string, create: boolean): Promise<string> {
    const branch = String(name || '').trim();
    if (!branch || branch.startsWith('-') || (await this.run(folder, ['check-ref-format', '--branch', branch])).code !== 0) throw new GitError(400, 'That is not a valid branch name.');
    await this.must(folder, create ? ['switch', '-c', branch] : ['switch', branch]);
    return create ? `Created ${branch} and switched to it.` : `Switched to ${branch}.`;
  }

  /** Sets every change aside (new files too), for a pull or a branch switch that would overwrite them. */
  stash(folder: string): Promise<string> {
    return this.must(folder, ['stash', 'push', '--include-untracked']);
  }

  async stashPop(folder: string): Promise<string> {
    const result = await this.run(folder, ['stash', 'pop']);
    if (result.code === 0) return 'The changes you set aside are back.';
    if ((await this.unmerged(folder)).length) throw new GitError(409, 'The changes are back, but some conflict with the current files: settle them below. The stash is kept until you drop it.');
    throw new GitError(400, cleanMessage(result.stderr || result.stdout) || 'git stash pop failed.');
  }

  async log(folder: string): Promise<GitCommit[]> {
    const result = await this.run(folder, ['log', '-n', '20', '--pretty=format:%h%x1f%an%x1f%ar%x1f%s']);
    if (result.code !== 0) return [];
    return result.stdout.split('\n').filter(Boolean).map((line) => {
      const [hash, author, when, subject] = line.split('\x1f');
      return { hash, author, when, subject };
    });
  }

  /** Takes back the last commit that was not pushed yet; its changes stay in the files. */
  async undoCommit(folder: string): Promise<string> {
    if (await this.operation(folder)) throw new GitError(409, 'Finish or cancel what git is doing first.');
    const ahead = await this.run(folder, ['rev-list', '--count', '@{u}..HEAD']);
    if (ahead.code === 0 && ahead.stdout.trim() === '0') throw new GitError(409, 'The last commit is already on the remote.');
    if ((await this.run(folder, ['rev-parse', '-q', '--verify', 'HEAD~1'])).code !== 0) throw new GitError(400, 'This is the first commit; it cannot be taken back.');
    await this.must(folder, ['reset', '--soft', 'HEAD~1']);
    return 'The last commit was taken back; its changes are still in your files.';
  }

  /** Removes the index lock a killed git left behind. */
  async unlock(folder: string): Promise<string> {
    const lock = path.join(await this.gitDirectory(folder), 'index.lock');
    if (!fs.existsSync(lock)) return 'There is no lock file.';
    await fs.promises.rm(lock, { force: true });
    return 'The lock file was removed.';
  }

  /** True while a merge is waiting to be finished (conflicts to fix, then a commit). */
  async isMerging(folder: string): Promise<boolean> {
    return (await this.run(folder, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
  }

  /** The file as of the last commit ('' when it is new). */
  async committedContent(folder: string, relative: string): Promise<string> {
    const target = checkedPath(folder, relative);
    const result = await this.run(folder, ['show', `HEAD:${target}`]);
    return result.code === 0 ? result.stdout : '';
  }

  /** Commits the given paths (or every change), adding new files; the message is passed as an argument, not a shell string. */
  async commit(folder: string, message: string, paths?: string[]): Promise<string> {
    const text = typeof message === 'string' ? message.trim() : '';
    const operation = await this.operation(folder);
    // A merge or rebase in progress has its own message ready, so an empty one is fine then.
    if (!text && !operation) throw new GitError(400, 'Write a commit message.');
    if (text.length > 10_000) throw new GitError(400, 'The commit message is too long.');
    const identity = await this.identity(folder);
    if (!identity.name || !identity.email) throw new GitError(400, 'Set the Git author name and email first.');
    if (operation) return this.continueOperation(folder, text);
    if (paths && paths.length) {
      const checked = paths.map((item) => checkedPath(folder, item));
      await this.must(folder, ['add', '--all', '--', ...checked]);
      return this.must(folder, ['commit', '-m', text, '--', ...checked]);
    }
    await this.must(folder, ['add', '--all']);
    return this.must(folder, ['commit', '-m', text]);
  }

  /**
   * Completes a merge: every file is added (a merge is one commit, never a partial one) once none of the conflicted
   * files still has conflict markers in it, so a conflict is never committed by accident.
   */
  private async finishMerge(folder: string, message: string): Promise<string> {
    await this.settleAll(folder);
    return this.must(folder, message ? ['commit', '-m', message] : ['commit', '--no-edit']);
  }

  /** Gives up a merge in progress: the files go back to how they were before the pull. */
  async abortMerge(folder: string): Promise<string> {
    if (!(await this.isMerging(folder))) throw new GitError(400, 'There is no merge in progress.');
    await this.must(folder, ['merge', '--abort']);
    return 'The merge was cancelled; your files are as they were before the pull.';
  }

  /**
   * Pull with a merge commit. When both sides changed the same lines the merge stops with conflict markers written
   * into the files and stays open (see isMerging): fix the files by hand, then commit to finish, or abort.
   */
  async pullMerge(folder: string): Promise<string> {
    if (await this.isMerging(folder)) throw new GitError(409, 'A merge is already in progress: fix its conflicts and commit, or abort it.');
    const result = await this.run(folder, ['pull', '--no-rebase', '--no-edit'], 180_000);
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    if (result.code === 0) return output;
    if (await this.isMerging(folder)) {
      const conflicted = (await this.run(folder, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim().split('\n').filter(Boolean);
      throw new GitError(409, `Merge stopped: the same lines were changed on both sides in ${conflicted.length} file(s). Settle each one in the list (keep a side, or edit the lines between <<<<<<< and >>>>>>>), then Finish merge, or Cancel.\n${conflicted.join('\n')}`);
    }
    throw new GitError(400, cleanMessage(result.stderr || result.stdout) || 'git pull failed.');
  }

  /** The diff of the given files (or of every change) against the last commit, cut to a size a model can read. */
  async diff(folder: string, paths?: string[], maxChars = 12_000): Promise<string> {
    const args = ['diff', 'HEAD', '--no-color', '--no-ext-diff', '-U3'];
    if (paths && paths.length) args.push('--', ...paths.map((item) => checkedPath(folder, item)));
    const result = await this.run(folder, args);
    if (result.code !== 0) return '';
    return result.stdout.length > maxChars ? `${result.stdout.slice(0, maxChars)}\n… (cut)` : result.stdout;
  }

  /** Updates what is known about the remote (ahead/behind), without touching the files. */
  async fetch(folder: string): Promise<string> {
    return this.must(folder, ['fetch', '--prune'], 60_000);
  }

  /**
   * Fast-forward by default: never a merge commit or conflict markers behind your back. When both sides have new
   * commits, `rebase` puts yours on top of the remote's; on a conflict the rebase stays open (see operation): settle
   * the files, then continue, skip or cancel.
   */
  async pull(folder: string, rebase = false): Promise<string> {
    if (!rebase) {
      const result = await this.run(folder, ['pull', '--ff-only'], 180_000);
      if (result.code === 0) return [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
      if (/not possible to fast-forward|diverg/i.test(result.stderr)) {
        throw new GitError(409, 'Your branch and the remote both have new commits. Use "Pull (rebase)" to put yours on top of the remote ones.');
      }
      throw new GitError(400, cleanMessage(result.stderr || result.stdout) || 'git pull failed.');
    }
    const dirty = await this.run(folder, ['status', '--porcelain', '--untracked-files=no']);
    if (dirty.stdout.trim()) throw new GitError(409, 'Commit (or undo) your changes first: a rebase needs a clean working tree.');
    const result = await this.run(folder, ['pull', '--rebase'], 180_000);
    if (result.code === 0) return [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    if ((await this.operation(folder)) === 'rebase') {
      const conflicted = await this.unmerged(folder);
      throw new GitError(409, `Rebase stopped: your commits and the remote ones changed the same lines in ${conflicted.length} file(s). Settle each one in the list, then Continue, or Cancel.\n${conflicted.join('\n')}`);
    }
    throw new GitError(409, cleanMessage(result.stderr || result.stdout) || 'git pull --rebase failed.');
  }

  async push(folder: string): Promise<string> {
    const upstream = await this.run(folder, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    const args = upstream.code === 0 ? ['push'] : ['push', '--set-upstream', 'origin', 'HEAD'];
    const result = await this.run(folder, args, 180_000);
    if (result.code === 0) return [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    if (/non-fast-forward|fetch first|rejected/i.test(result.stderr)) {
      throw new GitError(409, 'The remote has commits you do not have yet. Pull first (Pull, or Pull (rebase) when both sides changed), then push.');
    }
    throw new GitError(400, cleanMessage(result.stderr || result.stdout) || 'git push failed.');
  }

  init(folder: string): Promise<string> {
    return this.must(folder, ['init']);
  }

  /** Author name and email (the agent user's global Git config, shared by every project). */
  async identity(folder: string): Promise<{ name?: string; email?: string }> {
    const name = await this.run(folder, ['config', 'user.name']);
    const email = await this.run(folder, ['config', 'user.email']);
    return { name: name.stdout.trim() || undefined, email: email.stdout.trim() || undefined };
  }

  async setIdentity(folder: string, name: string, email: string): Promise<void> {
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim();
    if (!cleanName || cleanName.length > 200 || /[\n<>]/.test(cleanName)) throw new GitError(400, 'Enter a name.');
    if (!/^[^\s@<>]+@[^\s@<>]+$/.test(cleanEmail)) throw new GitError(400, 'Enter an email address.');
    await this.must(folder, ['config', '--global', 'user.name', cleanName]);
    await this.must(folder, ['config', '--global', 'user.email', cleanEmail]);
  }
}

/** A project-relative path that stays in the project, written the way git expects. */
function checkedPath(folder: string, relative: string): string {
  if (typeof relative !== 'string' || !relative || relative.includes('\0')) throw new GitError(400, 'Invalid path.');
  const target = path.resolve(folder, relative);
  if (!isInside(target, path.resolve(folder)) || target === path.resolve(folder)) throw new GitError(400, 'That path is outside the project.');
  return path.relative(path.resolve(folder), target).replace(/\\/g, '/');
}

export function parseStatus(output: string): { branch?: string; upstream?: string; ahead: number; behind: number; files: GitFile[] } {
  const parts = output.split('\0');
  let branch: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  const files: GitFile[] = [];
  for (let index = 0; index < parts.length; index++) {
    const entry = parts[index];
    if (!entry) continue;
    if (entry.startsWith('## ')) {
      const header = entry.slice(3);
      const match = header.match(/^(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/);
      branch = match?.[1]?.replace(/^No commits yet on /, '').replace(/^HEAD \(no branch\)$/, 'HEAD');
      upstream = match?.[2];
      ahead = Number(match?.[3]?.match(/ahead (\d+)/)?.[1] || 0);
      behind = Number(match?.[3]?.match(/behind (\d+)/)?.[1] || 0);
      continue;
    }
    const file: GitFile = { index: entry[0], worktree: entry[1], path: entry.slice(3) };
    // A rename or copy is followed by its old path.
    if (file.index === 'R' || file.index === 'C') file.from = parts[++index];
    files.push(file);
  }
  return { branch, upstream, ahead, behind, files };
}

function cleanMessage(text: string): string {
  return text.split('\n').map((line) => line.trim()).filter((line) => line && !/^hint:/.test(line)).slice(-6).join('\n');
}
