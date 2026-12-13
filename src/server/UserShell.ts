import { ChildProcess, spawn } from 'child_process';
import { agentSpawnOptions } from '../agent/AgentRuntime';
import { wrapForSandbox } from '../agent/arzeno/Sandbox';
import { resolveShellForHooks } from '../agent/arzeno/ShellRunner';

const MAX_CHUNK = 64 * 1024;
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/**
 * A shell the user types into, in the project folder (the "Shell" view of the web UI). It runs as the server's user,
 * with the same rights as the commands the agent runs, and keeps its state (cd, variables) between commands.
 * Input goes to the shell's stdin, with no pseudo-terminal: full-screen programs (vim, top) and password prompts
 * do not work; everything line-based does.
 */
export class UserShell {
  private child?: ChildProcess;
  private closed = false;

  constructor(private readonly cwd: string, private readonly onData: (data: string) => void, private readonly onExit: (code: number | null) => void) {}

  start(): void {
    const shell = resolveShellForHooks();
    const isWindows = process.platform === 'win32';
    const args = isWindows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'] : ['--norc', '--noprofile', '-s'];
    const launch = wrapForSandbox(shell.program, args, this.cwd);
    const child = spawn(launch.program, launch.args, agentSpawnOptions({
      cwd: this.cwd,
      env: { ...process.env, TERM: 'dumb', NO_COLOR: '1', PS1: '' },
      windowsHide: true,
      detached: !isWindows,
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe']
    }));
    this.child = child;
    const forward = (chunk: Buffer | string) => {
      const text = chunk.toString().replace(ANSI, '').replace(/\r(?!\n)/g, '');
      for (let i = 0; i < text.length; i += MAX_CHUNK) this.onData(text.slice(i, i + MAX_CHUNK));
    };
    child.stdout?.on('data', forward);
    child.stderr?.on('data', forward);
    child.stdin?.on('error', () => { /* the shell is gone */ });
    child.on('error', (error) => { this.onData(`${error.message}\n`); this.finish(null); });
    child.on('close', (code) => this.finish(code));
  }

  write(text: string): void {
    this.child?.stdin?.write(text);
  }

  /** Ctrl-C: interrupts what runs in the shell without closing it. */
  interrupt(): void {
    const child = this.child;
    if (!child?.pid) return;
    try {
      if (process.platform === 'win32') child.stdin?.write('\x03');
      else process.kill(-child.pid, 'SIGINT');
    } catch { /* already gone */ }
  }

  close(): void {
    const child = this.child;
    if (!child?.pid || this.closed) return;
    try {
      if (process.platform === 'win32') child.kill();
      else process.kill(-child.pid, 'SIGKILL');
    } catch { /* already gone */ }
  }

  private finish(code: number | null): void {
    if (this.closed) return;
    this.closed = true;
    this.onExit(code);
  }
}
