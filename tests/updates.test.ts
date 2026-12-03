import { describe, expect, it } from 'vitest';
import { checkForUpdate, compareVersions, GitHubRelease, includesPrereleases, parseVersion, pickLatest, UPDATE_OWNER, UPDATE_REPO } from '../src/update/Updates';

const release = (tag: string, extra: Partial<GitHubRelease> = {}): GitHubRelease => ({
  tag_name: tag, html_url: `https://example.test/releases/${tag}`, name: tag, body: `notes ${tag}`, draft: false, prerelease: false, ...extra
});

describe('versions', () => {
  it('reads release tags with and without the v prefix, and ignores anything else', () => {
    expect(parseVersion('v0.9.0')).toMatchObject({ major: 0, minor: 9, patch: 0, prerelease: [] });
    expect(parseVersion('1.2.3-beta.1')?.prerelease).toEqual(['beta', '1']);
    expect(parseVersion('latest')).toBeUndefined();
    expect(parseVersion('1.2')).toBeUndefined();
  });

  it('orders versions the semver way, pre-releases before their release', () => {
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.10')).toBeLessThan(0);
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '1.0.0-rc.1')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-alpha', '1.0.0-beta')).toBeLessThan(0);
    expect(compareVersions('v0.9.0', '0.9.0')).toBe(0);
  });
});

describe('choosing the latest release', () => {
  it('picks the highest version, skipping drafts and, unless asked, pre-releases', () => {
    const releases = [release('v0.8.0'), release('v0.10.0', { prerelease: true }), release('v0.9.0'), release('v1.0.0', { draft: true }), release('nightly')];
    expect(pickLatest(releases, false)?.version).toBe('0.9.0');
    expect(pickLatest(releases, true)?.version).toBe('0.10.0');
    expect(pickLatest([release('v1.0.0', { draft: true })], true)).toBeUndefined();
  });

  it('includes pre-releases while the app is in testing (0.x) or runs one', () => {
    expect(includesPrereleases('0.9.0')).toBe(true);
    expect(includesPrereleases('1.4.0')).toBe(false);
    expect(includesPrereleases('1.4.0-beta.2')).toBe(true);
  });

  it('reports an update only when the newest release is above the running version', async () => {
    const releases = [release('v0.9.0'), release('v0.9.1', { prerelease: true })];
    const newer = await checkForUpdate({ current: '0.9.0', fetchReleases: async () => releases, now: 5 });
    expect(newer).toMatchObject({ current: '0.9.0', available: true, checkedAt: 5, latest: { version: '0.9.1', prerelease: true } });
    const same = await checkForUpdate({ current: '0.9.1', fetchReleases: async () => releases });
    expect(same.available).toBe(false);
    const none = await checkForUpdate({ current: '0.9.0', fetchReleases: async () => [] });
    expect(none).toMatchObject({ available: false, latest: undefined });
  });

  it('reads the repository from package.json', () => {
    expect(UPDATE_OWNER).toBe('dumitruiuga');
    expect(UPDATE_REPO).toBe('arzeno');
  });
});
