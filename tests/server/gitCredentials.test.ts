import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitCredentials, repositoryHost, withUser } from '../../src/server/GitCredentials';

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
    expect(git.list()).toEqual([{ host: 'gitlab.example.com:8443', username: 'oauth2' }, { host: 'github.com', username: 'x-access-token' }]);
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

  it('keeps several accounts per host, the newest first, and removes one or all', () => {
    const git = new GitCredentials(home);
    git.save('github.com', 'work', 'tok-work');
    git.save('github.com', 'private', 'tok-private');
    expect(git.list()).toEqual([{ host: 'github.com', username: 'private' }, { host: 'github.com', username: 'work' }]);
    expect(fs.readFileSync(path.join(home, '.git-credentials'), 'utf8')).toBe(['https://private:tok-private@github.com', 'https://work:tok-work@github.com', ''].join('\n'));
    git.save('github.com', 'work', 'tok-work-2');
    expect(git.list().map((item) => item.username)).toEqual(['work', 'private']);
    expect(git.has('github.com', 'private')).toBe(true);
    expect(git.has('github.com', 'nobody')).toBe(false);
    git.remove('github.com', 'work');
    expect(git.list()).toEqual([{ host: 'github.com', username: 'private' }]);
    git.remove('github.com');
    expect(git.list()).toEqual([]);
  });

  it('puts the chosen user into a repository address', () => {
    expect(withUser('https://github.com/a/b.git', 'work')).toBe('https://work@github.com/a/b.git');
    expect(withUser('https://old:secret@github.com/a/b', 'work')).toBe('https://work@github.com/a/b');
  });
});
