import * as fs from 'fs';
import * as path from 'path';
import { configureAgentRuntime } from '../agent/AgentRuntime';
import { killAllBackgroundShells } from '../agent/arzeno/ArzenoAgent';
import { configureRipgrep } from '../agent/arzeno/Ripgrep';
import { closeBrowser } from '../agent/browser/BrowserSession';
import { configureLogger, log, logError } from '../utils/Logger';
import { ArzenoServer } from './ArzenoServer';
import { AuthService } from './auth/AuthService';
import { agentEnvironment, readServerConfig, ServerConfig } from './config';
import { ensurePrivateDir } from './files';
import { ArchiveService } from './ArchiveService';
import { FileService } from './FileService';
import { GitCredentials } from './GitCredentials';
import { ProjectHub } from './ProjectHub';
import { ServerStorage } from './ServerStorage';

/**
 * Arzeno self-hosted server: the same chat controller, agent and UI as the desktop app, served to browsers.
 * Started by the container's entrypoint (or `npm run server` for development).
 */

const LOG_FILE_LIMIT = 10 * 1024 * 1024;
const LOG_FILES_KEPT = 5;

function setupLogging(config: ServerConfig): string {
  const directory = path.join(config.dataDir, 'logs');
  ensurePrivateDir(directory);
  const file = path.join(directory, 'arzeno.log');
  configureLogger({
    appendLine: (line) => {
      try {
        if (fs.existsSync(file) && fs.statSync(file).size > LOG_FILE_LIMIT) {
          for (let index = LOG_FILES_KEPT - 1; index >= 1; index--) {
            const from = index === 1 ? file : `${file}.${index - 1}`;
            if (fs.existsSync(from)) fs.renameSync(from, `${file}.${index}`);
          }
        }
        fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch { /* best effort */ }
    }
  });
  return file;
}

/** When running as root with PUID set (the container), files the server makes for the agent go to that user. */
function agentOwnership(config: ServerConfig): ((target: string) => void) | undefined {
  if (config.agentUid === undefined || typeof process.getuid !== 'function' || process.getuid() !== 0) return undefined;
  const uid = config.agentUid;
  const gid = config.agentGid ?? config.agentUid;
  return (target) => fs.lchownSync(target, uid, gid);
}

function prepareAgentFolders(config: ServerConfig, own?: (target: string) => void): void {
  const browserProfile = process.env.ARZENO_BROWSER_PROFILE ? path.resolve(process.env.ARZENO_BROWSER_PROFILE) : undefined;
  for (const folder of [config.agentHome, config.agentTemp, ...(browserProfile ? [browserProfile] : [])]) {
    fs.mkdirSync(folder, { recursive: true });
    try { own?.(folder); } catch (error) { logError(`server: could not hand ${folder} to the agent's user`, error); }
  }
}

function configureAgent(config: ServerConfig, own?: (target: string) => void): void {
  const separateUser = Boolean(own);
  configureAgentRuntime({
    jailRoot: config.projectsRoot,
    tempRoot: config.agentTemp,
    ownForAgent: own,
    process: {
      uid: separateUser ? config.agentUid : undefined,
      gid: separateUser ? config.agentGid ?? config.agentUid : undefined,
      env: (env) => agentEnvironment(env, config.agentHome, config.agentTemp)
    }
  });
  const ripgrep = ['/usr/bin/rg', '/usr/local/bin/rg'].find((candidate) => fs.existsSync(candidate));
  if (ripgrep) configureRipgrep(ripgrep);
}

/**
 * The one secret that may appear in the console and the log: the first-run password. Written directly, not through
 * log(), which masks anything that looks like a password.
 */
function announceOneTimePassword(password: string, config: ServerConfig, logFile: string): void {
  const address = config.publicUrl || `http://<this server>:${config.port}`;
  const banner = [
    '',
    '================================================================',
    ' Arzeno first-run setup',
    ` One-time password:  ${password}`,
    ` Open ${address} and enter it to create your account.`,
    ' It stops working once the account exists, and a restart replaces it.',
    '================================================================',
    ''
  ].join('\n');
  process.stdout.write(`${banner}\n`);
  try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${banner}\n`, { encoding: 'utf8', mode: 0o600 }); } catch { /* best effort */ }
}

async function main(): Promise<void> {
  process.umask(0o022);
  const config = readServerConfig();
  ensurePrivateDir(config.dataDir);
  const logFile = setupLogging(config);
  const own = agentOwnership(config);
  prepareAgentFolders(config, own);
  configureAgent(config, own);

  const storage = new ServerStorage(config.dataDir, config.secretKeyFile);
  const auth = new AuthService(config.dataDir, { accessTokenMinutes: config.accessTokenMinutes, sessionDays: config.sessionDays });
  const hub = new ProjectHub({ projectsRoot: config.projectsRoot, storage, ownForAgent: own, serverPort: config.port, auditFile: path.join(config.dataDir, 'audit', 'approvals.jsonl'), auditActor: () => auth.username(), watchPolling: /^(1|true|yes|on)$/i.test(process.env.ARZENO_WATCH_POLLING || '') });
  const maxUploadMb = Number(process.env.ARZENO_MAX_UPLOAD_MB) > 0 ? Number(process.env.ARZENO_MAX_UPLOAD_MB) : 100;
  const files = new FileService({ ownForAgent: own, maxUploadBytes: maxUploadMb * 1024 * 1024, trashRoot: path.join(config.projectsRoot, '.arzeno-trash') });
  const megabytes = (name: string, fallback: number) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback) * 1024 * 1024;
  const archives = new ArchiveService(files, { maxBytes: megabytes('ARZENO_MAX_EXTRACT_MB', 2048), maxEntries: 100_000 });
  const server = new ArzenoServer(config, auth, hub, new GitCredentials(config.agentHome, own), files, undefined, archives, megabytes('ARZENO_MAX_IMPORT_MB', 1024));
  const address = await server.listen();

  log(`server: listening on ${address.address}:${address.port}; projects in ${config.projectsRoot}; data in ${config.dataDir}`);
  log(own ? `server: the agent runs as uid ${config.agentUid}` : 'server: the agent runs as the server\'s own user (no PUID, or not started as root)');
  if (config.allowInsecureHttp) log('server: WARNING: ARZENO_ALLOW_INSECURE_HTTP is on; sign-in cookies travel over plain HTTP.');
  if (!config.publicUrl) log('server: ARZENO_PUBLIC_URL is not set; the Origin check uses the Host header of each request.');
  const oneTime = auth.startFirstRun();
  if (oneTime) announceOneTimePassword(oneTime, config, logFile);

  const shutdown = async (signal: string) => {
    log(`server: ${signal}, stopping`);
    killAllBackgroundShells();
    await closeBrowser().catch(() => undefined);
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error) => {
  logError('server: could not start', error);
  process.exit(1);
});
