import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { WebSocket } from 'ws';
import { ArzenoServer } from '../../src/server/ArzenoServer';
import { AuthService } from '../../src/server/auth/AuthService';
import { readServerConfig, ServerConfig } from '../../src/server/config';
import { ProjectController, ProjectHub, trashedAt } from '../../src/server/ProjectHub';
import { ServerStorage } from '../../src/server/ServerStorage';
import { WebHost } from '../../src/server/WebHost';

const PASSWORD = 'correct horse battery';

/** Stands in for ChatController: records what the UI sent and lets the test drive the host. */
class FakeController implements ProjectController {
  readonly workspaceId = '0123456789abcdef';
  readonly received: any[] = [];
  constructor(readonly host: WebHost) {}
  async handleMessage(message: any): Promise<void> {
    this.received.push(message);
    if (message.type === 'user-message') this.host.postMessage({ type: 'agent-message', role: 'agent', content: `echo: ${message.content}` });
  }
  onUiOpened(): void { /* nothing to send */ }
  isWorking(): boolean { return false; }
  sendProjects(): void { this.host.postMessage({ type: 'projects', projects: this.host.listProjects() }); }
  openConversation(): void { /* not used */ }
  dispose(): void { /* not used */ }
}

let base: string;
let config: ServerConfig;
let server: ArzenoServer;
let auth: AuthService;
let hub: ProjectHub;
let origin: string;
let oneTime: string;
const controllers = new Map<string, FakeController>();

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-http-'));
  fs.mkdirSync(path.join(base, 'projects', 'demo'), { recursive: true });
  fs.mkdirSync(path.join(base, 'outside'));
  fs.mkdirSync(path.join(base, 'web', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(base, 'web', 'index.html'), '<!doctype html><title>Arzeno</title>');
  fs.writeFileSync(path.join(base, 'outside', 'secret.txt'), 'secret');
  config = { ...readServerConfig({ ARZENO_DATA_DIR: path.join(base, 'data'), ARZENO_PROJECTS_ROOT: path.join(base, 'projects'), ARZENO_WEB_ROOT: path.join(base, 'web') }), allowInsecureHttp: true };
  auth = new AuthService(config.dataDir, { accessTokenMinutes: 15, sessionDays: 30, scrypt: { logN: 10, r: 8, p: 1 } });
  oneTime = auth.startFirstRun()!;
  controllers.clear();
  hub = new ProjectHub({
    projectsRoot: config.projectsRoot,
    storage: new ServerStorage(config.dataDir),
    createController: (host) => {
      const controller = new FakeController(host);
      controllers.set(host.projectName, controller);
      return controller;
    }
  });
  server = new ArzenoServer(config, auth, hub);
  const address = await server.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await server.close();
  fs.rmSync(base, { recursive: true, force: true });
});

