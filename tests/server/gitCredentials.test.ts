import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitCredentials, repositoryHost } from '../../src/server/GitCredentials';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-git-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('Git access tokens', () => {
  it('writes them where git\'s store helper reads them and turns the helper on', () => {
    fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = Agent\n');
    const git = new GitCredentials(home);
    git.save('GitHub.com', '', 'github_pat_abc/123');
    expect(fs.readFileSync(path.join(home, '.git-credentials'), 'utf8')).toBe('https://x-access-token:github_pat_abc%2F123@github.com\n');
    const config = fs.readFileSync(path.join(home, '.gitconfig'), 'utf8');
    expect(config).toContain('name = Agent');
    expect(config).toContain('helper = store');
    git.save('gitlab.example.com:8443', 'oauth2', 'glpat-x');
    expect(fs.readFileSync(path.join(home, '.gitconfig'), 'utf8').match(/helper = store/g)).toHaveLength(1);
    expect(git.list()).toEqual([{ host: 'github.com', username: 'x-access-token' }, { host: 'gitlab.example.com:8443', username: 'oauth2' }]);
  });

  it('replaces a host\'s token, removes it, and never lists the token itself', () => {
    const git = new GitCredentials(home);
    git.save('github.com', 'me', 'first');
    git.save('github.com', 'me', 'second');
    expect(fs.readFileSync(path.join(home, '.git-credentials'), 'utf8')).toBe('https://me:second@github.com\n');
    expect(JSON.stringify(git.list())).not.toContain('second');
    expect(git.has('GITHUB.COM')).toBe(true);
    git.remove('github.com');
    expect(git.list()).toEqual([]);
  });

  it('refuses bad hosts, empty tokens and tokens with spaces', () => {
    const git = new GitCredentials(home);
    expect(() => git.save('https://github.com', '', 'x')).toThrow(/host/);
    expect(() => git.save('github.com', '', '')).toThrow(/token/);
    expect(() => git.save('github.com', '', 'a b')).toThrow(/token/);
    expect(() => git.save('github.com', 'a b', 'x')).toThrow(/user name/);
  });

  it('finds the host of an https repository address only', () => {
    expect(repositoryHost('https://github.com/tntcomputers/TNTTAX-Backend')).toBe('github.com');
    expect(repositoryHost('git@github.com:a/b.git')).toBeUndefined();
  });
});
