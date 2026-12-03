import * as os from 'os';
import * as path from 'path';

/** Settings of the self-hosted server, read once from the environment (see docs/SELF_HOSTING_PLAN.md, appendix). */
export interface ServerConfig {
  /** The only folder the agent and every file API can reach; each subfolder is a project. */
  projectsRoot: string;
  /** Account, sessions, settings, conversations, secrets and logs (0700, never readable by the agent's user). */
  dataDir: string;
  /** HOME of the processes the agent starts (browser profile, caches); its tmp folder is the agent's scratchpad. */
  agentHome: string;
  agentTemp: string;
  host: string;
  port: number;
  /** https://arzeno.example.com: the only Origin accepted for changes and WebSockets. Derived from Host when unset. */
  publicUrl?: string;
  /** Believe X-Forwarded-For / X-Forwarded-Proto (behind a reverse proxy). */
  trustProxy: boolean;
  /** Cookies without the Secure flag, so sign-in works over plain HTTP on a trusted LAN. */
  allowInsecureHttp: boolean;
  /** File holding the key that encrypts provider API keys (a Docker secret); a generated key otherwise. */
  secretKeyFile?: string;
  accessTokenMinutes: number;
  sessionDays: number;
  /** User and group the agent's processes run as (and own the files the server creates in projects). */
  agentUid?: number;
  agentGid?: number;
  /** The built web UI (index.html and assets). */
  webRoot: string;
}

export function readServerConfig(env: NodeJS.ProcessEnv = process.env, baseDir = __dirname): ServerConfig {
  const number = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const optionalId = (name: string) => {
    const value = env[name]?.trim();
    return value && /^\d+$/.test(value) ? Number(value) : undefined;
  };
  const flag = (name: string) => /^(1|true|yes|on)$/i.test(env[name]?.trim() || '');
  const home = os.homedir();
  const dataDir = path.resolve(env.ARZENO_DATA_DIR || path.join(home, '.arzeno-server'));
  const agentHome = path.resolve(env.ARZENO_AGENT_HOME || path.join(dataDir, 'agent-home'));
  const publicUrl = env.ARZENO_PUBLIC_URL?.trim().replace(/\/+$/, '') || undefined;
  if (publicUrl && !/^https?:\/\/[^/]+$/i.test(publicUrl)) throw new Error(`ARZENO_PUBLIC_URL must be an origin such as https://arzeno.example.com, not ${publicUrl}`);
  return {
    projectsRoot: path.resolve(env.ARZENO_PROJECTS_ROOT || path.join(home, 'projects')),
    dataDir,
    agentHome,
    agentTemp: path.resolve(env.ARZENO_AGENT_TEMP || path.join(agentHome, 'tmp')),
    host: env.ARZENO_HOST?.trim() || '0.0.0.0',
    port: number('ARZENO_PORT', 8765),
    publicUrl,
    trustProxy: flag('ARZENO_TRUST_PROXY'),
    allowInsecureHttp: flag('ARZENO_ALLOW_INSECURE_HTTP'),
    secretKeyFile: env.ARZENO_SECRET_KEY_FILE?.trim() || undefined,
    accessTokenMinutes: number('ARZENO_ACCESS_TOKEN_MINUTES', 15),
    sessionDays: number('ARZENO_SESSION_DAYS', 30),
    agentUid: optionalId('PUID'),
    agentGid: optionalId('PGID'),
    webRoot: path.resolve(env.ARZENO_WEB_ROOT || path.join(baseDir, '..', 'web'))
  };
}

/**
 * The environment of the processes the agent starts: its own HOME and temp folder, and none of the server's own
 * settings. NODE_ENV=production (set for the server in the image) would make the agent's `npm ci` skip every
 * devDependency, and npm_* variables (when the server was started with `npm run server`) would change its npm too.
 */
export function agentEnvironment(env: NodeJS.ProcessEnv, agentHome: string, agentTemp: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!/^(ARZENO_|PUID$|PGID$|NODE_ENV$|npm_)/i.test(name)) result[name] = value;
  }
  result.HOME = agentHome;
  result.TMPDIR = agentTemp;
  return result;
}
