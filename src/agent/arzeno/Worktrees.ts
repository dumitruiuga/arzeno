import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** Git worktrees live inside the project, under .arzeno/worktrees/<name>, so the file tools reach them without any grant. */
export const WORKTREES_FOLDER = path.join('.arzeno', 'worktrees');

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 60000 }).trim();
}

const safeName = (name: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(name);

function excludeFolder(root: string): void {
  try {
    const gitDir = path.resolve(root, git(root, ['rev-parse', '--git-common-dir']));
    const exclude = path.join(gitDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (!current.split(/\r?\n/).includes('.arzeno/worktrees/')) fs.appendFileSync(exclude, `${current.endsWith('\n') || !current ? '' : '\n'}.arzeno/worktrees/\n`);
  } catch { /* not fatal: the folder then shows up as untracked */ }
}

export function createWorktree(root: string, name: string, base?: string): string {
  if (!safeName(name)) throw new Error('name may contain letters, digits, ".", "_" and "-" only (at most 60 characters).');
  const folder = path.join(root, WORKTREES_FOLDER, name);
  if (fs.existsSync(folder)) throw new Error(`The worktree ${name} already exists at ${folder}.`);
  excludeFolder(root);
  const branch = `arzeno/${name}`;
  git(root, ['worktree', 'add', '-b', branch, folder, ...(base ? [base] : [])]);
  return `Created worktree ${name} on the new branch ${branch}, from ${base || 'HEAD'}.\nFolder: ${WORKTREES_FOLDER.replace(/\\/g, '/')}/${name}\nWork in it by using that folder as the prefix of file_path and as cwd of run_terminal. It is a separate checkout: changes there do not touch the main one until you merge the branch.`;
}

export function listWorktrees(root: string): string {
  return git(root, ['worktree', 'list']) || '(none)';
}

export function removeWorktree(root: string, name: string, force: boolean): string {
  if (!safeName(name)) throw new Error('Invalid worktree name.');
  const folder = path.join(root, WORKTREES_FOLDER, name);
  if (!fs.existsSync(folder)) throw new Error(`There is no worktree ${name}.`);
  git(root, ['worktree', 'remove', ...(force ? ['--force'] : []), folder]);
  return `Removed the worktree ${name}. Its branch arzeno/${name} is kept (delete it with git branch -d arzeno/${name} after merging).`;
}
