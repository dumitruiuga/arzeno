#!/usr/bin/env node
/**
 * Compares Arzeno's modes on the same tasks, with the same model: `node scripts/compare-modes.js tasks.json`.
 * Needs a built CLI (npm run build:cli) and a configured model (same settings as `arzeno run`).
 *
 * tasks.json: { "fixture": "path/to/folder", "modes": ["agent", "builtin:lite"],
 *               "tasks": [ { "name": "add-test", "prompt": "...", "check": "npm test --silent" } ] }
 * Every run works on a fresh copy of the fixture folder; "check" is a shell command that must exit 0 afterwards.
 * Prints one line per run and a summary per mode: success, seconds, final context tokens, fixed prompt tokens.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const file = process.argv[2];
if (!file) { console.error('usage: node scripts/compare-modes.js tasks.json'); process.exit(2); }
const config = JSON.parse(fs.readFileSync(file, 'utf8'));
const cli = path.join(__dirname, '..', 'out', 'server', 'arzeno.js');
const modes = config.modes || ['agent', 'builtin:lite'];
const totals = Object.fromEntries(modes.map((mode) => [mode, { runs: 0, ok: 0, seconds: 0, context: 0, fixed: 0 }]));

for (const task of config.tasks) {
  for (const mode of modes) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arz-cmp-'));
    fs.cpSync(path.resolve(path.dirname(file), config.fixture), dir, { recursive: true });
    const run = spawnSync(process.execPath, [cli, 'run', task.prompt, '--cwd', dir, '--mode', mode, '--yes', '--json'], { encoding: 'utf8', timeout: (config.timeoutSeconds || 900) * 1000 });
    let done = {};
    for (const line of (run.stdout || '').split('\n')) { try { const event = JSON.parse(line); if (event.type === 'done') done = event; } catch { /* not JSON */ } }
    const check = spawnSync(task.check, { cwd: dir, shell: true, encoding: 'utf8', timeout: 300000 });
    const ok = check.status === 0 && !done.failed;
    const total = totals[mode];
    total.runs++; total.ok += ok ? 1 : 0; total.seconds += done.seconds || 0; total.context += done.contextTokens || 0; total.fixed += (done.systemTokens || 0) + (done.toolTokens || 0);
    console.log(`${task.name.padEnd(24)} ${mode.padEnd(14)} ${ok ? 'PASS' : 'FAIL'}  ${String(done.seconds ?? '?').padStart(6)}s  context ${done.contextTokens ?? '?'}  fixed ${(done.systemTokens || 0) + (done.toolTokens || 0)}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log('\nmode            passed  avg seconds  avg final context  fixed prompt+tools');
for (const mode of modes) {
  const t = totals[mode];
  console.log(`${mode.padEnd(15)} ${t.ok}/${t.runs}     ${(t.seconds / t.runs).toFixed(1).padStart(8)}     ${String(Math.round(t.context / t.runs)).padStart(10)}         ${Math.round(t.fixed / t.runs)}`);
}
