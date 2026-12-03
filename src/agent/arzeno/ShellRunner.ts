import { ChildProcess, execFileSync, spawn, SpawnOptionsWithStdioTuple, StdioNull, StdioPipe } from 'child_process';
import { agentSpawnOptions } from '../AgentRuntime';

export const SHELL_OUTPUT_CHAR_LIMIT = 30000;
export const DEFAULT_SHELL_TIMEOUT_MS = 120000;
export const MAX_SHELL_TIMEOUT_MS = 600000;

export interface ShellResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  interrupted: boolean;
}

export interface CommandAssessment {
  /** deny: never run. readonly: safe to auto-approve. ask: requires user approval. */
  decision: 'deny' | 'readonly' | 'ask';
  reason?: string;
}

const DENY_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+(?:-[a-z]*\s+)*-[a-z]*[rf][a-z]*\s+(?:-[a-z]+\s+)*(?:\/|~|\/\*|\*|\$HOME|[a-z]:\\?)\s*(?:$|[;&|])/i, reason: 'Recursive deletion of a root, home, or wildcard path.' },
  { pattern: /\bremove-item\b[^;&|]*-recurse[^;&|]*\s(?:[a-z]:\\?|\\|\/|~|\$env:userprofile)\s*(?:$|[;&|])/i, reason: 'Recursive deletion of a drive or home folder.' },
  { pattern: /\b(?:mkfs(?:\.\w+)?|fdisk|diskpart|format-volume)\b/i, reason: 'Disk formatting or partitioning.' },
  { pattern: /\bformat\s+[a-z]:/i, reason: 'Drive formatting.' },
  { pattern: /\bdd\s+[^|;&]*\bof=\/dev\//i, reason: 'Raw write to a device.' },
  { pattern: /:\(\)\s*\{\s*:\|:&\s*\};:/, reason: 'Fork bomb.' },
  { pattern: /\b(?:shutdown|reboot|halt|poweroff|stop-computer|restart-computer)\b/i, reason: 'Shuts down or restarts the machine.' },
  { pattern: /\b(?:curl|wget|iwr|invoke-webrequest)\b[^|]*\|\s*(?:ba|z)?sh\b/i, reason: 'Pipes a remote script into a shell.' },
  { pattern: /\b(?:iwr|invoke-webrequest|irm|invoke-restmethod)\b[^|]*\|\s*iex\b/i, reason: 'Pipes a remote script into Invoke-Expression.' },
  { pattern: /\bsudo\b|\bsu\s+-/i, reason: 'Privilege escalation is not available to the agent.' }
];

// `env` is not here: `env rm -rf x` runs any program. Script-block cmdlets (Where/Sort/Select-Object...) are
// only safe because assessCommand refuses braces and parentheses before a segment is checked.
const READ_ONLY_PROGRAMS = new Set([
  'ls', 'dir', 'pwd', 'cat', 'type', 'head', 'tail', 'wc', 'echo', 'which', 'where', 'where.exe', 'whoami', 'hostname',
  'grep', 'rg', 'tree', 'file', 'stat', 'du', 'df', 'date', 'uname', 'printenv',
  'get-childitem', 'gci', 'get-content', 'gc', 'get-location', 'gl', 'select-string', 'sls', 'test-path',
  'get-command', 'gcm', 'get-item', 'gi', 'measure-object', 'select-object', 'sort-object', 'format-list', 'format-table', 'write-output'
]);

const READ_ONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'reflog', 'grep', 'whatchanged', 'cat-file', 'ls-tree']);

/** Splits a command line on shell control operators without trying to be a full parser. */
function splitSegments(command: string): string[] {
  return command.split(/\|\||&&|;|\||\r?\n/).map((part) => part.trim()).filter(Boolean);
}

