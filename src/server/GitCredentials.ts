import * as fs from 'fs';
import * as path from 'path';
import { writePrivateFile } from './files';

/**
 * Access tokens for private Git repositories, kept where git itself looks for them: the agent user's
 * ~/.git-credentials (git's "store" helper), switched on in ~/.gitconfig. Cloning from the project list and the
 * agent's own git pull / push in its shell then work without prompts.
 *
 * The agent's user can read this file by design (it has to, to push); use tokens limited to the repositories the
 * agent should reach. The server never returns a stored token, only the hosts and user names.
 *
 * A host can hold several accounts (tokens), told apart by their user name, which then also serves as the label.
 * Git uses the first line of a host when a repository address names no user, so the account saved last comes first
 * and is the default; a clone can name another account by putting its user name in the address.
 */
export interface GitCredential { host: string; username: string }

const HOST_RULE = /^[a-z0-9.-]+(?::\d{1,5})?$/i;

export class GitCredentials {
  private readonly file: string;
  private readonly config: string;

  constructor(private readonly agentHome: string, private readonly ownForAgent?: (target: string) => void) {
    this.file = path.join(agentHome, '.git-credentials');
    this.config = path.join(agentHome, '.gitconfig');
  }

  list(): GitCredential[] {
    return this.entries().map(({ host, username }) => ({ host, username }));
  }

  has(host: string, username?: string): boolean {
    return this.entries().some((entry) => entry.host === host.toLowerCase() && (username === undefined || entry.username === username));
  }

  save(host: string, username: string, token: string): void {
    const cleanHost = String(host || '').trim().toLowerCase();
    if (!HOST_RULE.test(cleanHost)) throw new Error('Use a host name such as github.com.');
    const cleanToken = String(token || '').trim();
    if (!cleanToken || /\s/.test(cleanToken) || cleanToken.length > 500) throw new Error('Paste the access token (a single word, no spaces).');
    // GitHub accepts any user name with a token; x-access-token is the documented one.
    const cleanUser = String(username || '').trim() || 'x-access-token';
    if (/\s/.test(cleanUser) || cleanUser.length > 100) throw new Error('The user name cannot contain spaces.');
    // The same host and user replace each other; another user is another account. The newest one is the default.
    const others = this.entries().filter((entry) => !(entry.host === cleanHost && entry.username === cleanUser));
    this.write([{ host: cleanHost, username: cleanUser, token: cleanToken }, ...others]);
  }

  /** Removes one account of a host, or every account of it when no user name is given. */
  remove(host: string, username?: string): void {
    const cleanHost = String(host || '').toLowerCase();
    this.write(this.entries().filter((entry) => !(entry.host === cleanHost && (username === undefined || entry.username === username))));
  }

  private entries(): Array<GitCredential & { token: string }> {
    let text = '';
    try { text = fs.readFileSync(this.file, 'utf8'); } catch { return []; }
    const result: Array<GitCredential & { token: string }> = [];
    for (const line of text.split(/\r?\n/)) {
      try {
        const url = new URL(line.trim());
        if (url.protocol === 'https:' && url.password) {
          result.push({ host: url.host.toLowerCase(), username: decodeURIComponent(url.username), token: decodeURIComponent(url.password) });
        }
      } catch { /* not a credential line */ }
    }
    return result;
  }

  private write(entries: Array<GitCredential & { token: string }>): void {
    fs.mkdirSync(this.agentHome, { recursive: true });
    const lines = entries.map((entry) => `https://${encodeURIComponent(entry.username)}:${encodeURIComponent(entry.token)}@${entry.host}`);
    writePrivateFile(this.file, lines.length ? `${lines.join('\n')}\n` : '');
    this.ownForAgent?.(this.file);
    this.enableStoreHelper();
  }

  /** Turns on git's "store" helper for the agent's user, keeping whatever else its .gitconfig has. */
  private enableStoreHelper(): void {
    let current = '';
    try { current = fs.readFileSync(this.config, 'utf8'); } catch { /* none yet */ }
    if (/^\s*helper\s*=\s*store\b/m.test(current)) return;
    const addition = `${current && !current.endsWith('\n') ? '\n' : ''}[credential]\n\thelper = store\n`;
    fs.writeFileSync(this.config, current + addition, { mode: 0o644 });
    this.ownForAgent?.(this.config);
  }
}

/** The repository address with a user name in it (https://user@github.com/...), which makes git pick that user's token. */
export function withUser(url: string, username: string): string {
  const parsed = new URL(url.trim());
  parsed.username = username;
  parsed.password = '';
  return parsed.toString();
}

/** The host of an https repository address (github.com), for matching it with a stored token. */
export function repositoryHost(url: string): string | undefined {
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'https:' ? parsed.host.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}
