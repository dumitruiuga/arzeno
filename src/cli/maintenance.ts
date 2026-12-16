import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { AppSettings, DEFAULT_SETTINGS } from '../types';

/**
 * Offline maintenance for the Arzeno command line, with no API calls and no cost:
 *
 *   arzeno doctor            environment and settings self-check (git, shell, node, config, disk)
 *   arzeno gc [--days N]     reclaim disk under ~/.arzeno (old transcripts, rotated audit logs); --dry-run to preview
 *   arzeno trace [ID]        what each model call of a conversation was sent and got back; --request N prints one
 *
 * Everything reads the files the app already writes (~/.arzeno). Nothing here is shown to the model.
 */

/** Options parsed from the command line for doctor, gc and trace. */
export interface MaintenanceOptions {
  command: 'doctor' | 'gc' | 'trace';
  days: number;
  dryRun: boolean;
  json: boolean;
  /** Conversation id for trace (a transcript file name without .txt); the most recent when unset. */
  id?: string;
  /** Print the full request of this entry instead of the summary table. */
  request?: number;
}

export const MAINTENANCE_USAGE = [
  'Usage: arzeno doctor | gc | trace',
  '  doctor                 offline self-check: git, shell, node, settings, providers, disk (no API calls)',
  '  gc [--days N]          remove transcripts and rotated audit logs older than N days (default 7); --dry-run previews',
  '  trace [ID]             model calls of a conversation; ID picks one, otherwise the most recent transcript',
  '    --request N          print entry N exactly as recorded instead of the summary',
  '  --json                 machine-readable output; --days and --dry-run tune gc'
].join('\n');

const TRANSCRIPTS_RELATIVE = path.join('temp', 'model-transcripts');
const AUDIT_RELATIVE = 'audit';
const WORKSPACES_RELATIVE = 'workspaces';
const DEFAULT_GC_DAYS = 7;

/** Resolve the ~/.arzeno folder for a command, honouring an explicit home (tests pass a temporary one). */
export function arzenoHome(home = os.homedir()): string {
  return path.join(home, '.arzeno');
}

/** Find an executable on PATH, or where npm puts global programs; best-effort, never throws. */
function findInPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const separator = process.platform === 'win32' ? ';' : ':';
  const paths = (env.PATH || '').split(separator).filter(Boolean);
  for (const dir of paths) {
    const candidate = path.join(dir, name);
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* not here */ }
  }
  return undefined;
}

/** Total size of a folder in bytes, best-effort (unreadable entries count as zero). */
export function directorySize(target: string): number {
  let total = 0;
  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else { try { total += fs.statSync(full).size; } catch { /* gone */ } }
    }
  };
  walk(target);
  return total;
}

/** Human-readable bytes, e.g. "12.3 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** Parse ~/.arzeno/settings.json without mutating it, so doctor can report what is actually stored. */
export function readSettingsFile(home = os.homedir()): { settings?: AppSettings; error?: string } {
  const file = path.join(arzenoHome(home), 'settings.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<AppSettings>;
    const known = Object.fromEntries(Object.entries(raw).filter(([key]) => key in DEFAULT_SETTINGS)) as Partial<AppSettings>;
    return { settings: { ...DEFAULT_SETTINGS, ...known } as AppSettings };
  } catch (error: any) {
    if (!fs.existsSync(file)) return { error: 'no settings file yet (run the app once)' };
    return { error: `settings.json is not valid JSON: ${error.message}` };
  }
}

