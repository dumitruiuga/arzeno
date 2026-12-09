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
  | { repo: true; branch?: string; upstream?: string; ahead: number; behind: number; files: GitFile[]; identity: { name?: string; email?: string }; merging: boolean };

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
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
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
    return { repo: true, ...parseStatus(result.stdout), identity: await this.identity(folder), merging: await this.isMerging(folder) };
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
    // A merge in progress has its own message ready, so an empty one is fine then.
    if (!text && !(await this.isMerging(folder))) throw new GitError(400, 'Write a commit message.');
    if (text.length > 10_000) throw new GitError(400, 'The commit message is too long.');
    const identity = await this.identity(folder);
    if (!identity.name || !identity.email) throw new GitError(400, 'Set the Git author name and email first.');
    if (await this.isMerging(folder)) return this.finishMerge(folder, text);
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
    const unmerged = (await this.run(folder, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    const unresolved: string[] = [];
    for (const file of unmerged) {
      try {
        const content = await fs.promises.readFile(path.resolve(folder, file), 'utf8');
        if (CONFLICT_MARKERS.test(content)) unresolved.push(file);
      } catch { /* deleted on one side: nothing to scan */ }
    }
    if (unresolved.length) throw new GitError(409, `Fix the conflicts first (look for <<<<<<<, ======= and >>>>>>> lines) in:\n${unresolved.join('\n')}`);
    await this.must(folder, ['add', '--all']);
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
      throw new GitError(409, `Merge stopped: the same lines were changed on both sides in ${conflicted.length} file(s). They now contain conflict markers (<<<<<<<, =======, >>>>>>>): edit them by hand, then Commit to finish the merge, or Abort merge.\n${conflicted.join('\n')}`);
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
   * commits, `rebase` puts yours on top of the remote's; a conflict aborts the rebase, so the repository is left as
   * it was and nothing is half done.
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
    await this.run(folder, ['rebase', '--abort']);
    const conflict = /conflict/i.test(result.stdout + result.stderr);
    throw new GitError(409, conflict
      ? 'Your commits conflict with the remote ones, so nothing was changed. Resolve it by hand (or ask the agent to rebase and fix the conflicts).'
      : cleanMessage(result.stderr || result.stdout) || 'git pull --rebase failed.');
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
