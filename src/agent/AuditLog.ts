import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface AuditEntry {
  /** Who: the signed-in user on the server, the OS user elsewhere. */
  actor?: string;
  host: string;
  project: string;
  conversationId: string;
  tool: string;
  parameters: Record<string, unknown>;
  decision: 'approved' | 'denied';
  /** What decided it: a rule, auto-approve, an earlier "allow for this session", or the user's own click. */
  via: string;
  feedback?: string;
  /** How long the user took to answer, when the user decided. */
  waitedMs?: number;
}

const SECRET_KEY = /token|password|passwd|secret|api[_-]?key|authorization|credential/i;
const MAX_VALUE = 500;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Parameters as stored: long text cut short, anything that looks like a secret replaced. */
export function sanitizeParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const clean = (value: unknown, key = ''): unknown => {
    if (SECRET_KEY.test(key)) return '[redacted]';
    if (typeof value === 'string') return value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}… (${value.length} characters)` : value;
    if (Array.isArray(value)) return value.slice(0, 20).map((item) => clean(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 30).map(([k, v]) => [k, clean(v, k)]));
    return value;
  };
  return clean(parameters) as Record<string, unknown>;
}

/**
 * An append-only record of every decision about a tool that changes things: one JSON object per line, so it can be
 * read with any text tool (or `jq`). The file rolls over to `<name>.1` at 10 MB. Writing never throws: a full disk
 * must not stop the agent, only the record.
 */
export class AuditLog {
  constructor(private readonly file: string = path.join(os.homedir(), '.arzeno', 'audit', 'approvals.jsonl')) {}

  get path(): string {
    return this.file;
  }

  record(entry: AuditEntry): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      try {
        if (fs.statSync(this.file).size > MAX_FILE_BYTES) fs.renameSync(this.file, `${this.file}.1`);
      } catch { /* no file yet */ }
      const line = JSON.stringify({ time: new Date().toISOString(), ...entry, parameters: sanitizeParameters(entry.parameters) });
      fs.appendFileSync(this.file, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch { /* the record is best-effort */ }
  }
}
