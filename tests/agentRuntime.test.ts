import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { agentCommand, agentEnv, agentJailRoot, agentSpawnOptions, agentTempRoot, configureAgentRuntime, resetAgentRuntime } from '../src/agent/AgentRuntime';
import { ArzenoToolExecutor } from '../src/agent/arzeno/ArzenoToolExecutor';
import { extraBrowserArgs } from '../src/agent/browser/BrowserSession';
import { redactSecrets } from '../src/utils/Logger';

afterEach(() => {
  resetAgentRuntime();
  delete process.env.ARZENO_AGENT_TEMP;
});

describe('agent runtime defaults (VS Code and desktop)', () => {
  it('has no jail and keeps the temp folder in ~/.arzeno/temp', () => {
    expect(agentJailRoot()).toBeUndefined();
    expect(agentTempRoot()).toBe(path.join(os.homedir(), '.arzeno', 'temp'));
  });

  it('takes the temp folder from ARZENO_AGENT_TEMP', () => {
    process.env.ARZENO_AGENT_TEMP = path.join(os.tmpdir(), 'agent-temp');
    expect(agentTempRoot()).toBe(path.resolve(os.tmpdir(), 'agent-temp'));
  });

  it('leaves process options, environment and commands untouched', () => {
    const options = { cwd: '/x', env: { A: '1' } };
    expect(agentSpawnOptions(options)).toBe(options);
    const env = { A: '1' };
    expect(agentEnv(env)).toBe(env);
    expect(agentCommand('npx', ['server'], 'linux')).toEqual({ command: 'npx', args: ['server'] });
  });
});

describe('agent runtime on the server', () => {
  const processConfig = {
    uid: 1000,
    gid: 1001,
    env: (env: NodeJS.ProcessEnv) => {
      const copy = { ...env, HOME: '/agent-home' };
      delete copy.ARZENO_SECRET_KEY_FILE;
      return copy;
    }
  };

  it('applies the user, group and environment to started processes', () => {
    configureAgentRuntime({ process: processConfig });
    const options = agentSpawnOptions({ cwd: '/projects/a', env: { PATH: '/bin', ARZENO_SECRET_KEY_FILE: '/run/secrets/k' } });
    expect(options.cwd).toBe('/projects/a');
    expect(options.env).toEqual({ PATH: '/bin', HOME: '/agent-home' });
    if (process.platform !== 'win32') {
      expect(options.uid).toBe(1000);
      expect(options.gid).toBe(1001);
    }
    expect(agentEnv({ ARZENO_SECRET_KEY_FILE: 'x', PATH: '/bin' })).toEqual({ PATH: '/bin', HOME: '/agent-home' });
  });

  it('runs MCP servers through setpriv on Linux only', () => {
    configureAgentRuntime({ process: processConfig });
    expect(agentCommand('npx', ['-y', 'server'], 'linux')).toEqual({
      command: 'setpriv',
      args: ['--reuid=1000', '--regid=1001', '--clear-groups', '--', 'npx', '-y', 'server']
    });
    expect(agentCommand('npx', ['-y', 'server'], 'win32')).toEqual({ command: 'npx', args: ['-y', 'server'] });
  });
});

