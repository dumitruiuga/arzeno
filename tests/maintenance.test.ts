import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  arzenoHome, directorySize, executeMaintenance, formatBytes, listTranscripts, parseMaintenanceArgs,
  parseTranscript, runDoctor, runGc, runTrace
} from '../src/cli/maintenance';

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-maint-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe('parseMaintenanceArgs', () => {
  it('parses a maintenance command with options', () => {
    expect(parseMaintenanceArgs(['gc', '--days', '3', '--dry-run'])).toMatchObject({ command: 'gc', days: 3, dryRun: true });
    expect(parseMaintenanceArgs(['trace', 'abc123', '--request', '2'])).toMatchObject({ command: 'trace', id: 'abc123', request: 2 });
    expect(parseMaintenanceArgs(['doctor'])).toMatchObject({ command: 'doctor' });
  });
  it('rejects unknown commands and options', () => {
    expect(parseMaintenanceArgs(['bogus'])).toMatch(/Unknown maintenance command/);
    expect(parseMaintenanceArgs(['gc', '--nope'])).toMatch(/Unknown option/);
    expect(parseMaintenanceArgs(['gc', '--days'])).toMatch(/needs a value/);
  });
});

describe('formatBytes and directorySize', () => {
  it('formats bytes readably', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });
  it('sums a folder recursively', () => {
    write(path.join(home, 'a.txt'), '12345');
    write(path.join(home, 'sub', 'b.txt'), '6789');
    expect(directorySize(home)).toBe(9);
  });
});

describe('parseTranscript', () => {
  it('splits entries on the separator', () => {
    const sep = '////// //////';
    const text = [sep, '2026-01-01T00:00:00.000Z', 'MODEL REQUEST', '{"a":1}', sep, '', sep, '2026-01-01T00:00:01.000Z', 'MODEL RESPONSE', '{"b":2}', sep, ''].join('\r\n');
    const entries = parseTranscript(text);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ ts: '2026-01-01T00:00:00.000Z', label: 'MODEL REQUEST', value: '{"a":1}' });
    expect(entries[1].label).toBe('MODEL RESPONSE');
  });
});

describe('runGc', () => {
  it('removes transcripts older than the cutoff and previews with dryRun', () => {
    const old = new Date(Date.now() - 30 * 86_400_000);
    const fresh = new Date();
    write(path.join(arzenoHome(home), 'temp', 'model-transcripts', 'old.txt'), 'x'.repeat(100));
    write(path.join(arzenoHome(home), 'temp', 'model-transcripts', 'new.txt'), 'y');
    fs.utimesSync(path.join(arzenoHome(home), 'temp', 'model-transcripts', 'old.txt'), old, old);
    fs.utimesSync(path.join(arzenoHome(home), 'temp', 'model-transcripts', 'new.txt'), fresh, fresh);

    const preview = runGc({ days: 7, dryRun: true }, home);
    expect(preview.dryRun).toBe(true);
    expect(preview.actions.map((action) => action.label)).toEqual([path.join('temp', 'model-transcripts', 'old.txt')]);
    expect(fs.existsSync(path.join(arzenoHome(home), 'temp', 'model-transcripts', 'old.txt'))).toBe(true);

    const real = runGc({ days: 7, dryRun: false }, home);
    expect(real.freed).toBe(100);
    expect(fs.existsSync(path.join(arzenoHome(home), 'temp', 'model-transcripts', 'old.txt'))).toBe(false);
    expect(fs.existsSync(path.join(arzenoHome(home), 'temp', 'model-transcripts', 'new.txt'))).toBe(true);
  });

  it('removes rotated audit logs only', () => {
    write(path.join(arzenoHome(home), 'audit', 'approvals.jsonl'), '{}\n');
    write(path.join(arzenoHome(home), 'audit', 'approvals.jsonl.1'), 'old\n');
    const old = new Date(Date.now() - 30 * 86_400_000);
    fs.utimesSync(path.join(arzenoHome(home), 'audit', 'approvals.jsonl.1'), old, old);
    const result = runGc({ days: 7, dryRun: false }, home);
    expect(result.actions.map((action) => action.label)).toEqual([path.join('audit', 'approvals.jsonl.1')]);
    expect(fs.existsSync(path.join(arzenoHome(home), 'audit', 'approvals.jsonl'))).toBe(true);
  });
});

