import * as crypto from 'crypto';

/**
 * Minimal JWT (RFC 7519) signed with HMAC-SHA256. Only HS256 with our own header is accepted: "alg": "none",
 * other algorithms and other key types are refused before the signature is even looked at. No dependency, so
 * there is no algorithm negotiation to get wrong.
 */
export interface AccessClaims {
  iss: 'arzeno';
  /** User name. */
  sub: string;
  /** Session id (the refresh session); a revoked session invalidates its access tokens at once. */
  sid: string;
  /** Token version of the account: "sign out everywhere" and a password change increase it. */
  tv: number;
  /** session: everything; setup: only creating the account after the one-time password. */
  scope: 'session' | 'setup';
  iat: number;
  exp: number;
}

const HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

export function signToken(claims: Omit<AccessClaims, 'iss' | 'iat' | 'exp'>, key: Buffer, ttlSeconds: number, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const payload = Buffer.from(JSON.stringify({ iss: 'arzeno', ...claims, iat, exp: iat + ttlSeconds })).toString('base64url');
  const signature = crypto.createHmac('sha256', key).update(`${HEADER}.${payload}`).digest('base64url');
  return `${HEADER}.${payload}.${signature}`;
}

export function verifyToken(token: string, key: Buffer, now = Date.now()): AccessClaims | undefined {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== HEADER) return undefined;
  const expected = crypto.createHmac('sha256', key).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return undefined;
  let claims: AccessClaims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as AccessClaims;
  } catch {
    return undefined;
  }
  const seconds = Math.floor(now / 1000);
  if (claims.iss !== 'arzeno' || typeof claims.exp !== 'number' || claims.exp <= seconds || typeof claims.iat !== 'number' || claims.iat > seconds + 60) return undefined;
  if (typeof claims.sub !== 'string' || typeof claims.sid !== 'string' || typeof claims.tv !== 'number') return undefined;
  if (claims.scope !== 'session' && claims.scope !== 'setup') return undefined;
  return claims;
}

/** Opaque random token (refresh tokens, one-time password) and the hash kept on disk instead of it. */
export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

/** One-time password for the first start: 20 Crockford base32 characters (100 bits), as XXXX-XXXX-XXXX-XXXX-XXXX. */
export function oneTimePassword(): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = crypto.randomBytes(20);
  const characters = [...bytes].map((byte) => alphabet[byte % 32]).join('');
  return characters.match(/.{4}/g)!.join('-');
}

/** Normalizes what the user typed (case, spaces, dashes, look-alike letters) before hashing. */
export function normalizeOneTimePassword(value: string): string {
  return value.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
}