describe('projects-root jail', () => {
  let base: string;
  let jail: string;
  let outside: string;
  let temp: string;
  let executor: ArzenoToolExecutor;
  const run = (name: string, parameters: Record<string, any>) => executor.execute({ id: name, name, parameters });

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-jail-'));
    jail = path.join(base, 'projects');
    outside = path.join(base, 'data');
    temp = path.join(base, 'agent-temp');
    for (const folder of [path.join(jail, 'a'), path.join(jail, 'b'), outside, temp]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(jail, 'a', 'own.txt'), 'own');
    fs.writeFileSync(path.join(jail, 'b', 'other.txt'), 'other project');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    configureAgentRuntime({ jailRoot: jail, tempRoot: temp });
    executor = new ArzenoToolExecutor(path.join(jail, 'a'), undefined, { otherProjects: () => [{ name: 'b', path: path.join(jail, 'b') }] });
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('refuses paths outside the root without asking the user', async () => {
    const secret = path.join(outside, 'secret.txt');
    expect(executor.outsideAccessFor(secret, false)).toBeUndefined();
    expect(executor.outsideAccessFor(secret, true)).toBeUndefined();
    const read = await run('read_file', { file_path: secret });
    expect(read.success).toBe(false);
    expect(read.error).toContain(`only files under ${jail}`);
    expect((await run('read_file', { file_path: '../../data/secret.txt' })).error).toContain('outside the workspace');
  });

  it('ignores a grant for a folder outside the root', async () => {
    executor.grantOutside(outside, true);
    expect((await run('read_file', { file_path: path.join(outside, 'secret.txt') })).success).toBe(false);
    const write = await run('write_file', { file_path: path.join(outside, 'new.txt'), content: 'x' });
    expect(write.success).toBe(false);
    expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false);
  });

  it('keeps the approval flow for other projects inside the root', async () => {
    const other = path.join(jail, 'b', 'other.txt');
    expect(executor.outsideAccessFor(other, false)).toBeUndefined();
    expect((await run('read_file', { file_path: other })).output).toContain('other project');
    const target = path.join(jail, 'b', 'new.txt');
    expect(executor.outsideAccessFor(target, true)?.folder).toBe(path.join(jail, 'b'));
    expect((await run('write_file', { file_path: target, content: 'x' })).success).toBe(false);
    executor.grantOutside(path.join(jail, 'b'), true);
    expect((await run('write_file', { file_path: target, content: 'x' })).success).toBe(true);
  });

  it('refuses a link in another project that leads out of the root', async () => {
    try {
      fs.symlinkSync(outside, path.join(jail, 'b', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // Links not permitted here.
    }
    const read = await run('read_file', { file_path: path.join(jail, 'b', 'link', 'secret.txt') });
    expect(read.success).toBe(false);
    expect(read.error).toContain('resolves through a link');
  });

  it('writes scratch files to the configured temp folder and reads them back', async () => {
    const written = await run('write_temp_file', { file_path: 'notes/plan.txt', content: 'scratch' });
    expect(written.success).toBe(true);
    expect(fs.readFileSync(path.join(temp, 'notes', 'plan.txt'), 'utf8')).toBe('scratch');
    expect((await run('read_file', { file_path: path.join(temp, 'notes', 'plan.txt') })).output).toContain('scratch');
    expect((await run('write_file', { file_path: path.join(temp, 'other.txt'), content: 'x' })).success).toBe(false);
  });

  it('still lets the desktop grant a folder outside the project when no jail is set', async () => {
    resetAgentRuntime();
    const desktop = new ArzenoToolExecutor(path.join(jail, 'a'), undefined);
    const secret = path.join(outside, 'secret.txt');
    expect(desktop.outsideAccessFor(secret, false)?.folder).toBe(outside);
    desktop.grantOutside(outside, false);
    expect((await desktop.execute({ id: 'r', name: 'read_file', parameters: { file_path: secret } })).output).toContain('secret');
  });
});

describe('browser flags from ARZENO_BROWSER_ARGS', () => {
  it('keeps only --flags', () => {
    expect(extraBrowserArgs('--no-sandbox  --disable-dev-shm-usage https://evil.example --lang=ro x')).toEqual(['--no-sandbox', '--disable-dev-shm-usage', '--lang=ro']);
    expect(extraBrowserArgs(undefined)).toEqual([]);
  });
});

describe('log redaction', () => {
  it('masks keys, tokens, passwords and cookies', () => {
    const line = redactSecrets('POST failed: Authorization: Bearer abc.def.ghi, {"apiKey":"k-123","password": "hunter2"} cookie: a=b; c=d');
    expect(line).not.toMatch(/abc\.def|k-123|hunter2|a=b/);
    expect(line).toContain('Authorization: Bearer [redacted]');
    expect(redactSecrets('key sk-proj-abcdefghijklmnop1234 used')).toBe('key sk-[redacted] used');
    expect(redactSecrets('https://api.example/v1?api_key=xyz&model=m')).toBe('https://api.example/v1?api_key=[redacted]&model=m');
  });

  it('leaves ordinary lines alone', () => {
    const line = '[Arzeno] context: usedTokens=1200 maxTokens: 8192, opened D:\\project';
    expect(redactSecrets(line)).toBe(line);
  });
});

describe('environment of the agent on the server', () => {
  it('drops the server\'s own variables, NODE_ENV and npm settings, and sets HOME and TMPDIR', async () => {
    const { agentEnvironment } = await import('../src/server/config');
    const env = agentEnvironment({
      PATH: '/usr/bin', NODE_ENV: 'production', npm_config_production: 'true', npm_lifecycle_event: 'server',
      ARZENO_SECRET_KEY_FILE: '/run/secrets/k', PUID: '1000', PGID: '1000', LANG: 'C.UTF-8', HOME: '/data/home'
    }, '/agent-home', '/agent-home/tmp');
    expect(env).toEqual({ PATH: '/usr/bin', LANG: 'C.UTF-8', HOME: '/agent-home', TMPDIR: '/agent-home/tmp' });
  });
});

describe('stale Chromium profile lock', () => {
  it('removes a lock of another host or of a dead process, keeps a live one', async () => {
    const { clearStaleProfileLock } = await import('../src/agent/browser/BrowserSession');
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-profile-'));
    const lock = (owner: string) => {
      for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) fs.rmSync(path.join(profile, name), { force: true });
      fs.symlinkSync(owner, path.join(profile, 'SingletonLock'));
      fs.symlinkSync('/tmp/socket', path.join(profile, 'SingletonSocket'));
    };
    try {
      try { lock('old-container-289'); } catch { return; } // links not permitted here
      expect(clearStaleProfileLock(profile, 'new-container', () => true)).toBe(true);
      expect(fs.readdirSync(profile)).toEqual([]);
      lock('this-host-42');
      expect(clearStaleProfileLock(profile, 'this-host', () => false)).toBe(true);
      lock('this-host-42');
      expect(clearStaleProfileLock(profile, 'this-host', () => true)).toBe(false);
      expect(fs.readdirSync(profile).sort()).toEqual(['SingletonLock', 'SingletonSocket']);
      fs.rmSync(path.join(profile, 'SingletonLock'));
      expect(clearStaleProfileLock(profile, 'this-host', () => true)).toBe(false);
    } finally {
      fs.rmSync(profile, { recursive: true, force: true });
    }
  });
});
