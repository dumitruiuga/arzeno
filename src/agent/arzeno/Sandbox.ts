import { execFileSync } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { SandboxMode } from '../../types';

/**
 * Confines the shell commands the agent runs with bubblewrap (Linux, and so the Docker server): the whole file
 * system is readable, but only the project folder (workspace-write) or nothing but temp folders (read-only) can be
 * written. The network stays open. Windows and macOS have no such tool here: a mode other than 'off' refuses to run
 * commands there instead of pretending to confine them.
 */
export interface SandboxState { mode: SandboxMode; workspace: string }

let state: SandboxState = { mode: 'off', workspace: '' };

export function configureSandbox(mode: SandboxMode | undefined, workspace: string): void {
  state = { mode: mode === 'workspace-write' || mode === 'read-only' ? mode : 'off', workspace: path.resolve(workspace) };
}

export function sandboxMode(): SandboxMode {
  return state.mode;
}

let bwrapPath: string | null | undefined;

export function findBubblewrap(): string | null {
  if (bwrapPath !== undefined) return bwrapPath;
  if (process.platform !== 'linux') return (bwrapPath = null);
  try {
    bwrapPath = execFileSync('which', ['bwrap'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    bwrapPath = null;
  }
  return bwrapPath;
}

/** Why commands cannot run in the chosen mode on this machine, or undefined when they can. */
export function sandboxUnavailableReason(): string | undefined {
  if (state.mode === 'off') return undefined;
  if (process.platform !== 'linux') return `The sandbox (${state.mode}) needs Linux with bubblewrap; this system cannot confine commands. Set the sandbox to "off" in settings.json to run commands unconfined.`;
  if (!findBubblewrap()) return `The sandbox (${state.mode}) needs bubblewrap (bwrap), which is not installed. Install it (apt install bubblewrap) or set the sandbox to "off".`;
  return undefined;
}

/** The bwrap arguments that confine `program args` as the mode says. */
export function bubblewrapArguments(mode: Exclude<SandboxMode, 'off'>, workspace: string, program: string, args: string[], extraWritable: string[] = []): string[] {
  const result = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--die-with-parent', '--new-session'];
  if (mode === 'workspace-write') {
    for (const folder of [workspace, ...extraWritable]) result.push('--bind', folder, folder);
  }
  result.push('--chdir', workspace, '--', program, ...args);
  return result;
}

/** The program and arguments to start: unchanged when there is no sandbox, otherwise wrapped in bwrap. */
export function wrapForSandbox(program: string, args: string[], cwd: string, extraWritable: string[] = [os.tmpdir()]): { program: string; args: string[] } {
  const bwrap = state.mode === 'off' ? null : findBubblewrap();
  if (!bwrap || state.mode === 'off') return { program, args };
  const workspace = state.workspace || cwd;
  // A command run in a subfolder of the project keeps that folder as its working directory.
  const wrapped = bubblewrapArguments(state.mode, workspace, program, args, extraWritable.filter((folder) => folder !== '/tmp'));
  const chdir = wrapped.indexOf('--chdir');
  if (chdir >= 0) wrapped[chdir + 1] = cwd;
  return { program: bwrap, args: wrapped };
}
