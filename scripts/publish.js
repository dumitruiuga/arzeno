#!/usr/bin/env node
/**
 * Builds and packages Arzeno for each target, or for all the targets this machine can build.
 *
 *   node scripts/publish.js <vsix|win|mac|linux|all> [--prod]
 *
 * Without --prod every target is packaged locally:
 *   vsix   -> arzeno-<version>.vsix in the project root
 *   win    -> dist-desktop/Arzeno-Setup-<version>.exe and the portable exe
 *   mac    -> dist-desktop/*.dmg and *.zip (only on macOS)
 *   linux  -> dist-desktop/*.AppImage and *.deb; on Windows and macOS it builds inside a Linux Docker container
 *             (Docker Desktop must be running), see buildLinuxInDocker()
 *   all    -> vsix plus the desktop app of the current operating system
 *
 * With --prod the type check and the tests run first, then the packages are released:
 *   vsix   -> "vsce publish" to the Visual Studio Marketplace (needs VSCE_PAT or a prior "vsce login")
 *   desktop -> "electron-builder --publish always" (needs a "build.publish" entry in package.json and its token,
 *             e.g. GH_TOKEN for GitHub Releases)
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const args = process.argv.slice(2);
const prod = args.includes('--prod');
const requested = args.filter((arg) => !arg.startsWith('--'));

const desktopTargets = { win: 'win32', mac: 'darwin', linux: 'linux' };
const hostTarget = Object.keys(desktopTargets).find((target) => desktopTargets[target] === process.platform);

function fail(message) {
  console.error(`\n✖ ${message}`);
  process.exit(1);
}

function run(command) {
  console.log(`\n> ${command}`);
  const result = spawnSync(command, { cwd: root, stdio: 'inherit', shell: true });
  if (result.status !== 0) fail(`"${command}" failed (exit ${result.status}).`);
}

/**
 * electron-builder extracts its Windows signing tools (winCodeSign, which also holds rcedit for the exe icon) into
 * its cache, and the archive carries two macOS symlinks: without Developer Mode or an admin terminal 7-Zip cannot
 * create them, electron-builder treats that as a failure and gives up after four downloads. Extracting it here and
 * skipping those two links (unused on Windows) gives electron-builder the folder it looks for.
 */
const WIN_CODE_SIGN = 'winCodeSign-2.6.0';

async function prepareWinCodeSign() {
  const cacheRoot = process.env.ELECTRON_BUILDER_CACHE || path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache');
  const cache = path.join(cacheRoot, 'winCodeSign');
  const target = path.join(cache, WIN_CODE_SIGN);
  if (fs.existsSync(path.join(target, 'rcedit-x64.exe'))) return;
  console.log(`\n> preparing the electron-builder cache: ${target}`);
  fs.mkdirSync(cache, { recursive: true });
  const archive = path.join(cache, `${WIN_CODE_SIGN}.7z`);
  if (!fs.existsSync(archive)) {
    await download(`https://github.com/electron-userland/electron-builder-binaries/releases/download/${WIN_CODE_SIGN}/${WIN_CODE_SIGN}.7z`, archive);
  }
  const staging = `${target}.tmp`;
  fs.rmSync(staging, { recursive: true, force: true });
  const sevenZip = require('7zip-bin').path7za;
  // -snld keeps 7-Zip from following links outside the folder; exit code 2 here only means the two symlinks failed.
  const result = spawnSync(sevenZip, ['x', '-snld', '-bd', '-y', archive, `-o${staging}`], { stdio: 'ignore' });
  if (result.status !== 0 && result.status !== 2) fail(`Could not extract ${archive} (7-Zip exit ${result.status}).`);
  if (!fs.existsSync(path.join(staging, 'rcedit-x64.exe'))) fail(`${archive} did not contain the Windows tools; delete it and try again.`);
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(staging, target);
}

function download(url, file, redirects = 5) {
  const https = require('https');
  return new Promise((resolve, reject) => {
    https.get(url, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location && redirects > 0) {
        response.resume();
        resolve(download(response.headers.location, file, redirects - 1));
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`HTTP ${response.statusCode} for ${url}`));
        return;
      }
      const partial = `${file}.part`;
      const out = fs.createWriteStream(partial);
      response.pipe(out);
      out.on('finish', () => out.close(() => { fs.renameSync(partial, file); resolve(); }));
      out.on('error', reject);
    }).on('error', reject);
  });
}

/**
 * electron-builder replaces the previous unpacked app and fails halfway with "being used by another process" when a
 * program still has it open: the unpacked app itself, or an installed Arzeno built before the noAsar fix
 * that has this project open (its file tools kept every app.asar of the project open).
 */