function isReadOnlySegment(segment: string): boolean {
  const tokens = segment.split(/\s+/);
  const program = (tokens[0] || '').replace(/^["']|["']$/g, '').toLowerCase();
  if (program === 'git') {
    // Global options before the subcommand (-c core.pager=..., --exec-path...) can run commands: ask.
    if (tokens[1]?.startsWith('-')) return false;
    const sub = (tokens[1] || '').toLowerCase();
    // Read-only subcommands still have flags that write files or run programs.
    if (/(?:^|\s)(?:--output\b|-O|--open-files-in-pager\b|--ext-diff\b)/.test(segment)) return false;
    if (sub === 'branch') return tokens.slice(2).every((token) => /^(?:-a|-r|-v|-vv|--list|--all|--show-current)$/.test(token));
    if (sub === 'remote') return tokens.slice(2).every((token) => token === '-v');
    if (sub === 'stash') return tokens[2] === 'list';
    if (sub === 'reflog') return tokens.length === 2 || tokens[2] === 'show';
    return READ_ONLY_GIT.has(sub);
  }
  if (program === 'find') return !/\s-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)\b/.test(segment);
  if (program === 'rg') return !/\s--pre(?:-glob)?\b/.test(segment);
  if (program === 'tree') return !/\s-o\b/.test(segment);
  if (program === 'file') return !/\s-C\b/.test(segment);
  if (['node', 'npm', 'pnpm', 'yarn', 'python', 'python3', 'pip', 'dotnet', 'cargo', 'go', 'java', 'tsc'].includes(program)) {
    if (tokens.length === 2 && /^(?:-v|--version|-V|version)$/.test(tokens[1])) return true;
    if (!['npm', 'pnpm'].includes(program)) return false;
    if (tokens[1] === 'config') return /^(?:get|list|ls)$/.test(tokens[2] || '');
    return /^(?:ls|list|view|outdated|why)$/.test(tokens[1] || '');
  }
  return READ_ONLY_PROGRAMS.has(program);
}

/**
 * Characters that let one command line run more than its first program: background/call operator `&`,
 * PowerShell grouping, sub-expressions and script blocks `( ) @( ) { }`, substitution and redirection.
 * Shared by the read-only check and the "allow for this session" scope, so neither can be smuggled past.
 */
export function hasShellMetacharacters(command: string): boolean {
  const withoutHarmlessRedirects = command.replace(/\d?>&\d/g, '').replace(/\d?>\s*(?:\/dev\/null|\$null|nul)\b/gi, '');
  return /[<>`(){}\n]|\$\(|@\(|(?<!&)&(?!&)/.test(withoutHarmlessRedirects);
}

/** Classifies a shell command for the permission system. */
export function assessCommand(command: string): CommandAssessment {
  const trimmed = command.trim();
  if (!trimmed) return { decision: 'deny', reason: 'Empty command.' };
  for (const rule of DENY_PATTERNS) {
    if (rule.pattern.test(trimmed)) return { decision: 'deny', reason: rule.reason };
  }
  // Redirection, substitution, grouping, script blocks or a lone & can write files or run hidden commands.
  if (hasShellMetacharacters(trimmed)) return { decision: 'ask' };
  return splitSegments(trimmed).every(isReadOnlySegment) ? { decision: 'readonly' } : { decision: 'ask' };
}

let cachedWindowsShell: string | undefined;

/** Redirected PowerShell output uses the OEM code page by default, which garbles diacritics; force UTF-8. */
const POWERSHELL_UTF8_PREFIX = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ';

function resolveShell(): { program: string; argsFor: (command: string) => string[]; name: string } {
  if (process.platform === 'win32') {
    if (!cachedWindowsShell) {
      try {
        execFileSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
        cachedWindowsShell = 'pwsh';
      } catch {
        cachedWindowsShell = 'powershell.exe';
      }
    }
    const program = cachedWindowsShell;
    return { program, name: program === 'pwsh' ? 'PowerShell 7 (pwsh)' : 'Windows PowerShell 5.1', argsFor: (command) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${POWERSHELL_UTF8_PREFIX}${command}`] };
  }
  const program = process.env.SHELL && /(?:ba|z)sh$/.test(process.env.SHELL) ? process.env.SHELL : '/bin/bash';
  return { program, name: program, argsFor: (command) => ['-c', command] };
}

export function describeShell(): string {
  return resolveShell().name;
}

export function capOutput(output: string, limit = SHELL_OUTPUT_CHAR_LIMIT): string {
  if (output.length <= limit) return output;
  const half = Math.floor(limit / 2);
  return `${output.slice(0, half)}\n\n... [${output.length - limit} characters truncated] ...\n\n${output.slice(-half)}`;
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(-child.pid, 'SIGTERM');
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }
}

function spawnShell(command: string, cwd: string): ChildProcess {
  const shell = resolveShell();
  const child = spawn(shell.program, shell.argsFor(command), agentSpawnOptions<SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>>({
    cwd,
    env: { ...process.env, CI: process.env.CI ?? '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', FORCE_COLOR: '0' },
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe']
  }));
  // Decode per stream so a multi-byte UTF-8 character split across two chunks is not turned into U+FFFD.
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  return child;
}