/** Whether an API key is available for a provider: an environment override, else a stored key. */
function providerKeyAvailable(provider: AppSettings['providers'][number], settings: AppSettings, env: NodeJS.ProcessEnv): boolean {
  const override = env[`ARZENO_API_KEY_${provider.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] || (provider.id === settings.activeProviderId ? env.ARZENO_API_KEY : undefined);
  return Boolean(override || provider.apiKey);
}

/** One doctor row: a pass/fail/warn mark plus a detail line. */
interface DoctorRow { ok: boolean | null; label: string; detail: string; }

/** Offline environment and settings self-check. Returns the rows and whether anything failed. */
export function runDoctor(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): { rows: DoctorRow[]; ok: boolean } {
  const rows: DoctorRow[] = [];
  const push = (ok: boolean | null, label: string, detail: string) => rows.push({ ok, label, detail });

  // git: needed for snapshots and file indexing.
  const git = findInPath('git', env);
  if (git) {
    const version = spawnSync(git, ['--version'], { encoding: 'utf8', timeout: 5000 }).stdout?.trim();
    push(true, 'git', version || git);
  } else {
    push(null, 'git', 'not found on PATH (snapshots and indexing disabled)');
  }

  // shell: bash or sh.
  const shell = findInPath('bash', env) || findInPath('sh', env);
  push(Boolean(shell), 'shell', shell || 'neither bash nor sh found on PATH');

  // node runtime.
  push(true, 'node', process.version);

  // settings file and providers.
  const { settings, error } = readSettingsFile(home);
  if (error) {
    push(false, 'settings', error);
  } else if (settings) {
    const active = settings.providers.find((provider) => provider.id === settings.activeProviderId);
    if (!active) push(false, 'providers', `active provider "${settings.activeProviderId}" is not configured`);
    else {
      const key = providerKeyAvailable(active, settings, env);
      push(key, 'providers', `${active.name} (${active.model}) — ${key ? 'API key present' : 'no API key (set ARZENO_API_KEY)'}`);
    }
  }

  // private file permissions under ~/.arzeno.
  const root = arzenoHome(home);
  const open: string[] = [];
  const checkPerms = (target: string) => {
    try { if ((fs.statSync(target).mode & 0o077) !== 0) open.push(path.relative(root, target)); } catch { /* gone */ }
  };
  for (const relative of [TRANSCRIPTS_RELATIVE, AUDIT_RELATIVE, WORKSPACES_RELATIVE]) {
    const dir = path.join(root, relative);
    if (!fs.existsSync(dir)) continue;
    checkPerms(dir);
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* unreadable */ }
    for (const entry of entries) if (entry.isFile()) checkPerms(path.join(dir, entry.name));
  }
  const shown = open.slice(0, 5).join(', ');
  push(open.length === 0, 'permissions', open.length ? `too open (chmod 600): ${shown}${open.length > 5 ? ` (+${open.length - 5} more)` : ''}` : 'private files are owner-only');

  // disk usage under ~/.arzeno.
  const sizes = [TRANSCRIPTS_RELATIVE, AUDIT_RELATIVE, WORKSPACES_RELATIVE].map((relative) => ({ relative, bytes: directorySize(path.join(root, relative)) }));
  const total = sizes.reduce((sum, item) => sum + item.bytes, 0);
  const parts = sizes.filter((item) => item.bytes > 0).map((item) => `${item.relative} ${formatBytes(item.bytes)}`).join(', ');
  push(total > 1_000_000_000 ? null : true, 'disk', `${formatBytes(total)}${parts ? ` (${parts})` : ' (empty)'}`);

  return { rows, ok: rows.every((row) => row.ok !== false) };
}

/** One gc action: what would be removed and how much it is worth. */
export interface GcAction { label: string; bytes: number; target: string; }

/** Reclaim disk under ~/.arzeno: transcripts and rotated audit logs older than `days`. --dryRun previews. */
export function runGc(options: Pick<MaintenanceOptions, 'days' | 'dryRun'>, home = os.homedir()): { actions: GcAction[]; freed: number; dryRun: boolean } {
  const root = arzenoHome(home);
  const cutoff = Date.now() - Math.max(0, options.days) * 86_400_000;
  const actions: GcAction[] = [];
  const consider = (target: string, label: string) => {
    let stat: fs.Stats;
    try { stat = fs.statSync(target); } catch { return; }
    if (stat.mtimeMs >= cutoff) return;
    actions.push({ label, bytes: stat.isDirectory() ? directorySize(target) : stat.size, target });
  };

  // old model transcripts.
  const transcripts = path.join(root, TRANSCRIPTS_RELATIVE);
  if (fs.existsSync(transcripts)) {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(transcripts, { withFileTypes: true }); } catch { /* unreadable */ }
    for (const entry of entries) consider(path.join(transcripts, entry.name), path.join(TRANSCRIPTS_RELATIVE, entry.name));
  }

  // rotated audit logs (approvals.jsonl.1 and older).
  const audit = path.join(root, AUDIT_RELATIVE);
  if (fs.existsSync(audit)) {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(audit, { withFileTypes: true }); } catch { /* unreadable */ }
    for (const entry of entries) if (/\.jsonl\.\d+$/.test(entry.name)) consider(path.join(audit, entry.name), path.join(AUDIT_RELATIVE, entry.name));
  }

  const freed = actions.reduce((sum, action) => sum + action.bytes, 0);
  if (!options.dryRun) {
    for (const action of actions) {
      try { fs.rmSync(action.target, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
  return { actions, freed, dryRun: options.dryRun };
}

/** One parsed transcript entry: a timestamp, a label and its recorded value. */
export interface TranscriptEntry { ts: string; label: string; value: string; }

/** Split a model-transcript file into entries on the '////// //////' separator Logger writes. */
export function parseTranscript(text: string): TranscriptEntry[] {
  const separator = '////// //////';
  const lines = text.split('\r\n');
  const entries: TranscriptEntry[] = [];
  let buffer: string[] = [];
  const flush = () => {
    if (buffer.length >= 3) entries.push({ ts: buffer[0], label: buffer[1], value: buffer.slice(2).join('\n') });
    buffer = [];
  };
  for (const line of lines) {
    if (line === separator) { flush(); continue; }
    buffer.push(line);
  }
  return entries;
}

/** The transcript files under ~/.arzeno/temp/model-transcripts, newest first. */
export function listTranscripts(home = os.homedir()): { id: string; file: string; mtimeMs: number }[] {
  const dir = path.join(arzenoHome(home), TRANSCRIPTS_RELATIVE);
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.txt'))
    .map((entry) => {
      const file = path.join(dir, entry.name);
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* gone */ }
      return { id: entry.name.replace(/\.txt$/, ''), file, mtimeMs };
    })
    .filter((file) => file.mtimeMs > 0);
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Summarise one transcript: per-entry outcome lines, or the full value of --request N. */
export function runTrace(options: Pick<MaintenanceOptions, 'id' | 'request'>, home = os.homedir()): { id: string; entries: TranscriptEntry[]; error?: string } {
  const files = listTranscripts(home);
  if (files.length === 0) return { id: options.id || '', entries: [], error: 'no transcripts yet (run the app once)' };
  const chosen = options.id ? files.find((file) => file.id === options.id) : files[0];
  if (!chosen) return { id: options.id || '', entries: [], error: `no transcript "${options.id}" (see \`arzeno trace\` for the list)` };
  let text = '';
  try { text = fs.readFileSync(chosen.file, 'utf8'); } catch { return { id: chosen.id, entries: [], error: 'transcript is not readable' }; }
  const entries = parseTranscript(text);
  if (options.request !== undefined && (options.request < 1 || options.request > entries.length)) {
    return { id: chosen.id, entries, error: `no entry ${options.request}; this transcript has ${entries.length}` };
  }
  return { id: chosen.id, entries };
}

/** Parse a maintenance command line; returns options, or an error string for the caller to print. */
export function parseMaintenanceArgs(argv: string[]): MaintenanceOptions | string {
  const args = [...argv];
  const command = args.shift() as MaintenanceOptions['command'];
  if (command !== 'doctor' && command !== 'gc' && command !== 'trace') return `Unknown maintenance command "${args[0] ?? command}".`;
  const options: MaintenanceOptions = { command, days: DEFAULT_GC_DAYS, dryRun: false, json: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const value = () => {
      const next = args[++index];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      return next;
    };
    try {
      if (arg === '--days') options.days = Number(value());
      else if (arg === '--dry-run' || arg === '-n') options.dryRun = true;
      else if (arg === '--json') options.json = true;
      else if (arg === '--request') options.request = Number(value());
      else if (arg.startsWith('--')) return `Unknown option ${arg}.`;
      else if (command === 'trace' && options.id === undefined) options.id = arg;
      else return `Unexpected argument "${arg}".`;
    } catch (error: any) {
      return error.message;
    }
  }
  if (!Number.isFinite(options.days) || options.days < 0) return '--days must be a non-negative number.';
  return options;
}

/** Run a maintenance command and write its result to stdout/stderr. Returns the process exit code. */
export function executeMaintenance(options: MaintenanceOptions, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): number {
  const write = (text: string) => process.stdout.write(`${text}\n`);
  if (options.command === 'doctor') {
    const { rows, ok } = runDoctor(env, home);
    if (options.json) {
      write(JSON.stringify({ command: 'doctor', ok, rows: rows.map((row) => ({ label: row.label, status: row.ok === true ? 'pass' : row.ok === false ? 'fail' : 'warn', detail: row.detail })) }));
    } else {
      for (const row of rows) write(`  ${row.ok === true ? '✓' : row.ok === false ? '✗' : '!'} ${row.label.padEnd(12)} ${row.detail}`);
    }
    return ok ? 0 : 1;
  }

  if (options.command === 'gc') {
    const { actions, freed, dryRun } = runGc(options, home);
    if (options.json) {
      write(JSON.stringify({ command: 'gc', dryRun, freed, actions: actions.map((action) => ({ label: action.label, bytes: action.bytes })) }));
    } else if (actions.length === 0) {
      write(`Nothing to clean (threshold: ${options.days} days).`);
    } else {
      for (const action of actions) write(`  ${dryRun ? 'would remove' : 'removed'} ${action.label} (${formatBytes(action.bytes)})`);
      write(`${dryRun ? 'Would free' : 'Freed'} ${formatBytes(freed)}.`);
    }
    return 0;
  }

  // trace
  const { id, entries, error } = runTrace(options, home);
  if (error) { process.stderr.write(`${error}\n`); return 1; }
  if (options.request !== undefined) {
    const entry = entries[options.request - 1];
    write(entry.value);
    return 0;
  }
  if (options.json) {
    write(JSON.stringify({ command: 'trace', id, entries: entries.map((entry) => ({ ts: entry.ts, label: entry.label, bytes: Buffer.byteLength(entry.value) })) }));
    return 0;
  }
  write(`${id} · ${entries.length} entries`);
  for (const [index, entry] of entries.entries()) {
    let detail = `${entry.value.length} chars`;
    if (entry.label === 'MODEL RESPONSE') {
      try {
        const parsed = JSON.parse(entry.value) as { metrics?: { promptTokens?: number; completionTokens?: number } };
        detail = `in ${parsed.metrics?.promptTokens ?? '?'} · out ${parsed.metrics?.completionTokens ?? '?'}`;
      } catch { /* keep char count */ }
    }
    write(`  ${String(index + 1).padStart(3)}  ${entry.ts}  ${entry.label.padEnd(14)} ${detail}`);
  }
  write('arzeno trace ID --request N prints an entry exactly as recorded.');
  return 0;
}