describe('runTrace and listTranscripts', () => {
  it('lists transcripts newest first and traces one', () => {
    const dir = path.join(arzenoHome(home), 'temp', 'model-transcripts');
    write(path.join(dir, 'a.txt'), ['////// //////', '2026-01-01T00:00:00.000Z', 'MODEL REQUEST', '{"q":"hi"}', '////// //////', ''].join('\r\n'));
    const older = new Date(Date.now() - 86_400_000);
    fs.utimesSync(path.join(dir, 'a.txt'), older, older);
    write(path.join(dir, 'b.txt'), ['////// //////', '2026-01-02T00:00:00.000Z', 'MODEL RESPONSE', '{"c":1}', '////// //////', ''].join('\r\n'));

    const files = listTranscripts(home);
    expect(files.map((file) => file.id)).toEqual(['b', 'a']);

    const trace = runTrace({ id: undefined, request: undefined }, home);
    expect(trace.id).toBe('b');
    expect(trace.entries[0].label).toBe('MODEL RESPONSE');

    const chosen = runTrace({ id: 'a', request: 1 }, home);
    expect(chosen.id).toBe('a');
    expect(chosen.entries[0].value).toBe('{"q":"hi"}');
  });

  it('reports an out-of-range request', () => {
    write(path.join(arzenoHome(home), 'temp', 'model-transcripts', 'a.txt'), ['////// //////', '2026-01-01T00:00:00.000Z', 'MODEL REQUEST', '{}', '////// //////', ''].join('\r\n'));
    const trace = runTrace({ id: 'a', request: 9 }, home);
    expect(trace.error).toMatch(/no entry 9/);
  });
});

describe('runDoctor', () => {
  it('flags a missing settings file and reports disk usage', () => {
    const { rows, ok } = runDoctor(process.env, home);
    const settings = rows.find((row) => row.label === 'settings');
    expect(settings?.ok).toBe(false);
    expect(rows.some((row) => row.label === 'disk')).toBe(true);
    expect(ok).toBe(false);
  });

  it('passes when a configured provider has a key', () => {
    write(path.join(arzenoHome(home), 'settings.json'), JSON.stringify({ activeProviderId: 'p1', providers: [{ id: 'p1', name: 'P', type: 'OpenAI', baseUrl: 'https://x', model: 'm', apiKey: 'sk-test' }] }));
    const { rows } = runDoctor({ ARZENO_API_KEY: '' }, home);
    const providers = rows.find((row) => row.label === 'providers');
    expect(providers?.ok).toBe(true);
  });
});

describe('executeMaintenance', () => {
  it('returns exit codes for doctor, gc and trace', () => {
    write(path.join(arzenoHome(home), 'temp', 'model-transcripts', 'a.txt'), ['////// //////', '2026-01-01T00:00:00.000Z', 'MODEL REQUEST', '{}', '////// //////', ''].join('\r\n'));
    const logs: string[] = [];
    const original = process.stdout.write;
    process.stdout.write = ((text: string) => { logs.push(text); return true; }) as typeof process.stdout.write;
    try {
      expect(executeMaintenance({ command: 'trace', days: 7, dryRun: false, json: false }, process.env, home)).toBe(0);
      expect(executeMaintenance({ command: 'gc', days: 7, dryRun: true, json: false }, process.env, home)).toBe(0);
    } finally {
      process.stdout.write = original;
    }
    expect(logs.join('')).toMatch(/entries/);
  });
});
