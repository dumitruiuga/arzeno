import { ChildProcess, spawn } from 'child_process';
import { agentSpawnOptions } from '../AgentRuntime';
import { capOutput, resolveShellForHooks } from './ShellRunner';
import { wrapForSandbox } from './Sandbox';
import { shellEnvironment } from './ShellEnvironment';

interface Terminal {
  id: string;
  owner?: string;
  child: ChildProcess;
  output: string;
  readOffset: number;
  running: boolean;
  exitCode: number | null;
  cwd: string;
}

const MAX_BUFFER = 400000;
const MAX_TERMINALS = 6;

/**
 * Shells that stay open between tool calls: a `cd`, an exported variable, an activated virtual environment, a
 * Python or Node REPL or an ssh session keep their state from one call to the next. Input goes to the shell's
 * stdin (no pseudo-terminal), so programs that insist on a real terminal do not work here.
 */
export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>();
  private counter = 0;

  open(cwd: string, owner?: string): Terminal {
    const live = [...this.terminals.values()].filter((terminal) => terminal.running);
    if (live.length >= MAX_TERMINALS) throw new Error(`At most ${MAX_TERMINALS} terminals can be open at once; close one with terminal action "close".`);
    const shell = resolveShellForHooks();
    const interactiveArgs = process.platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-']
      : ['--norc', '--noprofile', '-s'];
    const launch = wrapForSandbox(shell.program, interactiveArgs, cwd);
    const child = spawn(launch.program, launch.args, agentSpawnOptions({
      cwd,
      env: { ...shellEnvironment(), CI: process.env.CI ?? '1', NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb', PS1: '' },
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe']
    }));
    const terminal: Terminal = { id: `term_${++this.counter}`, owner, child, output: '', readOffset: 0, running: true, exitCode: null, cwd };
    const append = (chunk: Buffer | string) => {
      terminal.output += chunk.toString();
      if (terminal.output.length > MAX_BUFFER) {
        const drop = terminal.output.length - MAX_BUFFER / 2;
        terminal.output = terminal.output.slice(drop);
        terminal.readOffset = Math.max(0, terminal.readOffset - drop);
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.stdin?.on('error', () => { /* the shell is gone */ });
    child.on('error', (error) => { terminal.output += `\n${error.message}`; terminal.running = false; });
    child.on('close', (code) => { terminal.exitCode = code; terminal.running = false; });
    this.terminals.set(terminal.id, terminal);
    return terminal;
  }

  private get(id: string): Terminal {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new Error(`No terminal with id ${id}. Open terminals: ${[...this.terminals.keys()].join(', ') || '(none)'}`);
    return terminal;
  }

  /** Writes a line to the terminal and waits until the output has been quiet for a moment (or waitMs passed). */
  async send(id: string, input: string, waitMs = 1500, signal?: AbortSignal): Promise<string> {
    const terminal = this.get(id);
    if (!terminal.running) return this.read(id);
    terminal.child.stdin?.write(`${input}\n`);
    return this.settle(terminal, waitMs, signal);
  }

  private async settle(terminal: Terminal, waitMs: number, signal?: AbortSignal): Promise<string> {
    const limit = Date.now() + Math.min(Math.max(waitMs, 200), 60000);
    let lastLength = -1;
    let quietSince = Date.now();
    while (Date.now() < limit && terminal.running && !signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (terminal.output.length !== lastLength) { lastLength = terminal.output.length; quietSince = Date.now(); }
      else if (Date.now() - quietSince >= 400) break;
    }
    return this.read(terminal.id);
  }

  read(id: string): string {
    const terminal = this.get(id);
    const fresh = terminal.output.slice(terminal.readOffset);
    terminal.readOffset = terminal.output.length;
    const status = terminal.running ? 'running' : `exited with code ${terminal.exitCode}`;
    return `<status>${status}</status>\n<output>\n${capOutput(fresh) || '(no new output)'}\n</output>`;
  }

  close(id: string): string {
    const terminal = this.get(id);
    this.stop(terminal);
    this.terminals.delete(id);
    return `Closed ${id}.`;
  }

  list(): string {
    if (this.terminals.size === 0) return 'No terminals are open.';
    return [...this.terminals.values()].map((terminal) => `${terminal.id}  ${terminal.running ? 'running' : `exited (${terminal.exitCode})`}  ${terminal.cwd}`).join('\n');
  }

  private stop(terminal: Terminal): void {
    if (!terminal.running) return;
    terminal.running = false;
    try { terminal.child.stdin?.end(); } catch { /* closed */ }
    if (!terminal.child.pid) return;
    try {
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(terminal.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else process.kill(-terminal.child.pid, 'SIGTERM');
    } catch {
      try { terminal.child.kill('SIGKILL'); } catch { /* gone */ }
    }
  }

  closeOwned(owner: string): number {
    let count = 0;
    for (const [id, terminal] of this.terminals) {
      if (terminal.owner === owner) { this.stop(terminal); this.terminals.delete(id); count++; }
    }
    return count;
  }

  closeAll(): void {
    for (const terminal of this.terminals.values()) this.stop(terminal);
    this.terminals.clear();
  }
}