function ensureOutputNotInUse() {
  const output = path.join(root, pkg.build?.directories?.output || 'dist');
  if (!fs.existsSync(output)) return;
  for (const entry of fs.readdirSync(output).filter((name) => name.endsWith('-unpacked'))) {
    const folder = path.join(output, entry);
    const probe = `${folder}.in-use-check`;
    try {
      fs.renameSync(folder, probe);
      fs.renameSync(probe, folder);
    } catch (error) {
      fail(`${path.relative(root, folder)} is in use by another program (${error.code}). Close the app started from it, or an Arzeno that has this project open, then run the script again.`);
    }
  }
}

/**
 * A Linux AppImage and .deb cannot be made on Windows (the AppImage needs symlinks, the .deb needs Linux tools), so
 * on Windows and macOS electron-builder runs in electron-builder's own Linux image, on the bundles webpack just built
 * here. node_modules is shared with the container: electron-builder's helper tools ship Linux binaries too, and
 * npmRebuild is off because the desktop app has no native modules. Downloads are cached in Docker volumes.
 */
const LINUX_BUILDER_IMAGE = 'electronuserland/builder:20';

function buildLinuxInDocker(publish) {
  const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', shell: process.platform === 'win32' });
  if (info.status !== 0) {
    fail('Building the Linux app on this machine uses Docker, and Docker is not running.\n  Start Docker Desktop, wait until it says "Engine running", then run the command again.\n  (Install it from https://www.docker.com/products/docker-desktop if it is missing.)');
  }
  const env = ['GH_TOKEN', 'GITHUB_TOKEN'].filter((name) => process.env[name]).flatMap((name) => ['-e', name]);
  const args = [
    'run', '--rm',
    '-v', `${root}:/project`,
    '-v', 'arzeno-electron-cache:/root/.cache/electron',
    '-v', 'arzeno-electron-builder-cache:/root/.cache/electron-builder',
    ...env,
    '-w', '/project',
    LINUX_BUILDER_IMAGE,
    'node', 'node_modules/electron-builder/cli.js', '--linux', '--x64', '--publish', publish, '--config.npmRebuild=false'
  ];
  console.log(`\n> docker ${args.join(' ')}`);
  const result = spawnSync('docker', args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) fail(`The Linux build in Docker failed (exit ${result.status}).`);
}

function clean() {
  fs.rmSync(path.join(root, 'out'), { recursive: true, force: true });
}

if (requested.length === 0) fail('Usage: node scripts/publish.js <vsix|win|mac|linux|all> [--prod]');
const targets = [...new Set(requested.flatMap((target) => (target === 'all' ? ['vsix', ...(hostTarget ? [hostTarget] : [])] : [target])))];
for (const target of targets) {
  if (target !== 'vsix' && !desktopTargets[target]) fail(`Unknown target "${target}". Use vsix, win, mac, linux or all.`);
  if (desktopTargets[target] && desktopTargets[target] !== process.platform && target !== 'linux') {
    fail(`The ${target} app must be built on ${desktopTargets[target]}; this machine is ${process.platform}. Run it there (or in CI).`);
  }
}
// Checked before anything is built, so a release never stops halfway for a missing setting.
if (prod && targets.some((target) => desktopTargets[target]) && !pkg.build?.publish) {
  fail('--prod for the desktop app needs "build.publish" in package.json (e.g. { "provider": "github", "owner": "…", "repo": "…" }) and its token (GH_TOKEN).');
}

console.log(`Arzeno ${pkg.version}: ${targets.join(', ')} (${prod ? 'release' : 'local package'})`);
if (prod) {
  run('npx tsc --noEmit');
  run('npx tsc --noEmit -p tsconfig.webview.json');
  run('npx vitest run');
}

async function main() {
  const produced = [];
  for (const target of targets) {
    clean();
    if (target === 'vsix') {
      run('npx webpack --mode production --config-name extension --config-name webview');
      // --no-dependencies: everything is bundled by webpack, so vsce must not walk node_modules.
      run(prod ? 'npx vsce publish --no-dependencies' : 'npx vsce package --no-dependencies');
      produced.push(prod ? `Marketplace: ${pkg.publisher}.${pkg.name}@${pkg.version}` : `${pkg.name}-${pkg.version}.vsix`);
    } else {
      run('npx webpack --mode production --config-name webview --config-name desktop-main --config-name desktop-preload');
      if (target === 'win') await prepareWinCodeSign();
      ensureOutputNotInUse();
      if (target === 'linux' && process.platform !== 'linux') buildLinuxInDocker(prod ? 'always' : 'never');
      else run(`npx electron-builder --${target} --publish ${prod ? 'always' : 'never'}`);
      const output = path.join(root, pkg.build?.directories?.output || 'dist');
      const files = fs.existsSync(output) ? fs.readdirSync(output).filter((file) => file.includes(pkg.version) && !file.endsWith('.blockmap')) : [];
      produced.push(...files.map((file) => path.relative(root, path.join(output, file))));
    }
  }

  console.log(`\n✔ Done${prod ? ' (released)' : ''}:`);
  for (const item of produced) console.log(`  ${item}`);
}

main().catch((error) => fail(error?.message || String(error)));
