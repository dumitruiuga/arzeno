import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * Host-agnostic logging. The host (VS Code extension, desktop app) plugs in where log lines and user-facing
 * notices go with configureLogger(); without a host (tests, scripts) everything goes to the console.
 */
export interface LogSink {
  appendLine(line: string): void;
  notify?(level: 'info' | 'warning' | 'error', message: string): void;
  dispose?(): void;
}

let sink: LogSink | undefined;

export function configureLogger(next: LogSink | undefined): void {
  sink = next;
}

const MODEL_TRANSCRIPT_DIRECTORY = path.join(os.homedir(), '.arzeno/temp/model-transcripts');

const MODEL_TRANSCRIPT_SEPARATOR = '////// //////';

function serializeTranscriptValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) || String(value);
  } catch {
    return String(value);
  }
}

export class ModelTranscriptLogger {
  private readonly filePath: string;

  constructor(conversationId: string) {
    const safeConversationId = conversationId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown-conversation';
    this.filePath = path.join(MODEL_TRANSCRIPT_DIRECTORY, `${safeConversationId}.txt`);
  }

  append(label: string, value: unknown): void {
    try {
      fs.mkdirSync(MODEL_TRANSCRIPT_DIRECTORY, { recursive: true });
      const entry = [
        MODEL_TRANSCRIPT_SEPARATOR,
        new Date().toISOString(),
        label,
        serializeTranscriptValue(value),
        MODEL_TRANSCRIPT_SEPARATOR,
        ''
      ].join('\r\n');
      fs.appendFileSync(this.filePath, entry, 'utf8');
    } catch (error) {
      logError(`Could not write model transcript to ${this.filePath}`, error);
    }
  }
}

/**
 * Masks credentials that can end up in a log line (provider errors echo request headers, settings dumps hold keys).
 * The server writes its log to stdout, where `docker logs` shows it, so nothing secret may pass through here.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/((?:proxy-)?authorization["']?\s*[:=]\s*["']?)(?:(bearer|basic|token)\s+)?[^\s"',;}]+/gi, (_match, prefix: string, scheme?: string) => `${prefix}${scheme ? `${scheme} ` : ''}[redacted]`)
    .replace(/((?:set-)?cookie["']?\s*[:=]\s*)[^\n]+/gi, '$1[redacted]')
    .replace(/(["']?\b(?:api[_-]?key|x-api-key|password|secret|access_token|refresh_token|token)["']?\s*[:=]\s*["']?)([^\s"',&}]+)/gi, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-[redacted]');
}

export function log(message: string): void {
  const line = redactSecrets(`[Arzeno] ${message}`);
  sink?.appendLine(line);
  // eslint-disable-next-line no-console
  console.log(line);
}

export function logError(message: string, error?: unknown): void {
  const detail = error instanceof Error ? `${error.message}\n${error.stack || ''}` : error ? String(error) : '';
  const line = redactSecrets(`[Arzeno] ERROR: ${message}${detail ? `\n${detail}` : ''}`);
  sink?.appendLine(line);
  // eslint-disable-next-line no-console
  console.error(line);
}

export function disposeLogger(): void {
  sink?.dispose?.();
  sink = undefined;
}

export function showError(title: string, message: string): void {
  sink?.notify?.('error', `${title}: ${message}`);
}

export function showInfo(title: string, message: string): void {
  sink?.notify?.('info', `${title}: ${message}`);
}

export function showWarning(message: string): void {
  sink?.notify?.('warning', message);
}
