import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as net from 'net';
import { Duplex } from 'stream';
import { pipeline } from 'stream/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { log, logError } from '../utils/Logger';
import { ServerConfig } from './config';
import { AuthService, IssuedSession } from './auth/AuthService';
import { AccessClaims } from './auth/Tokens';
import { LOGIN_LIMITS, ONE_TIME_PASSWORD_LIMITS, RateLimiter } from './auth/RateLimiter';
import {
  clientAddress, cookieNames, expectedOrigin, HttpError, originAllowed, parseCookies, readJsonBody, securityHeaders,
  sendJson, serializeCookie, serveStatic
} from './http/http';
import { ArchiveService, archiveBaseName } from './ArchiveService';
import { FileError, FileService } from './FileService';
import { GitCredentials, repositoryHost, withUser } from './GitCredentials';
import { GitError, GitService } from './GitService';
import { ProjectHub, UiClient } from './ProjectHub';
import { Frame } from './protocol';

interface Context {
  request: http.IncomingMessage;
  response: http.ServerResponse;
  url: URL;
  params: string[];
  address: string;
  cookies: Record<string, string>;
  /** Set on every non-public route (the router refuses the request before the handler otherwise). */
  claims?: AccessClaims;
}

interface Route {
  method: 'GET' | 'POST' | 'DELETE';
  pattern: RegExp;
  /** Reachable without signing in. Everything else requires a valid session: default deny. */
  public?: true;
  handler(context: Context): Promise<void> | void;
}

const HEARTBEAT_MS = 25_000;
const SESSION_CHECK_MS = 60_000;
const TRASH_CHECK_MS = 24 * 60 * 60 * 1000;
/** Sign-ins waiting for their password check, which takes 128 MiB and runs one at a time. */
const MAX_WAITING_SIGN_INS = 10;
const MAX_FRAME_BYTES = 50 * 1024 * 1024;

/**
 * The HTTP and WebSocket front of the self-hosted server: the built UI, the sign-in API, the project list and the
 * chat socket. Every route needs a valid session unless it is marked public; every change and every WebSocket
 * upgrade must come from Arzeno's own origin.
 */
export class ArzenoServer {
  readonly server: http.Server;
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private readonly connections = new Map<UiClient, { socket: WebSocket; tokenVersion: number }>();
  private readonly loginLimiter = new RateLimiter(LOGIN_LIMITS);
  private readonly oneTimeLimiter = new RateLimiter(ONE_TIME_PASSWORD_LIMITS);
  private signInQueue: Promise<unknown> = Promise.resolve();
  private waitingSignIns = 0;
  private readonly cookies;
  private readonly routes: Route[];
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly archives: ArchiveService;

  constructor(
    private readonly config: ServerConfig,
    private readonly auth: AuthService,
    private readonly hub: ProjectHub,
    private readonly git: GitCredentials = new GitCredentials(config.agentHome),
    private readonly files: FileService = new FileService({ trashRoot: path.join(config.projectsRoot, '.arzeno-trash') }),
    private readonly repos: GitService = new GitService(),
    archives?: ArchiveService,
    /** Largest archive accepted to create a project (bytes). */
    private readonly maxImportBytes = 1024 * 1024 * 1024
  ) {
    this.archives = archives || new ArchiveService(this.files);
    this.cookies = cookieNames(config);
    this.routes = this.buildRoutes();
    this.server = http.createServer((request, response) => void this.handle(request, response));
    this.server.on('upgrade', (request, socket, head) => {
      // Node leaves this socket without an error listener, and an exception here would end the process.
      socket.on('error', () => socket.destroy());
      try {
        this.upgrade(request, socket, head);
      } catch (error) {
        logError('server: WebSocket upgrade failed', error);
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      }
    });
    this.server.headersTimeout = 30_000;
    this.server.requestTimeout = 120_000;
    this.timers.push(setInterval(() => this.heartbeat(), HEARTBEAT_MS), setInterval(() => this.checkSessions(), SESSION_CHECK_MS), setInterval(() => this.hub.purgeTrash(), TRASH_CHECK_MS));
    for (const timer of this.timers) timer.unref();
  }

