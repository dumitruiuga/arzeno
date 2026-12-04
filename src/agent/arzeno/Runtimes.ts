import * as fs from 'fs';
import * as path from 'path';

/** Commands the agent often reaches for; the system prompt says which of them this machine has. */
const COMMON_COMMANDS = ['node', 'npm', 'npx', 'git', 'curl', 'python3', 'python', 'pip3', 'pip', 'deno', 'bun', 'go', 'java', 'dotnet', 'php', 'ruby', 'cargo'];

export interface Runtimes {
  found: string[];
  missing: string[];
}

let cached: { key: string; runtimes: Runtimes } | undefined;

/** Whether an executable with this name is on PATH (with the PATHEXT extensions on Windows). */
function onPath(command: string, dirs: string[], extensions: string[]): boolean {
  for (const dir of dirs) {
    for (const extension of extensions) {
      try {
        const candidate = path.join(dir, command + extension);
        // The Windows Store "python" aliases only open the Store: they are not an installed Python.
        if (/[\\/]WindowsApps$/i.test(dir) && /^python/i.test(command)) continue;
        if (fs.statSync(candidate).isFile()) return true;
      } catch {
        /* not here */
      }
    }
  }
  return false;
}

/**
 * Which of the common commands (node, python3, git…) are installed, looked up on PATH without running
 * anything. Models assume python3 exists; telling them what is there saves failed commands and attempts
 * to install system packages. Cached until PATH changes.
 */
export function detectRuntimes(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Runtimes {
  const pathValue = env.PATH || env.Path || '';
  const key = `${platform}|${pathValue}`;
  if (cached?.key === key) return cached.runtimes;
  const dirs = pathValue.split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const extensions = platform === 'win32' ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').toLowerCase().split(';').filter(Boolean) : [''];
  const found: string[] = [];
  const missing: string[] = [];
  for (const command of COMMON_COMMANDS) (onPath(command, dirs, extensions) ? found : missing).push(command);
  cached = { key, runtimes: { found, missing } };
  return cached.runtimes;
}

/** A command that serves the current folder on a port, using what is installed; undefined when nothing fits. */
export function staticServerCommand(runtimes: Runtimes, port = 8000): string | undefined {
  if (runtimes.found.includes('python3')) return `python3 -m http.server ${port}`;
  if (runtimes.found.includes('python')) return `python -m http.server ${port}`;
  if (runtimes.found.includes('npx')) return `npx --yes http-server -p ${port}`;
  return undefined;
}

/** The advice given when the agent reaches for a reserved port: what it can do instead on this machine. */
export function servePageAdvice(runtimes: Runtimes): string {
  const server = staticServerCommand(runtimes);
  return `open a static page as file:///absolute/path/index.html${server ? `, or serve it on another port (for example ${server} in the project folder, then open localhost:8000/index.html)` : ''}`;
}