/** Runs one command in a real shell and returns combined stdout/stderr. */
export function runShell(command: string, cwd: string, timeoutMs = DEFAULT_SHELL_TIMEOUT_MS, signal?: AbortSignal): Promise<ShellResult> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let interrupted = false;
    let child: ChildProcess;
    try {
      child = spawnShell(command, cwd);
    } catch (error: any) {
      resolve({ exitCode: null, output: `Failed to start shell: ${error?.message || error}`, timedOut: false, interrupted: false });
      return;
    }
    const append = (chunk: Buffer | string) => {
      output += chunk.toString();
      if (output.length > SHELL_OUTPUT_CHAR_LIMIT * 4) output = capOutput(output, SHELL_OUTPUT_CHAR_LIMIT * 2);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, Math.min(Math.max(1000, timeoutMs), MAX_SHELL_TIMEOUT_MS));
    const onAbort = () => { interrupted = true; killTree(child); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (exitCode: number | null) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, output: capOutput(output), timedOut, interrupted });
    };
    child.on('error', (error) => { output += `\n${error.message}`; finish(null); });
    child.on('close', (code) => finish(code));
  });
}

interface BackgroundShell {
  id: string;
  /** The conversation that started it (its sub-agents share it): the Stop button ends that conversation's commands. */
  owner?: string;
  command: string;
  child: ChildProcess;
  output: string;
  readOffset: number;
  exitCode: number | null;
  running: boolean;
  startedAt: number;
}

/** Long-running commands (dev servers, watchers) that the agent polls with shell_output. */
export class BackgroundShellManager {
  private readonly shells = new Map<string, BackgroundShell>();
  private counter = 0;

  start(command: string, cwd: string, owner?: string): BackgroundShell {
    const id = `shell_${++this.counter}`;
    const child = spawnShell(command, cwd);
    const shell: BackgroundShell = { id, owner, command, child, output: '', readOffset: 0, exitCode: null, running: true, startedAt: Date.now() };
    const append = (chunk: Buffer | string) => {
      shell.output += chunk.toString();
      if (shell.output.length > 500000) {
        const drop = shell.output.length - 250000;
        shell.output = shell.output.slice(drop);
        shell.readOffset = Math.max(0, shell.readOffset - drop);
      }
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (error) => { shell.output += `\n${error.message}`; shell.running = false; });
    child.on('close', (code) => { shell.exitCode = code; shell.running = false; });
    this.shells.set(id, shell);
    return shell;
  }

  read(id: string, filter?: string): string {
    const shell = this.shells.get(id);
    if (!shell) throw new Error(`No background shell with id ${id}. Known shells: ${[...this.shells.keys()].join(', ') || '(none)'}`);
    let fresh = shell.output.slice(shell.readOffset);
    shell.readOffset = shell.output.length;
    if (filter) {
      const matcher = new RegExp(filter, 'i');
      fresh = fresh.split(/\r?\n/).filter((line) => matcher.test(line)).join('\n');
    }
    const status = shell.running ? 'running' : `exited with code ${shell.exitCode}`;
    return `<status>${status}</status>\n<output>\n${capOutput(fresh) || '(no new output)'}\n</output>`;
  }

  kill(id: string): string {
    const shell = this.shells.get(id);
    if (!shell) throw new Error(`No background shell with id ${id}.`);
    if (shell.running) killTree(shell.child);
    shell.running = false;
    return `Killed ${id} (${shell.command}).`;
  }

  killAll(): void {
    for (const shell of this.shells.values()) if (shell.running) killTree(shell.child);
  }

  /** Stops the running commands one conversation started; the others (other conversations, projects) go on. */
  killOwned(owner: string): number {
    let killed = 0;
    for (const shell of this.shells.values()) {
      if (!shell.running || shell.owner !== owner) continue;
      killTree(shell.child);
      shell.running = false;
      killed++;
    }
    return killed;
  }

  /** For the Background tasks panel: every command with its latest output (does not move the agent's read position). */
  list(): Array<{ id: string; command: string; running: boolean; exitCode: number | null; startedAt: number; output: string }> {
    return [...this.shells.values()].map((shell) => ({
      id: shell.id,
      command: shell.command,
      running: shell.running,
      exitCode: shell.exitCode,
      startedAt: shell.startedAt,
      output: shell.output.slice(-8000)
    }));
  }
}