  listen(port = this.config.port, host = this.config.host): Promise<net.AddressInfo> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => resolve(this.server.address() as net.AddressInfo));
    });
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    for (const { socket } of this.connections.values()) socket.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** The route table, for the test that checks every non-public route refuses anonymous requests. */
  routeTable(): Array<{ method: string; pattern: RegExp; public: boolean }> {
    return this.routes.map((route) => ({ method: route.method, pattern: route.pattern, public: Boolean(route.public) }));
  }

  // ===== HTTP =====

  private isHttps(request: http.IncomingMessage): boolean {
    return (expectedOrigin(request, this.config) || '').startsWith('https://');
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    securityHeaders(response, this.isHttps(request));
    try {
      const url = new URL(request.url || '/', 'http://arzeno.invalid');
      const method = (request.method || 'GET').toUpperCase();
      if ((method === 'GET' || method === 'HEAD') && !url.pathname.startsWith('/api/')) {
        if (url.pathname === '/healthz') return sendJson(response, 200, { ok: true });
        const file = url.pathname === '/' || url.pathname === '/index.html' ? 'index.html' : url.pathname.startsWith('/assets/') ? url.pathname.slice(1) : '';
        if (file && serveStatic(response, this.config.webRoot, decodeURIComponent(file))) return;
        return sendJson(response, 404, { error: 'Not found.' });
      }
      const route = this.routes.find((item) => item.method === method && item.pattern.test(url.pathname));
      if (!route) return sendJson(response, 404, { error: 'Not found.' });
      // Changes only from Arzeno's own page: same origin, and a header a cross-site form or image cannot send.
      if (method !== 'GET' && (!originAllowed(request, this.config) || request.headers['x-arzeno'] !== '1')) {
        return sendJson(response, 403, { error: 'Request refused: it does not come from the Arzeno page.' });
      }
      const cookies = parseCookies(request.headers.cookie);
      const context: Context = { request, response, url, params: url.pathname.match(route.pattern)!.slice(1).map(decodeURIComponent), address: clientAddress(request, this.config.trustProxy), cookies };
      if (!route.public) {
        context.claims = this.auth.verifyAccess(cookies[this.cookies.access]);
        if (!context.claims) return sendJson(response, 401, { error: 'Sign in.' });
      }
      await route.handler(context);
    } catch (error: any) {
      if (error instanceof HttpError) return sendJson(response, error.status, { error: error.message });
      if (error instanceof FileError) return sendJson(response, error.status, { error: error.message, ...(error.detail || {}) });
      if (error instanceof GitError) return sendJson(response, error.status, { error: error.message });
      logError('server: request failed', error);
      if (!response.headersSent) sendJson(response, 500, { error: 'Something went wrong on the server.' });
    }
  }

  private buildRoutes(): Route[] {
    return [
      { method: 'GET', pattern: /^\/api\/auth\/state$/, public: true, handler: (context) => this.authState(context) },
      { method: 'POST', pattern: /^\/api\/auth\/first-run$/, public: true, handler: (context) => this.firstRun(context) },
      { method: 'POST', pattern: /^\/api\/auth\/setup$/, public: true, handler: (context) => this.setup(context) },
      { method: 'POST', pattern: /^\/api\/auth\/login$/, public: true, handler: (context) => this.login(context) },
      { method: 'POST', pattern: /^\/api\/auth\/refresh$/, public: true, handler: (context) => this.refresh(context) },
      { method: 'POST', pattern: /^\/api\/auth\/logout$/, handler: (context) => this.logout(context) },
      { method: 'POST', pattern: /^\/api\/auth\/logout-all$/, handler: (context) => this.logoutAll(context) },
      { method: 'POST', pattern: /^\/api\/auth\/password$/, handler: (context) => this.changePassword(context) },
      { method: 'GET', pattern: /^\/api\/projects$/, handler: (context) => this.listProjects(context) },
      { method: 'GET', pattern: /^\/api\/search$/, handler: (context) => sendJson(context.response, 200, this.hub.searchHistory((context.url.searchParams.get('q') || '').slice(0, 200))) },
      { method: 'POST', pattern: /^\/api\/history\/delete$/, handler: (context) => this.deleteHistory(context) },
      { method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/conversation$/, handler: (context) => this.selectConversation(context) },
      { method: 'POST', pattern: /^\/api\/projects$/, handler: (context) => this.createProject(context) },
      { method: 'POST', pattern: /^\/api\/projects\/import$/, handler: (context) => this.importProject(context) },
      { method: 'GET', pattern: /^\/api\/projects\/([^/]+)\/archive$/, handler: (context) => this.downloadArchive(context) },
      { method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/trust$/, handler: (context) => this.projectTrust(context) },
      { method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/visibility$/, handler: (context) => this.projectVisibility(context) },
      { method: 'DELETE', pattern: /^\/api\/projects\/([^/]+)$/, handler: (context) => this.trashProject(context) },
      { method: 'GET', pattern: /^\/api\/projects\/([^/]+)\/tree$/, handler: (context) => this.fileTree(context) },
      { method: 'GET', pattern: /^\/api\/projects\/([^/]+)\/find$/, handler: async (context) => sendJson(context.response, 200, await this.files.find(this.projectFolder(context), (context.url.searchParams.get('q') || '').slice(0, 200))) },
      { method: 'GET', pattern: /^\/api\/projects\/([^/]+)\/file$/, handler: (context) => this.readFile(context) },
      { method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/file$/, handler: (context) => this.writeFile(context) },
      { method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/fs$/, handler: (context) => this.fileOperation(context) },
      { method: 'GET', pattern: /^\/api\/projects\/([^/]+)\/raw$/, handler: (context) => this.rawFile(context) },
      { method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/upload$/, handler: (context) => this.upload(context) },
      { method: 'GET', pattern: /^\/api\/projects\/([^/]+)\/git\/status$/, handler: async (context) => sendJson(context.response, 200, await this.repos.status(this.projectFolder(context))) },
      { method: 'GET', pattern: /^\/api\/projects\/([^/]+)\/git\/committed$/, handler: async (context) => sendJson(context.response, 200, { content: await this.repos.committedContent(this.projectFolder(context), context.url.searchParams.get('path') || '') }) },
      { method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/git\/commit$/, handler: (context) => this.gitCommit(context) },
      { method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/git\/suggest$/, handler: (context) => this.gitSuggest(context) },
      { method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/git\/(pull|push|init|fetch|merge-abort|abort|continue|skip|resolve|discard|switch|stash|stash-pop|undo-commit|unlock)$/, handler: (context) => this.gitAction(context) },
      { method: 'GET', pattern: /^\/api\/projects\/([^/]+)\/git\/branches$/, handler: async (context) => sendJson(context.response, 200, await this.repos.branches(this.projectFolder(context))) },
      { method: 'GET', pattern: /^\/api\/projects\/([^/]+)\/git\/log$/, handler: async (context) => sendJson(context.response, 200, { commits: await this.repos.log(this.projectFolder(context)) }) },
      { method: 'POST', pattern: /^\/api\/projects\/([^/]+)\/git\/identity$/, handler: (context) => this.gitIdentity(context) },
      { method: 'GET', pattern: /^\/api\/git-credentials$/, handler: (context) => sendJson(context.response, 200, { credentials: this.git.list() }) },
      { method: 'POST', pattern: /^\/api\/git-credentials$/, handler: (context) => this.saveGitCredential(context) },
      { method: 'DELETE', pattern: /^\/api\/git-credentials\/([^/]+)$/, handler: (context) => this.removeGitCredential(context) }
    ];
  }

  // ===== Sign-in =====

  private authState(context: Context): void {
    const claims = this.auth.verifyAccess(context.cookies[this.cookies.access]);
    sendJson(context.response, 200, { setupRequired: !this.auth.hasAccount(), authenticated: Boolean(claims), username: claims?.sub, insecureHttp: this.config.allowInsecureHttp });
  }

  private throttled(context: Context, limiter: RateLimiter, account?: string): boolean {
    const wait = limiter.retryAfter(context.address, account);
    if (wait <= 0) return false;
    sendJson(context.response, 429, { error: `Too many attempts. Try again in ${Math.ceil(wait / 1000)} s.` }, { 'Retry-After': String(Math.ceil(wait / 1000)) });
    return true;
  }

  private async firstRun(context: Context): Promise<void> {
    if (this.auth.hasAccount()) return sendJson(context.response, 409, { error: 'The account already exists. Sign in.' });
    if (this.throttled(context, this.oneTimeLimiter)) return;
    const body = await readJsonBody<{ password?: string }>(context.request);
    if (!this.auth.checkOneTimePassword(String(body.password || ''))) {
      this.oneTimeLimiter.fail(context.address);
      log(`server: wrong one-time password from ${context.address}`);
      return sendJson(context.response, 401, { error: 'That is not the one-time password. Copy it from the server log.' });
    }
    this.oneTimeLimiter.succeed(context.address);
    sendJson(context.response, 200, { ok: true }, {
      'Set-Cookie': serializeCookie(this.cookies.setup, this.auth.issueSetupToken(), { path: '/', maxAgeSeconds: 600, secure: !this.config.allowInsecureHttp })
    });
  }

  private async setup(context: Context): Promise<void> {
    const body = await readJsonBody<{ username?: string; password?: string }>(context.request);
    const result = await this.auth.createAccount(context.cookies[this.cookies.setup], String(body.username || ''), String(body.password || ''));
    if (!result.ok) return sendJson(context.response, result.status, { error: result.error });
    log(`server: account ${this.auth.username()} created from ${context.address}`);
    const session = this.auth.createSession(true, { userAgent: context.request.headers['user-agent'], address: context.address });
    sendJson(context.response, 200, { ok: true, username: this.auth.username() }, {
      'Set-Cookie': [...this.sessionCookies(session), this.clearCookie(this.cookies.setup, '/')]
    });
  }

  private async login(context: Context): Promise<void> {
    if (!this.auth.hasAccount()) return sendJson(context.response, 409, { error: 'Create the account first, with the one-time password from the server log.' });
    const body = await readJsonBody<{ username?: string; password?: string; remember?: boolean }>(context.request);
    const username = String(body.username || '').trim().toLowerCase().slice(0, 64);
    if (this.throttled(context, this.loginLimiter, username)) return;
    if (this.waitingSignIns >= MAX_WAITING_SIGN_INS) return sendJson(context.response, 429, { error: 'Too many sign-ins at once. Try again in a few seconds.' }, { 'Retry-After': '5' });
    // One check at a time, and the limit is looked at again right before it: attempts sent together count each other's failures.
    this.waitingSignIns++;
    const check = this.signInQueue.then(async () => {
      if (this.loginLimiter.retryAfter(context.address, username) > 0) return undefined;
      const ok = await this.auth.checkCredentials(username, String(body.password || ''));
      if (!ok) this.loginLimiter.fail(context.address, username);
      return ok;
    }).finally(() => { this.waitingSignIns--; });
    this.signInQueue = check.catch(() => undefined);
    const accepted = await check;
    if (accepted === undefined) {
      if (!this.throttled(context, this.loginLimiter, username)) sendJson(context.response, 429, { error: 'Too many attempts. Try again in 1 s.' }, { 'Retry-After': '1' });
      return;
    }
    if (!accepted) {
      log(`server: failed sign-in for "${username}" from ${context.address}`);
      return sendJson(context.response, 401, { error: 'Wrong user name or password.' });
    }
    this.loginLimiter.succeed(context.address, username);
    const session = this.auth.createSession(body.remember !== false, { userAgent: context.request.headers['user-agent'], address: context.address });
    log(`server: ${username} signed in from ${context.address}`);
    sendJson(context.response, 200, { ok: true, username: this.auth.username() }, { 'Set-Cookie': this.sessionCookies(session) });
  }

  private refresh(context: Context): void {
    const session = this.auth.refresh(context.cookies[this.cookies.refresh]);
    if (!session) return sendJson(context.response, 401, { error: 'Sign in.' }, { 'Set-Cookie': this.clearSessionCookies() });
    sendJson(context.response, 200, { ok: true, username: this.auth.username() }, { 'Set-Cookie': this.sessionCookies(session) });
  }

  private logout(context: Context): void {
    this.auth.revokeSession(context.claims!.sid);
    this.closeClients((client) => client.sessionId === context.claims!.sid, 'Signed out');
    sendJson(context.response, 200, { ok: true }, { 'Set-Cookie': this.clearSessionCookies() });
  }

  private logoutAll(context: Context): void {
    this.auth.revokeAll();
    this.closeClients(() => true, 'Signed out everywhere');
    log(`server: every session ended from ${context.address}`);
    sendJson(context.response, 200, { ok: true }, { 'Set-Cookie': this.clearSessionCookies() });
  }

  private async changePassword(context: Context): Promise<void> {
    const body = await readJsonBody<{ current?: string; next?: string }>(context.request);
    const result = await this.auth.changePassword(String(body.current || ''), String(body.next || ''));
    if (!result.ok) return sendJson(context.response, result.status, { error: result.error });
    this.closeClients(() => true, 'Password changed');
    log(`server: password changed from ${context.address}; every other session ended`);
    // This device stays signed in with a new session.
    const session = this.auth.createSession(true, { userAgent: context.request.headers['user-agent'], address: context.address });
    sendJson(context.response, 200, { ok: true }, { 'Set-Cookie': this.sessionCookies(session) });
  }

  private sessionCookies(session: IssuedSession): string[] {
    const secure = !this.config.allowInsecureHttp;
    const refreshAge = session.persistent ? (session.expiresAt - Date.now()) / 1000 : undefined;
    return [
      serializeCookie(this.cookies.access, session.accessToken, { path: '/', maxAgeSeconds: this.auth.accessTokenSeconds(), secure }),
      serializeCookie(this.cookies.refresh, session.refreshToken, { path: '/api/auth', maxAgeSeconds: refreshAge, secure })
    ];
  }

  private clearCookie(name: string, path: string): string {
    return serializeCookie(name, '', { path, maxAgeSeconds: 0, secure: !this.config.allowInsecureHttp });
  }

  private clearSessionCookies(): string[] {
    return [this.clearCookie(this.cookies.access, '/'), this.clearCookie(this.cookies.refresh, '/api/auth')];
  }

  // ===== Projects =====

  private listProjects(context: Context): void {
    const shown = new Set(this.hub.listProjects().map((project) => project.name));
    const projects = this.hub.projectNames().map((name) => ({ name, working: this.hub.existingController(name)?.isWorking() || false, hidden: !shown.has(name), trusted: this.hub.isTrusted(name) }));
    sendJson(context.response, 200, { projects, root: this.config.projectsRoot });
  }

  private async createProject(context: Context): Promise<void> {
    const body = await readJsonBody<{ name?: string; gitUrl?: string; gitUser?: string }>(context.request);
    let gitUrl = body.gitUrl ? String(body.gitUrl) : undefined;
    if (gitUrl && body.gitUser) {
      // A chosen account: the user name goes into the address, so git takes that account's token.
      const host = repositoryHost(gitUrl);
      const user = String(body.gitUser);
      if (!host || !this.git.has(host, user)) throw new HttpError(400, `There is no saved account ${user} for ${host || 'that host'}.`);
      gitUrl = withUser(gitUrl, user);
    }
    try {
      await this.hub.createProject(String(body.name || '').trim(), gitUrl);
    } catch (error: any) {
      if (error?.needsToken && this.git.has(error.needsToken)) {
        const accounts = this.git.list().filter((item) => item.host === error.needsToken).map((item) => item.username).join(', ');
        throw new HttpError(400, `${error.needsToken} refused access to this repository with the saved account (${accounts}). That token cannot read it: give the token this repository on ${error.needsToken} (repository selected, Contents permission), or add or choose another account.`);
      }
      if (error?.needsToken) return sendJson(context.response, 400, { error: error.message, needsToken: error.needsToken, hasToken: this.git.has(error.needsToken) });
      throw new HttpError(400, error?.message || String(error));
    }
    sendJson(context.response, 200, { ok: true, name: String(body.name).trim() });
  }

  private async projectVisibility(context: Context): Promise<void> {
    const name = context.params[0];
    if (!this.hub.projectPath(name)) throw new HttpError(404, `There is no project named ${name}.`);
    const body = await readJsonBody<{ hidden?: boolean }>(context.request);
    await this.hub.setHidden(name, body.hidden === true);
    this.hub.refreshProjectLists();
    sendJson(context.response, 200, { ok: true });
  }

  // ===== Files (built-in editor) =====

  private projectFolder(context: Context): string {
    const folder = this.hub.projectPath(context.params[0]);
    if (!folder) throw new HttpError(404, `There is no project named ${context.params[0]}.`);
    return folder;
  }

  private fileTree(context: Context): void {
    const folder = this.projectFolder(context);
    sendJson(context.response, 200, { entries: this.files.tree(folder, context.url.searchParams.get('dir') || '') });
  }

  private readFile(context: Context): void {
    const folder = this.projectFolder(context);
    sendJson(context.response, 200, this.files.read(folder, context.url.searchParams.get('path') || ''));
  }

  private async writeFile(context: Context): Promise<void> {
    const folder = this.projectFolder(context);
    const body = await readJsonBody<{ path?: string; content?: string; etag?: string | null; eol?: 'lf' | 'crlf'; bom?: boolean }>(context.request, 30 * 1024 * 1024);
    const result = this.files.write(folder, String(body.path || ''), String(body.content ?? ''), {
      etag: typeof body.etag === 'string' ? body.etag : null,
      eol: body.eol === 'crlf' ? 'crlf' : 'lf',
      bom: body.bom === true
    });
    sendJson(context.response, 200, result);
  }

  private async fileOperation(context: Context): Promise<void> {
    const folder = this.projectFolder(context);
    const body = await readJsonBody<{ op?: string; path?: string; to?: string; trash?: string }>(context.request);
    const target = String(body.path || '');
    switch (body.op) {
      case 'create-file': this.files.createFile(folder, target); break;
      case 'mkdir': this.files.createFolder(folder, target); break;
      case 'rename': this.files.rename(folder, target, String(body.to || '')); break;
      case 'copy': await this.files.copy(folder, target, String(body.to || '')); break;
      case 'delete': return sendJson(context.response, 200, { ok: true, ...this.files.remove(folder, context.params[0], target) });
      case 'restore': this.files.restore(folder, context.params[0], target, String(body.trash || '')); break;
      case 'extract': return sendJson(context.response, 200, { ok: true, ...(await this.extractInProject(folder, target)) });
      default: throw new HttpError(400, 'Unknown operation.');
    }
    sendJson(context.response, 200, { ok: true });
  }

  /**
   * A file as it is on disk. Images may show inline; everything else downloads, under a sandbox policy, so an HTML or
   * SVG file from a project can never run as a page of Arzeno's own origin.
   */
  private rawFile(context: Context): void {
    const folder = this.projectFolder(context);
    const file = this.files.openForDownload(folder, context.url.searchParams.get('path') || '');
    const inline = Boolean(file.contentType) && context.url.searchParams.get('download') !== '1';
    const encoded = encodeURIComponent(file.name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    context.response.writeHead(200, {
      'Content-Type': inline ? file.contentType! : 'application/octet-stream',
      'Content-Length': file.size,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`,
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
      'Cache-Control': 'no-store'
    });
    // pipeline: a failed read ends this download, where a stream without an error listener would end the process.
    pipeline(fs.createReadStream('', { fd: file.fd, autoClose: true }), context.response).catch((error) => {
      if (error?.code !== 'ERR_STREAM_PREMATURE_CLOSE') logError('server: download failed', error);
    });
  }

  private async upload(context: Context): Promise<void> {
    const folder = this.projectFolder(context);
    if (!/^application\/octet-stream\b/i.test(String(context.request.headers['content-type'] || ''))) throw new HttpError(415, 'Send the file as application/octet-stream.');
    const declared = Number(context.request.headers['content-length'] || 0);
    if (declared > this.files.uploadLimit()) throw new HttpError(413, `Uploads are limited to ${Math.round(this.files.uploadLimit() / 1048576)} MB.`);
    const target = this.files.uploadTarget(folder, context.url.searchParams.get('dir') || '', context.url.searchParams.get('name') || '', context.url.searchParams.get('overwrite') === '1');
    const size = await this.files.saveUpload(folder, target, context.request as AsyncIterable<Buffer>);
    sendJson(context.response, 200, { ok: true, path: this.files.relative(folder, target), size });
  }

  // ===== Git panel =====

  private async gitCommit(context: Context): Promise<void> {
    const folder = this.projectFolder(context);
    const body = await readJsonBody<{ message?: string; paths?: string[]; push?: boolean }>(context.request);
    const paths = Array.isArray(body.paths) ? body.paths.filter((item): item is string => typeof item === 'string').slice(0, 5000) : undefined;
    let output = await this.repos.commit(folder, String(body.message || ''), paths);
    if (body.push) output += `\n${await this.repos.push(folder)}`;
    log(`server: commit in ${context.params[0]}${body.push ? ' and push' : ''}`);
    sendJson(context.response, 200, { ok: true, output });
  }

  /** A commit message for the ticked files, written by the project's model from the file list and the diff. */
  private async gitSuggest(context: Context): Promise<void> {
    const folder = this.projectFolder(context);
    const controller = this.hub.controllerFor(context.params[0]);
    if (!controller.suggestCommitMessage) throw new HttpError(501, 'Commit message suggestions are not available here.');
    const body = await readJsonBody<{ paths?: string[] }>(context.request);
    const paths = Array.isArray(body.paths) ? body.paths.filter((item): item is string => typeof item === 'string').slice(0, 5000) : undefined;
    const status = await this.repos.status(folder);
    if (!status.repo) throw new HttpError(400, 'This folder is not a Git repository.');
    const chosen = status.files.filter((file) => !paths || paths.includes(file.path));
    if (chosen.length === 0) throw new HttpError(400, 'Tick the files to describe first.');
    const list = chosen.map((file) => `${file.index}${file.worktree} ${file.path}`).join('\n');
    const diff = await this.repos.diff(folder, chosen.map((file) => file.path));
    const message = await controller.suggestCommitMessage(`Changed files (index and work tree letters):\n${list}\n\n${diff || '(No diff for these files: they are new or untracked. Describe them from their names.)'}`);
    sendJson(context.response, 200, { message });
  }

  private async gitAction(context: Context): Promise<void> {
    const folder = this.projectFolder(context);
    const action = context.params[1];
    type ActionBody = { rebase?: boolean; merge?: boolean; path?: string; side?: string; paths?: unknown; name?: string; create?: boolean; message?: string };
    const body = await readJsonBody<ActionBody>(context.request).catch(() => ({} as ActionBody));
    const actions: Record<string, () => Promise<string>> = {
      pull: () => (body.merge === true ? this.repos.pullMerge(folder) : this.repos.pull(folder, body.rebase === true)),
      push: () => this.repos.push(folder),
      fetch: () => this.repos.fetch(folder),
      init: () => this.repos.init(folder),
      'merge-abort': () => this.repos.abortMerge(folder),
      abort: () => this.repos.abortOperation(folder),
      continue: () => this.repos.continueOperation(folder, String(body.message || '')),
      skip: () => this.repos.skip(folder),
      resolve: () => this.repos.resolve(folder, String(body.path || ''), String(body.side || '')),
      discard: () => this.repos.discard(folder, Array.isArray(body.paths) ? body.paths.filter((item): item is string => typeof item === 'string') : []),
      switch: () => this.repos.switchBranch(folder, String(body.name || ''), body.create === true),
      stash: () => this.repos.stash(folder),
      'stash-pop': () => this.repos.stashPop(folder),
      'undo-commit': () => this.repos.undoCommit(folder),
      unlock: () => this.repos.unlock(folder)
    };
    const output = await actions[action]();
    log(`server: git ${action} in ${context.params[0]}`);
    sendJson(context.response, 200, { ok: true, output });
  }

  private async gitIdentity(context: Context): Promise<void> {
    const folder = this.projectFolder(context);
    const body = await readJsonBody<{ name?: string; email?: string }>(context.request);
    await this.repos.setIdentity(folder, String(body.name || ''), String(body.email || ''));
    sendJson(context.response, 200, { ok: true, identity: await this.repos.identity(folder) });
  }

  // ===== Archives =====

  /** A private temporary file (in the data folder, out of the agent's reach), removed by the caller. */
  private incomingFile(): string {
    const folder = path.join(this.config.dataDir, 'incoming');
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    return path.join(folder, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`);
  }

  /** Downloads a project, or one of its folders, as a zip (dependency and build folders left out unless all=1). */
  private async downloadArchive(context: Context): Promise<void> {
    const folder = this.projectFolder(context);
    const relative = context.url.searchParams.get('path') || '';
    const target = this.files.resolve(folder, relative);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new FileError(404, 'Folder not found.');
    const name = `${relative ? path.basename(target) : context.params[0]}.zip`;
    context.response.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'no-store'
    });
    try {
      const count = await this.archives.zipFolder(folder, relative, context.response, { all: context.url.searchParams.get('all') === '1' });
      log(`server: downloaded ${context.params[0]}/${relative} as a zip (${count} files)`);
    } catch (error) {
      logError('server: zip download failed', error);
      context.response.destroy(error as Error);
    }
  }

  /** Creates a project from an uploaded .zip, .tar.gz or .tar (one top folder in it is lifted to the project root). */
  private async importProject(context: Context): Promise<void> {
    if (!/^application\/octet-stream\b/i.test(String(context.request.headers['content-type'] || ''))) throw new HttpError(415, 'Send the archive as application/octet-stream.');
    const declared = Number(context.request.headers['content-length'] || 0);
    if (declared > this.maxImportBytes) throw new HttpError(413, `Archives are limited to ${Math.round(this.maxImportBytes / 1048576)} MB.`);
    const name = String(context.url.searchParams.get('name') || '').trim();
    let folder: string;
    try {
      folder = await this.hub.createProject(name);
    } catch (error: any) {
      throw new HttpError(400, error?.message || String(error));
    }
    const incoming = this.incomingFile();
    try {
      let size = 0;
      const limit = this.maxImportBytes;
      // pipeline: a full disk fails this import, where a write stream on its own would end the process.
      await pipeline(context.request, async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > limit) throw new HttpError(413, `Archives are limited to ${Math.round(limit / 1048576)} MB.`);
          yield chunk;
        }
      }, fs.createWriteStream(incoming, { mode: 0o600 }));
      const result = await this.archives.extract(incoming, folder, '');
      this.archives.liftSingleFolder(folder);
      await this.hub.setTrusted(name, false);
      log(`server: project ${name} created from an archive (${result.files} files)`);
      this.hub.refreshProjectLists();
      sendJson(context.response, 200, { ok: true, name, files: result.files });
    } catch (error) {
      fs.rmSync(folder, { recursive: true, force: true });
      this.hub.refreshProjectLists();
      throw error;
    } finally {
      fs.rmSync(incoming, { force: true });
    }
  }

  /** Extracts an archive of the project into a new folder beside it (site.zip → site/, or site-2/ when taken). */
  private async extractInProject(folder: string, relative: string): Promise<{ folder: string; files: number }> {
    const archive = this.files.resolve(folder, relative);
    const parent = path.posix.dirname(relative.replace(/\\/g, '/'));
    const base = archiveBaseName(relative);
    let destination = '';
    for (let index = 1; index < 1000; index++) {
      const candidate = `${parent === '.' ? '' : `${parent}/`}${base}${index > 1 ? `-${index}` : ''}`;
      if (!fs.existsSync(path.join(folder, candidate))) { destination = candidate; break; }
    }
    if (!destination) throw new FileError(409, 'No free folder name for the extracted files.');
    // A private copy first: the archive in the project cannot be swapped for a link while it is being read.
    const copy = this.incomingFile();
    const source = this.files.openReadable(folder, this.files.relative(folder, archive));
    try {
      const target = fs.openSync(copy, 'w', 0o600);
      try {
        const buffer = Buffer.alloc(1024 * 1024);
        let position = 0;
        for (;;) {
          const read = fs.readSync(source, buffer, 0, buffer.length, position);
          if (!read) break;
          fs.writeSync(target, buffer, 0, read);
          position += read;
        }
      } finally {
        fs.closeSync(target);
      }
    } finally {
      fs.closeSync(source);
    }
    try {
      const result = await this.archives.extract(copy, folder, destination);
      return { folder: destination, files: result.files };
    } catch (error) {
      fs.rmSync(path.join(folder, destination), { recursive: true, force: true });
      throw error;
    } finally {
      fs.rmSync(copy, { force: true });
    }
  }

  /** Never logs or returns the token: only the host and user name leave the server. */
  private async saveGitCredential(context: Context): Promise<void> {
    const body = await readJsonBody<{ host?: string; username?: string; token?: string }>(context.request);
    try {
      this.git.save(String(body.host || ''), String(body.username || ''), String(body.token || ''));
    } catch (error: any) {
      throw new HttpError(400, error?.message || String(error));
    }
    log(`server: Git access token saved for ${String(body.host).toLowerCase()}`);
    sendJson(context.response, 200, { credentials: this.git.list() });
  }

  private removeGitCredential(context: Context): void {
    const user = context.url.searchParams.get('user') || undefined;
    this.git.remove(context.params[0], user);
    log(`server: Git access token removed for ${context.params[0]}${user ? ` (${user})` : ''}`);
    sendJson(context.response, 200, { credentials: this.git.list() });
  }

  private async projectTrust(context: Context): Promise<void> {
    const body = await readJsonBody<{ trusted?: boolean }>(context.request);
    if (!this.hub.projectPath(context.params[0])) throw new HttpError(404, `There is no project named ${context.params[0]}.`);
    await this.hub.setTrusted(context.params[0], body.trusted !== false);
    log(`server: project ${context.params[0]} ${body.trusted === false ? 'marked untrusted' : 'trusted'}`);
    sendJson(context.response, 200, { ok: true });
  }

  private async deleteHistory(context: Context): Promise<void> {
    const body = await readJsonBody<{ workspaceId?: string; projectPath?: string }>(context.request);
    const workspaceId = String(body.workspaceId || '');
    if (!/^[0-9a-f]{16}$/.test(workspaceId)) throw new HttpError(400, 'Not a project id.');
    await this.hub.deleteHistory(workspaceId, typeof body.projectPath === 'string' ? body.projectPath : undefined);
    sendJson(context.response, 200, { ok: true });
  }

  private async selectConversation(context: Context): Promise<void> {
    const body = await readJsonBody<{ conversationId?: string }>(context.request);
    if (!await this.hub.selectConversation(context.params[0], String(body.conversationId || ''))) throw new HttpError(404, `There is no project named ${context.params[0]}.`);
    sendJson(context.response, 200, { ok: true });
  }

  private async trashProject(context: Context): Promise<void> {
    try {
      await this.hub.trashProject(context.params[0]);
    } catch (error: any) {
      throw new HttpError(400, error?.message || String(error));
    }
    sendJson(context.response, 200, { ok: true });
  }

  // ===== WebSocket =====

  private upgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const refuse = (status: number, text: string) => {
      logError(`server: WebSocket upgrade refused ${status} ${text}`, {
        origin: request.headers.origin,
        host: request.headers.host,
        address: clientAddress(request, this.config.trustProxy),
        url: request.url
      });
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const url = new URL(request.url || '/', 'http://arzeno.invalid');
    if (url.pathname !== '/ws') return refuse(404, 'Not Found');
    // Cross-site WebSocket hijacking: browsers send cookies with any page's WebSocket, so the Origin decides.
    if (!originAllowed(request, this.config)) return refuse(403, 'Forbidden');
    const claims = this.auth.verifyAccess(parseCookies(request.headers.cookie)[this.cookies.access]);
    if (!claims) return refuse(401, 'Unauthorized');
    const project = url.searchParams.get('project') || '';
    if (!this.hub.projectPath(project)) return refuse(404, 'Not Found');
    this.sockets.handleUpgrade(request, socket, head, (webSocket) => this.connect(webSocket, claims, project));
  }

  private connect(socket: WebSocket, claims: AccessClaims, project: string): void {
    const client: UiClient = {
      project,
      sessionId: claims.sid,
      send: (frame: Frame) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
      },
      backlog: () => socket.bufferedAmount
    };
    (socket as any).alive = true;
    socket.on('pong', () => { (socket as any).alive = true; });
    this.connections.set(client, { socket, tokenVersion: claims.tv });
    this.hub.attach(client);
    client.send({ ch: 'srv', msg: { type: 'hello', project, username: claims.sub } });
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      (socket as any).alive = true;
      let frame: Frame;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        return;
      }
      // Liveness probe from the page: answer at once so it can tell a half-dead connection from a quiet one.
      if ((frame as any)?.ch === 'hb') { if (socket.readyState === WebSocket.OPEN) socket.send('{"ch":"hb"}'); return; }
      if (!frame || (frame.ch !== 'chat' && frame.ch !== 'srv') || typeof frame.msg !== 'object' || !frame.msg) return;
      this.hub.handleFrame(client, frame).catch((error) => logError(`server: message ${(frame.msg as any)?.type} failed`, error));
    });
    socket.on('close', () => {
      this.connections.delete(client);
      this.hub.detach(client);
    });
    socket.on('error', () => socket.terminate());
  }

  private closeClients(predicate: (client: UiClient) => boolean, reason: string): void {
    for (const [client, { socket }] of this.connections) if (predicate(client)) socket.close(4401, reason);
  }

  private heartbeat(): void {
    for (const { socket } of this.connections.values()) {
      if (!(socket as any).alive) {
        socket.terminate();
        continue;
      }
      (socket as any).alive = false;
      socket.ping();
    }
  }

  /** Revoked sessions lose their sockets within a minute even when the revocation came from another process. */
  private checkSessions(): void {
    for (const [client, { socket, tokenVersion }] of this.connections) {
      if (!this.auth.isSessionActive(client.sessionId, tokenVersion)) socket.close(4401, 'Session ended');
    }
  }
}
