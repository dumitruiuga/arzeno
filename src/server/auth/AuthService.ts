import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { readJsonFile, writeJsonFile, writePrivateFile } from '../files';
import { burnPasswordCheck, DEFAULT_SCRYPT, hashPassword, needsRehash, ScryptParams, verifyPassword } from './PasswordHash';
import { AccessClaims, normalizeOneTimePassword, oneTimePassword, randomToken, sameHash, sha256, signToken, verifyToken } from './Tokens';

/**
 * The single account of the server and its sessions.
 *
 * First start: no account yet, so a one-time password is generated, shown once (console and log, by the caller) and
 * only its hash is kept. Entering it gives a 10-minute setup token that can do one thing: create the account.
 * Every restart before that replaces the one-time password.
 *
 * Sessions: a short-lived JWT access token plus an opaque refresh token (only its hash on disk) that is replaced at
 * every use. Presenting a replaced refresh token again means it was copied: the session is revoked.
 */
interface AccountFile {
  version: 1;
  username?: string;
  passwordHash?: string;
  /** Bumped by "sign out everywhere" and by password changes: older access tokens stop working at once. */
  tokenVersion: number;
  firstRun?: { otpHash: string; createdAt: number };
}

export interface SessionRecord {
  id: string;
  hash: string;
  /** Hashes of refresh tokens this session already replaced (reuse detection). */
  previous: string[];
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
  persistent: boolean;
  userAgent?: string;
  address?: string;
}

export interface IssuedSession {
  sessionId: string;
  accessToken: string;
  refreshToken: string;
  persistent: boolean;
  /** When the refresh token expires (ms). */
  expiresAt: number;
}

export interface AuthOptions {
  accessTokenMinutes: number;
  sessionDays: number;
  scrypt?: ScryptParams;
  now?: () => number;
}

const SETUP_TOKEN_SECONDS = 10 * 60;
const BROWSER_SESSION_MS = 12 * 60 * 60 * 1000;
const PREVIOUS_HASHES_KEPT = 20;

export const USERNAME_RULE = /^[a-z0-9][a-z0-9._-]{2,31}$/;

export function passwordProblem(password: string, username?: string): string | undefined {
  if (typeof password !== 'string' || password.length < 12) return 'The password needs at least 12 characters.';
  if (password.length > 256) return 'The password can have at most 256 characters.';
  if (username && password.toLowerCase().includes(username.toLowerCase())) return 'The password must not contain the user name.';
  if (new Set(password).size < 4) return 'The password is too repetitive.';
  return undefined;
}

export class AuthService {
  private readonly accountPath: string;
  private readonly sessionsPath: string;
  private account: AccountFile;
  private sessions: SessionRecord[];
  private readonly key: Buffer;
  private readonly scrypt: ScryptParams;
  private readonly now: () => number;

  constructor(dataDir: string, private readonly options: AuthOptions) {
    this.accountPath = path.join(dataDir, 'auth.json');
    this.sessionsPath = path.join(dataDir, 'sessions.json');
    this.account = readJsonFile<AccountFile>(this.accountPath, { version: 1, tokenVersion: 1 });
    this.sessions = readJsonFile<SessionRecord[]>(this.sessionsPath, []);
    this.key = loadSigningKey(dataDir);
    this.scrypt = options.scrypt || DEFAULT_SCRYPT;
    this.now = options.now || Date.now;
  }

  hasAccount(): boolean {
    return Boolean(this.account.username && this.account.passwordHash);
  }

  username(): string | undefined {
    return this.account.username;
  }

  /**
   * At startup: when there is no account, a new one-time password replaces any earlier one and is returned so the
   * caller can show it. Undefined once the account exists.
   */
  startFirstRun(): string | undefined {
    if (this.hasAccount()) return undefined;
    const password = oneTimePassword();
    this.account = { ...this.account, firstRun: { otpHash: sha256(normalizeOneTimePassword(password)), createdAt: this.now() } };
    this.saveAccount();
    return password;
  }

  checkOneTimePassword(value: string): boolean {
    const expected = this.account.firstRun?.otpHash;
    if (!expected || this.hasAccount() || typeof value !== 'string') return false;
    return sameHash(sha256(normalizeOneTimePassword(value)), expected);
  }

  issueSetupToken(): string {
    return signToken({ sub: '', sid: 'setup', tv: this.account.tokenVersion, scope: 'setup' }, this.key, SETUP_TOKEN_SECONDS, this.now());
  }