/** A tiny cookie jar around fetch, sending what the Arzeno page sends. */
function client() {
  const jar = new Map<string, string>();
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(origin + url, {
      method,
      headers: {
        ...(method !== 'GET' ? { 'X-Arzeno': '1', Origin: origin } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(jar.size ? { Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') } : {}),
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const [name, value] = pair.split('=');
      if (/Max-Age=0/.test(cookie)) jar.delete(name);
      else jar.set(name, value);
    }
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data, headers: response.headers };
  };
  return { call, jar, cookieHeader: () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ') };
}

async function signedIn() {
  const browser = client();
  expect((await browser.call('POST', '/api/auth/first-run', { password: oneTime })).status).toBe(200);
  expect((await browser.call('POST', '/api/auth/setup', { username: 'admin', password: PASSWORD })).status).toBe(200);
  return browser;
}

function openSocket(cookie: string, project = 'demo', socketOrigin = origin): Promise<{ socket?: WebSocket; status?: number; frames: any[] }> {
  return new Promise((resolve) => {
    const frames: any[] = [];
    const socket = new WebSocket(`${origin.replace('http', 'ws')}/ws?project=${project}`, { headers: { Origin: socketOrigin, Cookie: cookie } });
    socket.on('message', (data) => frames.push(JSON.parse(data.toString())));
    socket.on('open', () => resolve({ socket, frames }));
    socket.on('unexpected-response', (_request, response) => resolve({ status: response.statusCode, frames }));
  });
}

const until = async (check: () => boolean) => {
  for (let index = 0; index < 100 && !check(); index++) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(check()).toBe(true);
};

describe('access control', () => {
  it('refuses every non-public route without a session', async () => {
    const anonymous = client();
    const routes = server.routeTable().filter((route) => !route.public);
    expect(routes.length).toBeGreaterThan(5);
    for (const route of routes) {
      const url = route.pattern.source.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/').replace('([^/]+)', 'demo').replace(/\(pull\|[^)]*\)/, 'pull');
      const { status } = await anonymous.call(route.method, url, route.method === 'GET' ? undefined : {});
      expect({ route: `${route.method} ${url}`, status }).toEqual({ route: `${route.method} ${url}`, status: 401 });
    }
  });

  it('refuses changes from another origin or without the Arzeno header', async () => {
    const browser = client();
    expect((await browser.call('POST', '/api/auth/first-run', { password: oneTime }, { Origin: 'http://evil.test' })).status).toBe(403);
    const plain = await fetch(`${origin}/api/auth/first-run`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ password: oneTime }) });
    expect(plain.status).toBe(403);
  });

  it('sends the security headers and serves only the built UI', async () => {
    const page = await fetch(`${origin}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect((await fetch(`${origin}/assets/..%2f..%2foutside%2fsecret.txt`)).status).toBe(404);
    expect((await fetch(`${origin}/healthz`)).status).toBe(200);
  });
});

describe('first run and sessions over HTTP', () => {
  it('needs the one-time password before the account can be created, then signs in', async () => {
    const browser = client();
    expect((await browser.call('GET', '/api/auth/state')).data).toMatchObject({ setupRequired: true, authenticated: false });
    expect((await browser.call('POST', '/api/auth/setup', { username: 'admin', password: PASSWORD })).status).toBe(401);
    expect((await browser.call('POST', '/api/auth/first-run', { password: 'AAAA-BBBB-CCCC-DDDD-EEEE' })).status).toBe(401);
    expect((await browser.call('POST', '/api/auth/first-run', { password: oneTime })).status).toBe(200);
    const created = await browser.call('POST', '/api/auth/setup', { username: 'admin', password: PASSWORD });
    expect(created.status).toBe(200);
    expect(created.headers.getSetCookie().join('\n')).toMatch(/HttpOnly; SameSite=Strict/);
    expect((await browser.call('GET', '/api/auth/state')).data).toMatchObject({ setupRequired: false, authenticated: true, username: 'admin' });
    expect((await browser.call('POST', '/api/auth/first-run', { password: oneTime })).status).toBe(409);

    const other = client();
    expect((await other.call('POST', '/api/auth/login', { username: 'admin', password: 'nope nope nope' })).status).toBe(401);
    expect((await other.call('POST', '/api/auth/login', { username: 'admin', password: PASSWORD })).status).toBe(200);
    expect((await other.call('GET', '/api/projects')).data.projects).toEqual([{ name: 'demo', working: false, hidden: false, trusted: true }]);
    expect((await other.call('POST', '/api/auth/refresh', {})).status).toBe(200);
    expect((await other.call('POST', '/api/auth/logout', {})).status).toBe(200);
    expect((await other.call('GET', '/api/projects')).status).toBe(401);
    expect((await browser.call('GET', '/api/projects')).status).toBe(200);
  });

  it('throttles repeated wrong one-time passwords', async () => {
    const browser = client();
    const statuses: number[] = [];
    for (let index = 0; index < 7; index++) statuses.push((await browser.call('POST', '/api/auth/first-run', { password: 'WRONG-WRONG' })).status);
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(statuses.slice(5)).toEqual([429, 429]);
  });
});

describe('requests that must not stop the server', () => {
  it('answers a WebSocket request with an unusable address and goes on', async () => {
    const { hostname, port } = new URL(origin);
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(Number(port), hostname, () => socket.write(`GET // HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
      let data = '';
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
    });
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    expect((await fetch(`${origin}/healthz`)).status).toBe(200);
  });

  it('limits sign-ins sent together like the ones sent in turn', async () => {
    await signedIn();
    const statuses = await Promise.all(Array.from({ length: 40 }, async () => (await client().call('POST', '/api/auth/login', { username: 'admin', password: 'wrong wrong wrong' })).status));
    const checked = statuses.filter((status) => status === 401).length;
    expect(checked).toBeGreaterThan(0);
    expect(checked).toBeLessThanOrEqual(5);
    expect(statuses.every((status) => status === 401 || status === 429)).toBe(true);
  });
});

