import * as os from 'os';
import * as path from 'path';
import { SpawnOptions } from 'child_process';

/**
 * Process-wide settings of the agent that depend on where Arzeno runs. VS Code and the desktop app never set them,
 * so the defaults are the behaviour they have always had. The self-hosted server (one process, every project under
 * one folder) configures them once at startup with configureAgentRuntime().
 */
export interface AgentRuntimeConfig {
  /**
   * Server mode: no file outside this folder is ever accessible to the agent's file tools, and the user is not even
   * asked to allow one (the projects root; each project is a folder inside it).
   */
  jailRoot?: string;
  /** Scratch folder for write_temp_file and long attachments. Default: ARZENO_AGENT_TEMP or ~/.arzeno/temp. */
  tempRoot?: string;
  /** Applied to every process the agent starts: shell commands, MCP servers, ripgrep and the browser. */
  process?: AgentProcessConfig;
  /**
   * Gives a file or folder the agent's file tools created to the agent's user (the server runs as another user,
   * and the agent's shell must be able to change what its own write_file made).
   */
  ownForAgent?: (target: string) => void;
}

export interface AgentProcessConfig {
  /** Run as this user and group (Linux and macOS): the server keeps its own files out of the agent's reach. */
  uid?: number;
  gid?: number;
  /** Environment of the started process, from the one it would otherwise get (drop the server's own variables). */
  env?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}

let config: AgentRuntimeConfig = {};

export function configureAgentRuntime(next: AgentRuntimeConfig): void {
  config = {
    ...next,
    jailRoot: next.jailRoot ? path.resolve(next.jailRoot) : undefined,
    tempRoot: next.tempRoot ? path.resolve(next.tempRoot) : undefined
  };
}

/** Back to the defaults (tests). */
export function resetAgentRuntime(): void {
  config = {};
}

/** The folder the agent can never leave (server mode), or undefined (VS Code, desktop). */
export function agentJailRoot(): string | undefined {
  return config.jailRoot;
}

export function agentTempRoot(): string {
  if (config.tempRoot) return config.tempRoot;
  const fromEnv = process.env.ARZENO_AGENT_TEMP?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(os.homedir(), '.arzeno', 'temp');
}

/**
 * Called after the file tools created `target` (and, when given, the folders from `firstNewFolder` down to it):
 * hands them to the agent's user when one is configured. Best effort: a failure leaves them as they are.
 */
export function claimForAgent(target: string, firstNewFolder?: string): void {
  const own = config.ownForAgent;
  if (!own) return;
  const chain: string[] = [];
  if (firstNewFolder) {
    for (let folder = path.dirname(target); ; folder = path.dirname(folder)) {
      const relative = path.relative(firstNewFolder, folder);
      if (relative.startsWith('..') || path.isAbsolute(relative)) break;
      chain.unshift(folder);
      if (!relative || folder === path.dirname(folder)) break;
    }
  }
  for (const item of [...chain, target]) {
    try { own(item); } catch { /* best effort */ }
  }
}

/** Adds the configured user, group and environment to the options of a process the agent starts. */
export function agentSpawnOptions<T extends SpawnOptions>(options: T): T {
  const settings = config.process;
  if (!settings) return options;
  const result: T = { ...options };
  if (settings.env) result.env = settings.env({ ...(options.env || process.env) });
  if (process.platform !== 'win32') {
    if (settings.uid !== undefined) result.uid = settings.uid;
    if (settings.gid !== undefined) result.gid = settings.gid;
  }
  return result;
}

/** Environment of a process the agent starts, for launchers that take only an environment (MCP stdio). */
export function agentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return config.process?.env ? config.process.env({ ...env }) : env;
}

/**
 * For launchers that cannot switch user themselves (the MCP SDK spawns its servers): runs the program through
 * setpriv as the configured user and group. Unchanged when no user is configured or off Linux.
 */
export function agentCommand(command: string, args: string[], platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  const settings = config.process;
  if (platform !== 'linux' || !settings || (settings.uid === undefined && settings.gid === undefined)) return { command, args };
  const ids = [
    ...(settings.uid !== undefined ? [`--reuid=${settings.uid}`] : []),
    ...(settings.gid !== undefined ? [`--regid=${settings.gid}`, '--clear-groups'] : [])
  ];
  return { command: 'setpriv', args: [...ids, '--', command, ...args] };
}