  async createAccount(setupToken: string | undefined, username: string, password: string): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    const claims = setupToken ? verifyToken(setupToken, this.key, this.now()) : undefined;
    if (!claims || claims.scope !== 'setup' || claims.tv !== this.account.tokenVersion || this.hasAccount() || !this.account.firstRun) {
      return { ok: false, status: 401, error: 'Enter the one-time password first.' };
    }
    const name = typeof username === 'string' ? username.trim().toLowerCase() : '';
    if (!USERNAME_RULE.test(name)) return { ok: false, status: 400, error: 'The user name needs 3 to 32 characters: letters, digits, dot, dash or underscore.' };
    const problem = passwordProblem(password, name);
    if (problem) return { ok: false, status: 400, error: problem };
    this.account = { version: 1, username: name, passwordHash: await hashPassword(password, this.scrypt), tokenVersion: this.account.tokenVersion + 1 };
    this.saveAccount();
    return { ok: true };
  }

  async checkCredentials(username: string, password: string): Promise<boolean> {
    const name = typeof username === 'string' ? username.trim().toLowerCase() : '';
    if (typeof password !== 'string' || password.length > 256 || !this.hasAccount() || name !== this.account.username) {
      await burnPasswordCheck(typeof password === 'string' ? password.slice(0, 256) : '', this.scrypt);
      return false;
    }
    const ok = await verifyPassword(password, this.account.passwordHash!);
    if (ok && needsRehash(this.account.passwordHash!, this.scrypt)) {
      this.account.passwordHash = await hashPassword(password, this.scrypt);
      this.saveAccount();
    }
    return ok;
  }

  createSession(persistent: boolean, meta: { userAgent?: string; address?: string } = {}): IssuedSession {
    const time = this.now();
    const id = randomToken(12);
    const refreshToken = `${id}.${randomToken(32)}`;
    const record: SessionRecord = {
      id,
      hash: sha256(refreshToken),
      previous: [],
      createdAt: time,
      lastUsedAt: time,
      expiresAt: time + (persistent ? this.options.sessionDays * 86_400_000 : BROWSER_SESSION_MS),
      persistent,
      userAgent: meta.userAgent?.slice(0, 200),
      address: meta.address
    };
    this.sessions = [...this.activeSessions(), record];
    this.saveSessions();
    return { sessionId: id, refreshToken, accessToken: this.accessToken(id), persistent, expiresAt: record.expiresAt };
  }

  /** Replaces a refresh token with a new one; undefined when it is unknown, expired or a replaced one (revoked). */
  refresh(refreshToken: string | undefined): IssuedSession | undefined {
    if (!this.hasAccount() || !refreshToken || typeof refreshToken !== 'string' || refreshToken.length > 200) return undefined;
    const id = refreshToken.split('.')[0];
    const record = this.activeSessions().find((session) => session.id === id);
    if (!record) return undefined;
    const hash = sha256(refreshToken);
    if (!sameHash(hash, record.hash)) {
      // A token this session already replaced: someone else holds a copy. End the session for both.
      if (record.previous.some((old) => sameHash(hash, old))) this.revokeSession(id);
      return undefined;
    }
    const time = this.now();
    const next = `${id}.${randomToken(32)}`;
    record.previous = [record.hash, ...record.previous].slice(0, PREVIOUS_HASHES_KEPT);
    record.hash = sha256(next);
    record.lastUsedAt = time;
    if (record.persistent) record.expiresAt = time + this.options.sessionDays * 86_400_000;
    this.saveSessions();
    return { sessionId: id, refreshToken: next, accessToken: this.accessToken(id), persistent: record.persistent, expiresAt: record.expiresAt };
  }

  /** Claims of a valid access token whose session is still open; undefined otherwise. */
  verifyAccess(token: string | undefined): AccessClaims | undefined {
    if (!token) return undefined;
    const claims = verifyToken(token, this.key, this.now());
    if (!claims || claims.scope !== 'session' || claims.sub !== this.account.username) return undefined;
    return this.isSessionActive(claims.sid, claims.tv) ? claims : undefined;
  }

  isSessionActive(sessionId: string, tokenVersion: number): boolean {
    return tokenVersion === this.account.tokenVersion && this.activeSessions().some((session) => session.id === sessionId);
  }

  revokeSession(sessionId: string): void {
    this.sessions = this.sessions.filter((session) => session.id !== sessionId);
    this.saveSessions();
  }

  /** Signs out every device: all sessions end and every access token already issued stops working. */
  revokeAll(): void {
    this.account = { ...this.account, tokenVersion: this.account.tokenVersion + 1 };
    this.saveAccount();
    this.sessions = [];
    this.saveSessions();
  }

  async changePassword(current: string, next: string): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    if (!this.hasAccount() || !await verifyPassword(typeof current === 'string' ? current : '', this.account.passwordHash!)) {
      return { ok: false, status: 403, error: 'The current password is not correct.' };
    }
    const problem = passwordProblem(next, this.account.username);
    if (problem) return { ok: false, status: 400, error: problem };
    this.account = { ...this.account, passwordHash: await hashPassword(next, this.scrypt) };
    this.revokeAll();
    return { ok: true };
  }

  /** Removes the account (command line `reset-password`): the next start shows a new one-time password. */
  resetAccount(): void {
    this.account = { version: 1, tokenVersion: this.account.tokenVersion + 1 };
    this.saveAccount();
    this.sessions = [];
    this.saveSessions();
  }

  accessTokenSeconds(): number {
    return Math.round(this.options.accessTokenMinutes * 60);
  }

  private accessToken(sessionId: string): string {
    return signToken({ sub: this.account.username || '', sid: sessionId, tv: this.account.tokenVersion, scope: 'session' }, this.key, this.accessTokenSeconds(), this.now());
  }

  private activeSessions(): SessionRecord[] {
    const time = this.now();
    return this.sessions.filter((session) => session.expiresAt > time);
  }

  private saveAccount(): void {
    writeJsonFile(this.accountPath, this.account);
  }

  private saveSessions(): void {
    writeJsonFile(this.sessionsPath, this.sessions);
  }
}

/** The HMAC key of the access tokens: <data>/secrets/jwt.key, generated at the first start. */
export function loadSigningKey(dataDir: string): Buffer {
  const keyPath = path.join(dataDir, 'secrets', 'jwt.key');
  try {
    const existing = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64');
    if (existing.length >= 32) return existing;
  } catch { /* first start */ }
  const key = crypto.randomBytes(32);
  writePrivateFile(keyPath, key.toString('base64'));
  return key;
}

/** Signs everyone out by replacing the signing key (command line `rotate-keys`). */
export function rotateSigningKey(dataDir: string): void {
  writePrivateFile(path.join(dataDir, 'secrets', 'jwt.key'), crypto.randomBytes(32).toString('base64'));
}
