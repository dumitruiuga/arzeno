import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AuthService, passwordProblem } from '../../src/server/auth/AuthService';
import { hashPassword, needsRehash, verifyPassword } from '../../src/server/auth/PasswordHash';
import { RateLimiter } from '../../src/server/auth/RateLimiter';
import { normalizeOneTimePassword, oneTimePassword, signToken, verifyToken } from '../../src/server/auth/Tokens';
import { ServerStorage } from '../../src/server/ServerStorage';

const FAST = { logN: 10, r: 8, p: 1 };
const PASSWORD = 'correct horse battery';
let dataDir: string;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-auth-'));
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const service = (now?: () => number) => new AuthService(dataDir, { accessTokenMinutes: 15, sessionDays: 30, scrypt: FAST, now });

async function withAccount(now?: () => number): Promise<AuthService> {
  const auth = service(now);
  const code = auth.startFirstRun()!;
  expect(auth.checkOneTimePassword(code)).toBe(true);
  const created = await auth.createAccount(auth.issueSetupToken(), 'Admin', PASSWORD);
  expect(created).toEqual({ ok: true });
  return auth;
}

describe('password hashing', () => {
  it('verifies the right password only and records its parameters', async () => {
    const stored = await hashPassword(PASSWORD, FAST);
    expect(stored).toMatch(/^scrypt\$10\$8\$1\$/);
    expect(await verifyPassword(PASSWORD, stored)).toBe(true);
    expect(await verifyPassword('correct horse batterx', stored)).toBe(false);
    expect(await verifyPassword(PASSWORD, 'garbage')).toBe(false);
    expect(needsRehash(stored)).toBe(true);
    expect(needsRehash(stored, FAST)).toBe(false);
  });

  it('applies the password rules', () => {
    expect(passwordProblem('short')).toMatch(/12/);
    expect(passwordProblem('aaaaaaaaaaaaaaaa')).toMatch(/repetitive/);
    expect(passwordProblem('admin-is-the-best', 'admin')).toMatch(/user name/);
    expect(passwordProblem(PASSWORD, 'admin')).toBeUndefined();
  });
});

describe('tokens', () => {
  const key = Buffer.alloc(32, 7);
  const claims = { sub: 'admin', sid: 's1', tv: 1, scope: 'session' as const };

  it('accepts its own tokens and refuses tampered, expired, unsigned or foreign ones', () => {
    const token = signToken(claims, key, 60);
    expect(verifyToken(token, key)?.sub).toBe('admin');
    const [header, payload, signature] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), sub: 'root' })).toString('base64url');
    expect(verifyToken(`${header}.${forged}.${signature}`, key)).toBeUndefined();
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expect(verifyToken(`${none}.${payload}.`, key)).toBeUndefined();
    expect(verifyToken(token, Buffer.alloc(32, 8))).toBeUndefined();
    expect(verifyToken(signToken(claims, key, 60, Date.now() - 120_000), key)).toBeUndefined();
  });

  it('makes one-time passwords that survive sloppy typing', () => {
    const code = oneTimePassword();
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(normalizeOneTimePassword(` ${code.toLowerCase().replace(/-/g, ' ')} `)).toBe(code.replace(/-/g, ''));
  });
});

describe('first run', () => {
  it('keeps only the hash of the one-time password and replaces it at every start', () => {
    const first = service().startFirstRun()!;
    const stored = fs.readFileSync(path.join(dataDir, 'auth.json'), 'utf8');
    expect(stored).not.toContain(first);
    expect(stored).not.toContain(first.replace(/-/g, ''));
    const restarted = service();
    const second = restarted.startFirstRun()!;
    expect(second).not.toBe(first);
    expect(restarted.checkOneTimePassword(first)).toBe(false);
    expect(restarted.checkOneTimePassword(second)).toBe(true);
  });

  it('creates the account only with a setup token, once', async () => {
    const auth = service();
    auth.startFirstRun();
    expect((await auth.createAccount(undefined, 'admin', PASSWORD)).ok).toBe(false);
    const setup = auth.issueSetupToken();
    expect((await auth.createAccount(setup, 'a', PASSWORD)).ok).toBe(false);
    expect((await auth.createAccount(setup, 'admin', 'short')).ok).toBe(false);
    expect((await auth.createAccount(setup, 'Admin', PASSWORD)).ok).toBe(true);
    expect(auth.username()).toBe('admin');
    // The one-time password and the setup token are spent.
    expect((await auth.createAccount(setup, 'other', PASSWORD)).ok).toBe(false);
    expect(auth.startFirstRun()).toBeUndefined();
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'auth.json'), 'utf8'));
    expect(stored.firstRun).toBeUndefined();
    expect(stored.passwordHash).toMatch(/^scrypt\$/);
    expect(JSON.stringify(stored)).not.toContain(PASSWORD);
  });
});

