import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ToolMetricEntry {
  [key: string]: unknown;
  host: string;
  project: string;
  conversationId: string;
  tool: string;
  durationMs: number;
  success: boolean;
  /** How the tool ended: ok, error, timeout or abort. */
  outcome: 'ok' | 'error' | 'timeout' | 'aborted';
}

export interface ModelMetricEntry {
  [key: string]: unknown;
  host: string;
  project: string;
  conversationId: string;
  provider: string;
  model: string;
  durationMs: number;
  promptTokens?: number;
  completionTokens?: number;
  costUsd?: number;
  /** Running total of costUsd for the session, so a reader can see spend without summing lines. */
  sessionCostUsd?: number;
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;

/**
 * Append-only JSONL record of tool and model runs: one line per tool execution or model request, so latency,
 * success rate and token/cost spend can be inspected later with any text tool. Files roll over to `<name>.1` at
 * 10 MB. Writing never throws: a full disk must not stop the agent, only the record.
 */
export class TelemetryLog {
  constructor(
    private readonly toolsFile: string = path.join(os.homedir(), '.arzeno', 'metrics', 'tools.jsonl'),
    private readonly modelsFile: string = path.join(os.homedir(), '.arzeno', 'metrics', 'models.jsonl')
  ) {}

  get toolsPath(): string { return this.toolsFile; }
  get modelsPath(): string { return this.modelsFile; }

  recordTool(entry: ToolMetricEntry): void {
    this.append(this.toolsFile, entry);
  }

  recordModel(entry: ModelMetricEntry): void {
    this.append(this.modelsFile, entry);
  }

  private append(file: string, entry: Record<string, unknown>): void {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (fs.statSync(file).size > MAX_FILE_BYTES) fs.renameSync(file, `${file}.1`);
      } catch { /* no file yet */ }
      fs.appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch { /* the record is best-effort */ }
  }
}