#!/usr/bin/env node
// Publishes a new Arzeno version: checks, version bump in package.json, commit, push of main, then the tag v<version>.
// The tag starts the Release workflow (desktop installers, extension, server image) on GitHub.
//
//   npm run release -- --version 0.9.1
//   npm run release -- --version 0.9.1 --dry-run        (checks and plan only, changes nothing)
//   npm run release -- --version 0.9.1 --skip-tests     (type checks only)
//   npm run release -- --version 0.9.1 --message "text" (commit message, default "Arzeno <version>")
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const packagePath = path.join(root, 'package.json');

function parseArgs(list) {
  const options = { dryRun: false, skipTests: false };
  for (let index = 0; index < list.length; index++) {
    const item = list[index];
    if (item === '--dry-run') options.dryRun = true;
    else if (item === '--skip-tests') options.skipTests = true;
    else if (item === '--version') options.version = list[++index];
    else if (item === '--message') options.message = list[++index];
    else throw new Error(`Unknown option: ${item}`);
  }
  return options;
}

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function run(command, commandArgs) {
  console.log(`> ${command} ${commandArgs.join(' ')}`);
  // npx is a .cmd file on Windows, so it needs a shell there; the other commands get their arguments unchanged.
  const shell = process.platform === 'win32' && command === 'npx';
  const result = spawnSync(command, commandArgs, { cwd: root, stdio: 'inherit', shell });
  if (result.status !== 0) throw new Error(`${command} ${commandArgs.join(' ')} failed (exit ${result.status}).`);
}

function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(text || ''));
  if (!match) return undefined;
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: Boolean(match[4]) };
}

function isNewer(next, current) {
  for (let index = 0; index < 3; index++) {
    if (next.parts[index] !== current.parts[index]) return next.parts[index] > current.parts[index];
  }
  return !next.prerelease && current.prerelease;
}

function repositoryUrl(pkg) {
  const url = String(pkg.repository?.url || '');
  const match = /github\.com[:/]([^/]+)\/([^/.]+)/.exec(url);
  return match ? `https://github.com/${match[1]}/${match[2]}` : undefined;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const version = options.version;
  const next = parseVersion(version);
  if (!next) throw new Error('Give a version like 0.9.1 with --version.');
  const tag = `v${version}`;

  const pkgText = fs.readFileSync(packagePath, 'utf8');
  const pkg = JSON.parse(pkgText);
  const current = parseVersion(pkg.version);
  if (!current) throw new Error(`The version in package.json (${pkg.version}) is not a plain version.`);
  if (!isNewer(next, current)) throw new Error(`${version} is not newer than ${pkg.version} in package.json.`);

  // Checks before anything changes.
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') throw new Error(`You are on "${branch}". Switch to main first.`);
  if (git(['status', '--porcelain'])) throw new Error('There are uncommitted changes. Commit or stash them first.');
  try {
    git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
    throw new Error(`The tag ${tag} already exists here.`);
  } catch (error) {
    if (error.message.includes('already exists')) throw error;
  }
  if (git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`])) throw new Error(`The tag ${tag} already exists on origin.`);

  const message = options.message || `Arzeno ${version}`;
  const actions = repositoryUrl(pkg) ? `${repositoryUrl(pkg)}/actions` : undefined;

  if (!options.skipTests) {
    run('npx', ['tsc', '--noEmit']);
    run('npx', ['tsc', '--noEmit', '-p', 'tsconfig.webview.json']);
    run('npx', ['vitest', 'run']);
  } else {
    console.log('Tests skipped (--skip-tests).');
  }

  if (options.dryRun) {
    console.log(`\nDry run: checks passed. Nothing was changed. A real run would set version ${version}, commit "${message}", push main and push tag ${tag}.`);
    return;
  }

  // Bump the first "version" key (the top-level one in package.json), keeping the file's other text as it is.
  const bumped = pkgText.replace(/"version"\s*:\s*"[^"]*"/, `"version": "${version}"`);
  fs.writeFileSync(packagePath, bumped, 'utf8');

  run('git', ['add', 'package.json']);
  run('git', ['commit', '-m', message]);
  run('git', ['push', 'origin', 'main']);
  run('git', ['tag', '-a', tag, '-m', `Arzeno ${version}`]);
  run('git', ['push', 'origin', tag]);

  console.log(`\nTag ${tag} is pushed. The Release workflow has started${actions ? `: ${actions}` : '.'}`);
}

try {
  main();
} catch (error) {
  console.error(`\nRelease stopped: ${error.message}`);
  console.error('If the commit or the tag was already pushed, check the state with: git status, git log -1, git ls-remote origin refs/tags/*');
  process.exit(1);
}
