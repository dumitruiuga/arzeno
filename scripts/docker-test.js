#!/usr/bin/env node
/**
 * Starts the Arzeno server with Docker Compose and verifies it comes up healthy.
 *
 *   node scripts/docker-test.js [up|test|down]
 *
 *   up    -> docker compose up -d (builds the image on first run, then starts the services)
 *   test  -> up, then poll /healthz until the server answers (default)
 *   down  -> docker compose down
 *
 * The server is left running after a successful test; use "down" to stop it.
 */
const { spawnSync } = require('child_process');
const path = require('path');

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const target = args[0] || 'test';

function fail(message) {
  console.error(`\n✖ ${message}`);
  process.exit(1);
}

function run(command) {
  console.log(`\n> ${command}`);
  const result = spawnSync(command, { cwd: root, stdio: 'inherit', shell: true });
  if (result.status !== 0) fail(`"${command}" failed (exit ${result.status}).`);
}

async function waitHealthy(url, timeoutMs = 180000, intervalMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

async function main() {
  if (target === 'down') {
    run('docker compose down');
    console.log('\n✔ Compose stopped.');
    return;
  }

  // up (builds the image on first run)
  run('docker compose up -d');

  const url = 'http://127.0.0.1:8765/healthz';
  console.log(`\n> waiting for ${url} ...`);
  const healthy = await waitHealthy(url);
  if (!healthy) fail('the server did not become healthy in time. Check "docker logs arzeno".');
  console.log('\n✔ Arzeno is up and healthy.');
  console.log('  one-time password: docker logs arzeno');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
