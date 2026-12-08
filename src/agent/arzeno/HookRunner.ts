import { spawn } from 'child_process';
import { HookEntry, HooksConfig } from '../../types';
import { resolveShellForHooks } from './ShellRunner';

export type HookEvent = keyof HooksConfig;

export interface HookOutcome {
  /** Set when a hook exited with code 2: the action must not go ahead, and this is why (the hook's stderr). */
  blocked?: string;
  /** Text the hooks printed on stdout (exit code 0): extra context for the model after PostToolUse. */
  output: string;
  /** Hooks that failed in another way (non-zero exit other than 2, timeout): shown, never blocking. */
  warnings: string[];
}

const DEFAULT_TIMEOUT_S = 30;

export function hooksFor(config: HooksConfig | undefined, event: HookEvent, toolName?: string): HookEntry[] {
  const entries = config?.[event];
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry) => {
    if (!entry || typeof entry.command !== 'string' || !entry.command.trim()) return false;
    if (!entry.matcher || !toolName) return true;
    try { return new RegExp(`^(?:${entry.matcher})$`, 'i').test(toolName); } catch { return false; }
  });
}

function runOne(entry: HookEntry, payload: unknown, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const shell = resolveShellForHooks();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child;
    try {
      // PowerShell's -Command turns every exit code but 0 into 1; hooks signal by exit code, so pass it through.
      const command = process.platform === 'win32' ? `${entry.command}; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }` : entry.command;
      child = spawn(shell.program, shell.argsFor(command), {
        cwd,
        env: { ...process.env, ARZENO_PROJECT_DIR: cwd },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (error: any) {
      resolve({ code: null, stdout: '', stderr: error?.message || String(error), timedOut: false });
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { if (stdout.length < 20000) stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { if (stderr.length < 20000) stderr += chunk; });
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* already gone */ } }, Math.max(1, entry.timeout ?? DEFAULT_TIMEOUT_S) * 1000);
    child.on('error', (error) => { stderr += error.message; });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
    child.stdin.on('error', () => { /* the hook did not read its input */ });
    try { child.stdin.end(JSON.stringify(payload)); } catch { /* ignore */ }
  });
}

/** Runs every hook of an event in order; the first one that blocks ends the run. */
export async function runHooks(config: HooksConfig | undefined, event: HookEvent, payload: Record<string, unknown>, cwd: string, toolName?: string): Promise<HookOutcome> {
  const outcome: HookOutcome = { output: '', warnings: [] };
  for (const entry of hooksFor(config, event, toolName)) {
    const result = await runOne(entry, { hook_event_name: event, cwd, ...payload }, cwd);
    if (result.timedOut) { outcome.warnings.push(`Hook "${entry.command}" timed out.`); continue; }
    if (result.code === 2) {
      outcome.blocked = result.stderr.trim() || result.stdout.trim() || `Blocked by the hook "${entry.command}".`;
      return outcome;
    }
    if (result.code !== 0) {
      outcome.warnings.push(`Hook "${entry.command}" failed (exit ${result.code ?? 'unknown'}): ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
      continue;
    }
    if (result.stdout.trim()) outcome.output += `${outcome.output ? '\n' : ''}${result.stdout.trim()}`;
  }
  return outcome;
}
