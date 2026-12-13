import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Per-turn checkpoints of the project folder, kept in a private git repository outside the project
 * (~/.arzeno/snapshots/<id>): its work tree is the project, so files changed by shell commands (which no edit
 * tool saw) can be restored too. Nothing is ever written to the project's own repository or index.
 * It is a convenience, not a backup: ignored files, dependency folders and large media are not covered.
 */
const TIMEOUT_MS = 20000;
const EXCLUDES = ['node_modules/', '.venv/', 'venv/', '__pycache__/', '*.pyc', '.mypy_cache/', '.pytest_cache/', '.next/', 'dist/', 'out/', 'build/', 'target/', '.git/', '.DS_Store',
  '*.zip', '*.7z', '*.rar', '*.tar', '*.gz', '*.iso', '*.mp4', '*.mov', '*.mkv', '*.avi', '*.psd', '*.exe', '*.dll', '*.bin', '*.db', '*.sqlite', '*.log'];

function git(gitDir: string, workTree: string, args: string[], timeoutMs = TIMEOUT_MS): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', ['--git-dir', gitDir, '--work-tree', workTree, '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-c', 'core.autocrlf=false', '-c', 'user.name=arzeno', '-c', 'user.email=arzeno@localhost', '-c', 'commit.gpgsign=false', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    const timer = setTimeout(() => { child.kill(); resolve({ code: -1, out }); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve({ code: -2, out }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out }); });
  });
}

export class TurnSnapshots {
  private readonly gitDir: string;
  private ready: Promise<boolean> | undefined;
  private disabled = false;

  constructor(private readonly projectRoot: string, dataRoot = path.join(os.homedir(), '.arzeno', 'snapshots')) {
    this.gitDir = path.join(dataRoot, crypto.createHash('sha1').update(path.resolve(projectRoot).toLowerCase()).digest('hex').slice(0, 16));
  }

  private init(): Promise<boolean> {
    this.ready ??= (async () => {
      try {
        if (!fs.existsSync(path.join(this.gitDir, 'HEAD'))) {
          fs.mkdirSync(this.gitDir, { recursive: true });
          const created = await git(this.gitDir, this.projectRoot, ['init', '-q']);
          if (created.code !== 0) return false;
        }
        fs.mkdirSync(path.join(this.gitDir, 'info'), { recursive: true });
        fs.writeFileSync(path.join(this.gitDir, 'info', 'exclude'), EXCLUDES.join('\n') + '\n');
        return true;
      } catch {
        return false;
      }
    })();
    return this.ready;
  }

  /** Commits the current files and returns the checkpoint id; undefined when snapshots are unavailable. */
  async checkpoint(label: string): Promise<string | undefined> {
    if (this.disabled || !(await this.init())) return undefined;
    const added = await git(this.gitDir, this.projectRoot, ['add', '-A']);
    if (added.code !== 0) { this.disabled = added.code === -1 || added.code === -2; return undefined; }
    const committed = await git(this.gitDir, this.projectRoot, ['commit', '-q', '--allow-empty', '--no-verify', '-m', label.slice(0, 80) || 'turn']);
    if (committed.code !== 0) return undefined;
    const head = await git(this.gitDir, this.projectRoot, ['rev-parse', 'HEAD']);
    return head.code === 0 ? head.out.trim() || undefined : undefined;
  }

  /** Files that differ between the checkpoint and now: restored ones (changed or deleted) and removed ones (created since). */
  async changedSince(id: string): Promise<{ restore: string[]; remove: string[] } | undefined> {
    if (!(await this.init())) return undefined;
    const added = await git(this.gitDir, this.projectRoot, ['add', '-A']);
    if (added.code !== 0) return undefined;
    const diff = await git(this.gitDir, this.projectRoot, ['diff', '--cached', '--name-status', '-z', '--no-renames', id]);
    if (diff.code !== 0) return undefined;
    const parts = diff.out.split('\0').filter(Boolean);
    const restore: string[] = [];
    const remove: string[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) (parts[i] === 'A' ? remove : restore).push(parts[i + 1]);
    return { restore, remove };
  }

  /** Puts the project files back as they were at the checkpoint. Returns how many files were restored or removed. */
  async restore(id: string): Promise<number | undefined> {
    const changes = await this.changedSince(id);
    if (!changes) return undefined;
    const root = path.resolve(this.projectRoot);
    for (const file of changes.remove) {
      const target = path.resolve(root, file);
      if (!target.startsWith(root + path.sep)) continue;
      try { fs.rmSync(target, { force: true }); } catch { /* left as it is */ }
    }
    for (let i = 0; i < changes.restore.length; i += 100) {
      const batch = changes.restore.slice(i, i + 100);
      const done = await git(this.gitDir, this.projectRoot, ['checkout', id, '--', ...batch]);
      if (done.code !== 0) return undefined;
    }
    return changes.restore.length + changes.remove.length;
  }
}