describe('projects', () => {
  it('empties the trash by the time of the deletion, not by the age of the files', () => {
    expect(trashedAt('site-2024-02-29T12-30-15-250Z')).toBe(1709209815250);
    expect(trashedAt('site-files-1709209815250')).toBe(1709209815250);
    const trash = path.join(config.projectsRoot, '.arzeno-trash');
    const stamp = (time: number) => new Date(time).toISOString().replace(/[:.]/g, '-');
    const names = [`old-${stamp(Date.now())}`, `gone-${stamp(Date.now() - 8 * 86_400_000)}`, 'unknown'];
    for (const name of names) {
      fs.mkdirSync(path.join(trash, name), { recursive: true });
      fs.utimesSync(path.join(trash, name), 1_000_000, 1_000_000);
    }
    (server as any).hub.purgeTrash();
    expect(fs.readdirSync(trash).sort()).toEqual([names[0], 'unknown'].sort());
  });

  it('does not save a file that is not UTF-8 from the editor', async () => {
    const browser = await signedIn();
    const file = path.join(config.projectsRoot, 'demo', 'old.txt');
    const original = Buffer.concat([Buffer.from('a long line of plain text, then bun'), Buffer.from([0xe3, 0x0a])]);
    fs.writeFileSync(file, original);
    const read = await browser.call('GET', '/api/projects/demo/file?path=old.txt');
    const saved = await browser.call('POST', '/api/projects/demo/file', { path: 'old.txt', content: read.data.content, etag: read.data.etag });
    expect(saved).toMatchObject({ status: 400, data: { error: expect.stringContaining('not UTF-8') } });
    expect(fs.readFileSync(file).equals(original)).toBe(true);
  });

  it('creates, hides and trashes project folders and refuses bad names', async () => {
    const browser = await signedIn();
    expect((await browser.call('POST', '/api/projects', { name: '../escape' })).status).toBe(400);
    expect((await browser.call('POST', '/api/projects', { name: '.hidden' })).status).toBe(400);
    expect((await browser.call('POST', '/api/projects', { name: 'site', gitUrl: 'file:///etc' })).status).toBe(400);
    expect((await browser.call('POST', '/api/projects', { name: 'site' })).status).toBe(200);
    expect(fs.statSync(path.join(config.projectsRoot, 'site')).isDirectory()).toBe(true);
    expect((await browser.call('POST', '/api/projects/site/visibility', { hidden: true })).status).toBe(200);
    expect((await browser.call('GET', '/api/projects')).data.projects.find((item: any) => item.name === 'site').hidden).toBe(true);
    expect((await browser.call('DELETE', '/api/projects/site')).status).toBe(200);
    expect(fs.existsSync(path.join(config.projectsRoot, 'site'))).toBe(false);
    expect(fs.readdirSync(path.join(config.projectsRoot, '.arzeno-trash'))[0]).toMatch(/^site-/);
    expect((await browser.call('GET', '/api/projects')).data.projects.map((item: any) => item.name)).toEqual(['demo']);
  });

  it('saves Git access tokens without ever sending them back', async () => {
    const browser = await signedIn();
    expect((await browser.call('POST', '/api/git-credentials', { host: 'github.com', token: '' })).status).toBe(400);
    const saved = await browser.call('POST', '/api/git-credentials', { host: 'github.com', username: '', token: 'github_pat_secret' });
    expect(saved.data.credentials).toEqual([{ host: 'github.com', username: 'x-access-token' }]);
    const listed = await browser.call('GET', '/api/git-credentials');
    expect(JSON.stringify(listed.data)).not.toContain('github_pat_secret');
    expect(fs.readFileSync(path.join(config.agentHome, '.git-credentials'), 'utf8')).toContain('github_pat_secret');
    expect((await browser.call('DELETE', '/api/git-credentials/github.com')).data.credentials).toEqual([]);
  });

  it('serves the file API: tree, read, save with conflicts, and safe downloads', async () => {
    const browser = await signedIn();
    fs.writeFileSync(path.join(config.projectsRoot, 'demo', 'page.html'), '<script>alert(1)</script>');
    expect((await browser.call('GET', '/api/projects/demo/tree?dir=')).data.entries.map((item: any) => item.name)).toEqual(['page.html']);
    const opened = (await browser.call('GET', '/api/projects/demo/file?path=page.html')).data;
    expect(opened).toMatchObject({ kind: 'text', content: '<script>alert(1)</script>' });
    const saved = await browser.call('POST', '/api/projects/demo/file', { path: 'page.html', content: 'safe', etag: opened.etag, eol: 'lf', bom: false });
    expect(saved.status).toBe(200);
    const stale = await browser.call('POST', '/api/projects/demo/file', { path: 'page.html', content: 'again', etag: opened.etag, eol: 'lf', bom: false });
    expect(stale.status).toBe(409);
    expect(stale.data).toMatchObject({ etag: saved.data.etag, content: 'safe' });
    expect((await browser.call('GET', '/api/projects/demo/file?path=../outside/secret.txt')).status).toBe(403);
    const raw = await fetch(`${origin}/api/projects/demo/raw?path=page.html`, { headers: { Cookie: browser.cookieHeader() } });
    expect(raw.headers.get('content-type')).toBe('application/octet-stream');
    expect(raw.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(raw.headers.get('content-security-policy')).toMatch(/^sandbox/);
    expect(await raw.text()).toBe('safe');
    const upload = await fetch(`${origin}/api/projects/demo/upload?dir=&name=up.txt`, { method: 'POST', headers: { Cookie: browser.cookieHeader(), Origin: origin, 'X-Arzeno': '1', 'Content-Type': 'application/octet-stream' }, body: 'uploaded' });
    expect(upload.status).toBe(200);
    expect(fs.readFileSync(path.join(config.projectsRoot, 'demo', 'up.txt'), 'utf8')).toBe('uploaded');
    expect((await browser.call('POST', '/api/projects/demo/fs', { op: 'delete', path: 'up.txt' })).status).toBe(200);
    expect(fs.existsSync(path.join(config.projectsRoot, 'demo', 'up.txt'))).toBe(false);
  });

  it('creates a project from an archive, downloads it as a zip and extracts archives inside it', async () => {
    const { zipSync, strToU8, unzipSync } = await import('fflate');
    const browser = await signedIn();
    const archive = Buffer.from(zipSync({ 'app-main/package.json': strToU8('{}'), 'app-main/src/index.ts': strToU8('export {};') }));
    const headers = { Cookie: browser.cookieHeader(), Origin: origin, 'X-Arzeno': '1', 'Content-Type': 'application/octet-stream' };
    const imported = await fetch(`${origin}/api/projects/import?name=app&file=app-main.zip`, { method: 'POST', headers, body: archive });
    expect(imported.status).toBe(200);
    expect(fs.readdirSync(path.join(config.projectsRoot, 'app')).sort()).toEqual(['package.json', 'src']);
    const taken = await fetch(`${origin}/api/projects/import?name=app&file=again.zip`, { method: 'POST', headers, body: archive });
    expect(taken.status).toBe(400);
    const junk = await fetch(`${origin}/api/projects/import?name=junk&file=junk.zip`, { method: 'POST', headers, body: Buffer.from('not a zip') });
    expect(junk.status).toBe(415);
    expect(fs.existsSync(path.join(config.projectsRoot, 'junk'))).toBe(false);

    const download = await fetch(`${origin}/api/projects/app/archive`, { headers: { Cookie: browser.cookieHeader() } });
    expect(download.headers.get('content-type')).toBe('application/zip');
    expect(Object.keys(unzipSync(new Uint8Array(await download.arrayBuffer()))).sort()).toEqual(['app/package.json', 'app/src/index.ts']);

    fs.writeFileSync(path.join(config.projectsRoot, 'app', 'assets.zip'), Buffer.from(zipSync({ 'logo.svg': strToU8('<svg/>') })));
    const extracted = await browser.call('POST', '/api/projects/app/fs', { op: 'extract', path: 'assets.zip' });
    expect(extracted.data).toMatchObject({ ok: true, folder: 'assets', files: 1 });
    expect(fs.readFileSync(path.join(config.projectsRoot, 'app', 'assets', 'logo.svg'), 'utf8')).toBe('<svg/>');
    expect((await browser.call('POST', '/api/projects/app/fs', { op: 'extract', path: 'assets.zip' })).data.folder).toBe('assets-2');
  });

  it('does not treat a link out of the root as a project', async () => {
    try {
      fs.symlinkSync(path.join(base, 'outside'), path.join(config.projectsRoot, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    const browser = await signedIn();
    expect((await browser.call('GET', '/api/projects')).data.projects.map((item: any) => item.name)).toEqual(['demo']);
    expect((await openSocket(browser.cookieHeader(), 'escape')).status).toBe(404);
  });
});

describe('WebSocket', () => {
  it('refuses connections without a session or from another origin', async () => {
    expect((await openSocket('')).status).toBe(401);
    const browser = await signedIn();
    expect((await openSocket(browser.cookieHeader(), 'demo', 'http://evil.test')).status).toBe(403);
    expect((await openSocket(browser.cookieHeader(), 'missing')).status).toBe(404);
  });

  it('carries chat messages both ways and answers in-page dialogs', async () => {
    const browser = await signedIn();
    const { socket, frames } = await openSocket(browser.cookieHeader());
    await until(() => frames.some((frame) => frame.msg?.type === 'hello'));
    socket!.send(JSON.stringify({ ch: 'chat', msg: { type: 'user-message', content: 'hi', mode: 'agent' } }));
    await until(() => frames.some((frame) => frame.ch === 'chat' && frame.msg.content === 'echo: hi'));

    const host = controllers.get('demo')!.host;
    const answer = host.confirm('Run it?', 'details', 'Allow');
    await until(() => frames.some((frame) => frame.msg?.type === 'host-dialog'));
    const dialog = frames.find((frame) => frame.msg?.type === 'host-dialog').msg;
    expect(dialog.dialog).toMatchObject({ kind: 'confirm', message: 'Run it?', action: 'Allow' });
    socket!.send(JSON.stringify({ ch: 'srv', msg: { type: 'host-dialog-answer', id: dialog.id, result: true } }));
    expect(await answer).toBe(true);

    // The folder picker cannot be talked into leaving the projects root.
    socket!.send(JSON.stringify({ ch: 'srv', msg: { type: 'list-dir', requestId: 'r1', path: '../outside' } }));
    await until(() => frames.some((frame) => frame.msg?.requestId === 'r1'));
    expect(frames.find((frame) => frame.msg?.requestId === 'r1').msg).toMatchObject({ entries: [], error: 'Outside the projects folder.' });
    const picked = host.pickPaths({ files: true, folders: false, many: true, title: 'Attach' });
    await until(() => frames.filter((frame) => frame.msg?.type === 'host-dialog').length === 2);
    const pick = frames.filter((frame) => frame.msg?.type === 'host-dialog')[1].msg;
    socket!.send(JSON.stringify({ ch: 'srv', msg: { type: 'host-dialog-answer', id: pick.id, result: ['../outside/secret.txt', 'demo'] } }));
    expect(await picked).toEqual([path.join(config.projectsRoot, 'demo')]);
    socket!.close();
  });

  it('shows dialogs that were asked while no tab was open once one connects', async () => {
    const browser = await signedIn();
    const first = await openSocket(browser.cookieHeader());
    await until(() => first.frames.some((frame) => frame.msg?.type === 'hello'));
    first.socket!.close();
    await until(() => !hub.hasClients('demo'));
    // The project's controller runs on with no tab open (as an agent does after the browser closes).
    hub.controllerFor('demo');
    const answer = controllers.get('demo')!.host.inputText('Name?', 'Type a name');
    const second = await openSocket(browser.cookieHeader());
    await until(() => second.frames.some((frame) => frame.msg?.type === 'host-dialog'));
    const dialog = second.frames.find((frame) => frame.msg?.type === 'host-dialog').msg;
    second.socket!.send(JSON.stringify({ ch: 'srv', msg: { type: 'host-dialog-answer', id: dialog.id, result: 'arzeno' } }));
    expect(await answer).toBe('arzeno');
    second.socket!.close();
  });

  it('closes the sockets of a session that signs out', async () => {
    const browser = await signedIn();
    const { socket } = await openSocket(browser.cookieHeader());
    const closed = new Promise<number>((resolve) => socket!.on('close', (code) => resolve(code)));
    expect((await browser.call('POST', '/api/auth/logout', {})).status).toBe(200);
    expect(await closed).toBe(4401);
  });
});
