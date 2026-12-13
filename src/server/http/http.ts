import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { ServerConfig } from '../config';
import { isInside } from '../files';

/** Request plumbing shared by the routes and the WebSocket upgrade: cookies, origins, headers, bodies, static files. */

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header || '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    if (!(name in cookies)) {
      try { cookies[name] = decodeURIComponent(part.slice(index + 1).trim()); } catch { /* malformed: ignored */ }
    }
  }
  return cookies;
}

export interface CookieNames { access: string; refresh: string; setup: string }

/** __Host- / __Secure- prefixes (no cookie injection from sibling subdomains), unless plain HTTP was allowed. */
export function cookieNames(config: Pick<ServerConfig, 'allowInsecureHttp'>): CookieNames {
  return config.allowInsecureHttp
    ? { access: 'arzeno_at', refresh: 'arzeno_rt', setup: 'arzeno_setup' }
    : { access: '__Host-arzeno_at', refresh: '__Secure-arzeno_rt', setup: '__Host-arzeno_setup' };
}

export function serializeCookie(name: string, value: string, options: { path: string; maxAgeSeconds?: number; secure: boolean }): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path}`, 'HttpOnly', 'SameSite=Strict'];
  if (options.secure) parts.push('Secure');
  if (options.maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  return parts.join('; ');
}

/** The client's address: the socket's, or the first X-Forwarded-For hop when the proxy is trusted. */
export function clientAddress(request: http.IncomingMessage, trustProxy: boolean): string {
  const forwarded = trustProxy ? String(request.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  return forwarded || request.socket.remoteAddress || 'unknown';
}

/** The scheme the request arrived on: X-Forwarded-Proto when a trusted proxy set it, else the socket's own. */
function requestScheme(request: http.IncomingMessage): string {
  const forwarded = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (forwarded === 'https' || forwarded === 'http') return forwarded;
  return (request.socket as any).encrypted ? 'https' : 'http';
}

/**
 * The origins this server accepts for changes and WebSocket upgrades.
 * The scheme and Host of the request are always accepted, so the same server works from the public domain and from a
 * local IP or port; ARZENO_PUBLIC_URL is added on top, for when the page is reached through a name the Host does not
 * carry (a proxy that rewrites it, or a port the browser does not send).
 */
export function expectedOrigins(request: http.IncomingMessage, config: Pick<ServerConfig, 'publicUrl' | 'trustProxy'>): string[] {
  const origins: string[] = [];
  const host = String(request.headers.host || '').trim().toLowerCase();
  if (host) origins.push(`${requestScheme(request)}://${host}`);
  if (config.publicUrl && !origins.includes(config.publicUrl.toLowerCase())) origins.push(config.publicUrl.toLowerCase());
  return origins;
}

/** The origin this server is reached at: ARZENO_PUBLIC_URL, or the scheme and Host of the request. */
export function expectedOrigin(request: http.IncomingMessage, config: Pick<ServerConfig, 'publicUrl' | 'trustProxy'>): string | undefined {
  return expectedOrigins(request, config)[0];
}

/**
 * Changes and WebSocket upgrades must come from Arzeno's own page. SameSite cookies are not enough: another service
 * on the same host (code-server on another port) is "same site".
 */
export function originAllowed(request: http.IncomingMessage, config: Pick<ServerConfig, 'publicUrl' | 'trustProxy'>): boolean {
  const origin = String(request.headers.origin || '').trim().toLowerCase();
  return Boolean(origin && expectedOrigins(request, config).includes(origin));
}

export function securityHeaders(response: http.ServerResponse, https: boolean): void {
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (https) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

export function sendJson(response: http.ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text), ...headers });
  response.end(text);
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function readJsonBody<T = Record<string, unknown>>(request: http.IncomingMessage, limitBytes = 1024 * 1024): Promise<T> {
  if (!/^application\/json\b/i.test(String(request.headers['content-type'] || ''))) throw new HttpError(415, 'Send JSON.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limitBytes) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value as T;
  } catch {
    throw new HttpError(400, 'Invalid JSON.');
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.map': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8'
};

/** Serves a file of the built UI; false when there is no such file. */
export function serveStatic(response: http.ServerResponse, webRoot: string, relativePath: string): boolean {
  const target = path.resolve(webRoot, relativePath.replace(/^\/+/, ''));
  if (!isInside(target, webRoot)) return false;
  let stat: fs.Stats;
  try { stat = fs.statSync(target); } catch { return false; }
  if (!stat.isFile()) return false;
  const type = CONTENT_TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream';
  // Icons and content-hashed chunks never change under the same name; the rest revalidates on every load, so a new
  // image shows up at once.
  const lasting = /^assets\/(icons\/|.+\.[0-9a-f]{8}\.js$)/.test(relativePath.replace(/^\/+/, ''));
  response.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Cache-Control': lasting ? 'public, max-age=604800' : 'no-cache' });
  fs.createReadStream(target).pipe(response);
  return true;
}