describe('sessions', () => {
  it('signs in with the right credentials only', async () => {
    const auth = await withAccount();
    expect(await auth.checkCredentials('ADMIN', PASSWORD)).toBe(true);
    expect(await auth.checkCredentials('admin', 'wrong password!!')).toBe(false);
    expect(await auth.checkCredentials('nobody', PASSWORD)).toBe(false);
  });

  it('rotates refresh tokens and revokes the session when an old one comes back', async () => {
    const auth = await withAccount();
    const first = auth.createSession(true);
    expect(auth.verifyAccess(first.accessToken)?.sub).toBe('admin');
    const second = auth.refresh(first.refreshToken)!;
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(auth.verifyAccess(second.accessToken)).toBeDefined();
    // Reuse of the replaced token: a stolen copy. Both holders lose the session.
    expect(auth.refresh(first.refreshToken)).toBeUndefined();
    expect(auth.refresh(second.refreshToken)).toBeUndefined();
    expect(auth.verifyAccess(second.accessToken)).toBeUndefined();
    expect(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).not.toContain(second.refreshToken);
  });

  it('ends one session on sign-out and all of them on sign-out everywhere or a password change', async () => {
    const auth = await withAccount();
    const phone = auth.createSession(true);
    const laptop = auth.createSession(false);
    auth.revokeSession(phone.sessionId);
    expect(auth.verifyAccess(phone.accessToken)).toBeUndefined();
    expect(auth.verifyAccess(laptop.accessToken)).toBeDefined();
    auth.revokeAll();
    expect(auth.verifyAccess(laptop.accessToken)).toBeUndefined();
    const again = auth.createSession(true);
    expect((await auth.changePassword('wrong', 'another good password')).ok).toBe(false);
    expect((await auth.changePassword(PASSWORD, 'another good password')).ok).toBe(true);
    expect(auth.verifyAccess(again.accessToken)).toBeUndefined();
    expect(await auth.checkCredentials('admin', 'another good password')).toBe(true);
  });

  it('expires browser sessions after 12 hours and remembered ones after the configured days', async () => {
    let time = Date.now();
    const auth = await withAccount(() => time);
    const browser = auth.createSession(false);
    const remembered = auth.createSession(true);
    time += 13 * 3600_000;
    expect(auth.refresh(browser.refreshToken)).toBeUndefined();
    const renewed = auth.refresh(remembered.refreshToken)!;
    time += 29 * 86_400_000;
    expect(auth.refresh(renewed.refreshToken)).toBeDefined();
  });

  it('forgets the account on reset; old sessions cannot come back', async () => {
    const auth = await withAccount();
    const session = auth.createSession(true);
    auth.resetAccount();
    const restarted = service();
    expect(restarted.hasAccount()).toBe(false);
    expect(restarted.refresh(session.refreshToken)).toBeUndefined();
    expect(restarted.verifyAccess(session.accessToken)).toBeUndefined();
    expect(restarted.startFirstRun()).toBeDefined();
  });
});

describe('rate limiting', () => {
  it('locks an address after too many failures and slows down an account', () => {
    let time = 0;
    const limiter = new RateLimiter({ maxFailures: 3, windowMs: 1000, lockMs: 5000, freeFailures: 2, maxDelayMs: 4000 }, () => time);
    limiter.fail('1.1.1.1', 'admin');
    expect(limiter.retryAfter('1.1.1.1', 'admin')).toBe(0);
    limiter.fail('1.1.1.1', 'admin');
    expect(limiter.retryAfter('2.2.2.2', 'admin')).toBe(1000);
    limiter.fail('1.1.1.1', 'admin');
    expect(limiter.retryAfter('1.1.1.1')).toBe(5000);
    time += 5000;
    limiter.succeed('1.1.1.1', 'admin');
    expect(limiter.retryAfter('1.1.1.1', 'admin')).toBe(0);
  });
});

describe('server storage', () => {
  it('keeps API keys encrypted and fails closed with another key', async () => {
    const storage = new ServerStorage(dataDir);
    await storage.secrets.store('arzeno.provider-api-key.p1', 'sk-secret-value');
    await storage.update('setting', { a: 1 });
    expect(fs.readFileSync(path.join(dataDir, 'secrets.enc.json'), 'utf8')).not.toContain('sk-secret-value');
    const reopened = new ServerStorage(dataDir);
    expect(await reopened.secrets.get('arzeno.provider-api-key.p1')).toBe('sk-secret-value');
    expect(reopened.get('setting')).toEqual({ a: 1 });
    const keyFile = path.join(dataDir, 'other.key');
    fs.writeFileSync(keyFile, 'a completely different secret key');
    expect(await new ServerStorage(dataDir, keyFile).secrets.get('arzeno.provider-api-key.p1')).toBeUndefined();
  });

  it('does not let one secret be passed off as another', async () => {
    const storage = new ServerStorage(dataDir);
    await storage.secrets.store('a', 'value-a');
    const file = path.join(dataDir, 'secrets.enc.json');
    const values = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ b: values.a }));
    expect(await new ServerStorage(dataDir).secrets.get('b')).toBeUndefined();
  });
});
