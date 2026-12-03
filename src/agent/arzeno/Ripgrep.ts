import { spawn, SpawnOptionsWithStdioTuple, StdioNull, StdioPipe } from 'child_process';
import { agentSpawnOptions } from '../AgentRuntime';
import * as fs from 'fs';
import * as path from 'path';

/**
 * ripgrep support for Arzeno's grep/glob tools. VS Code ships rg, so the agent gets a fast,
 * asynchronous search (the extension host is never blocked) that is .gitignore-aware
 * and able to search hidden folders such as .github. When rg cannot be found the tools fall back to the
 * built-in JavaScript walker.
 */

let configuredPath: string | undefined;

/** Locates the rg binary bundled with VS Code (the layout differs between VS Code versions). */
export function findBundledRipgrep(appRoot: string): string | undefined {
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const platformDir = `${process.platform}-${process.arch}`;
  const candidates = [
    path.join(appRoot, 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', exe),
    path.join(appRoot, 'node_modules', '@vscode', 'ripgrep', 'bin', exe),
    path.join(appRoot, 'node_modules.asar.unpacked', '@vscode', 'ripgrep-universal', 'bin', platformDir, exe),
    path.join(appRoot, 'node_modules', '@vscode', 'ripgrep-universal', 'bin', platformDir, exe),
    path.join(appRoot, 'node_modules.asar.unpacked', 'vscode-ripgrep', 'bin', exe),
    path.join(appRoot, 'node_modules', 'vscode-ripgrep', 'bin', exe)
  ];
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

/** Sets (or clears) the rg binary used by the tools. Called once on activation with VS Code's bundled rg. */
export function configureRipgrep(rgPath: string | undefined): void {
  configuredPath = rgPath;
}

export function getRipgrepPath(): string | undefined {
  return configuredPath;
}

/**
 * Folders never searched (in addition to .gitignore): VCS metadata, dependency and build output, IDE caches.
 * Hidden folders that hold source or config (.github, .vscode, .husky...) stay searchable.
 */
export const RIPGREP_EXCLUDED_DIRS = [
  '.git', '.svn', '.hg', '.vs', '.idea', '.venv', 'venv', 'node_modules', 'bower_components', 'dist', 'out', 'build', 'coverage',
  '.next', '.nuxt', '.turbo', '.cache', '.parcel-cache', '.vite', '.kilo', 'target', 'bin', 'obj', '__pycache__'
];

export function excludedDirGlobs(): string[] {
  return RIPGREP_EXCLUDED_DIRS.flatMap((dir) => ['--glob', `!**/${dir}/**`]);
}

export interface RipgrepResult {
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

export function runRipgrep(args: string[], cwd: string, signal?: AbortSignal, timeoutMs = 60000): Promise<RipgrepResult> {
  const rg = configuredPath;
  if (!rg) return Promise.reject(new Error('ripgrep is not available'));
  return new Promise((resolve, reject) => {
    const child = spawn(rg, ['--no-config', '--no-require-git', ...args], agentSpawnOptions<SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>>({ cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let truncated = false;
    const stop = () => { try { child.kill(); } catch { /* already exited */ } };
    child.stdout.on('data', (chunk: Buffer) => {
      if (truncated) return;
      size += chunk.length;
      chunks.push(chunk);
      if (size > MAX_STDOUT_BYTES) { truncated = true; stop(); }
    });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 20000) stderr += chunk.toString(); });
    const timer = setTimeout(stop, timeoutMs);
    const onAbort = () => stop();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (error) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) { reject(new Error('Search interrupted by the user.')); return; }
      resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr, truncated });
    });
  });
}

/** rg exits with 2 on a pattern it cannot compile (e.g. JavaScript-only look-around); the JS engine can handle those. */
export function isRegexSyntaxError(result: RipgrepResult): boolean {
  return result.code === 2 && /regex parse error|error parsing regex|look-around|backreferences/i.test(result.stderr);
}
