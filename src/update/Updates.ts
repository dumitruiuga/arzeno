import axios from 'axios';
import pkg from '../../package.json';
import type { UpdateInfo } from '../types/messages';

/**
 * Checks GitHub for a newer release of Arzeno. Runs on the host side only (the chat page has no access to the
 * network outside Arzeno); a request sends no personal data, only the repository name and a generic user agent.
 */

export const APP_VERSION: string = pkg.version;

/** Owner and name of the repository, read from package.json so forks check their own releases. */
const repositoryUrl = String((pkg as { repository?: { url?: string } }).repository?.url || '');
const repository = repositoryUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)/);
export const UPDATE_OWNER = repository?.[1] ?? 'dumitruiuga';
export const UPDATE_REPO = repository?.[2] ?? 'arzeno';
export const RELEASES_PAGE = `https://github.com/${UPDATE_OWNER}/${UPDATE_REPO}/releases`;

/** How long a successful check is reused before the next request to GitHub. */
export const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

/** "v0.9.0", "0.9.0" and "1.2.3-beta.1" are versions; anything else is not and is ignored. */
export function parseVersion(text: string): Semver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(text || '').trim());
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ? match[4].split('.') : [] };
}

/** Semantic-version order: a pre-release is older than the release it leads to. Negative: a < b. */
export function compareVersions(a: string | Semver, b: string | Semver): number {
  const left = typeof a === 'string' ? parseVersion(a) : a;
  const right = typeof b === 'string' ? parseVersion(b) : b;
  if (!left || !right) return 0;
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return left.prerelease.length === right.prerelease.length ? 0 : left.prerelease.length === 0 ? 1 : -1;
  }
  const count = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < count; index++) {
    const x = left.prerelease[index];
    const y = right.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber && Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    if (!xNumber && x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** A release as GitHub lists it (only the fields used here). */
export interface GitHubRelease {
  tag_name: string;
  name?: string | null;
  html_url: string;
  published_at?: string | null;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
}

export interface ReleaseInfo {
  version: string;
  name: string;
  url: string;
  publishedAt?: string;
  notes: string;
  prerelease: boolean;
}

/**
 * The newest release that is not a draft. Pre-releases count only when asked for: GitHub's own "latest release"
 * skips them, which would hide every version while Arzeno is in testing.
 */
export function pickLatest(releases: GitHubRelease[], includePrerelease: boolean): ReleaseInfo | undefined {
  let best: { release: GitHubRelease; version: Semver } | undefined;
  for (const release of releases) {
    if (release.draft) continue;
    if (release.prerelease && !includePrerelease) continue;
    const version = parseVersion(release.tag_name);
    if (!version) continue;
    if (!best || compareVersions(version, best.version) > 0) best = { release, version };
  }
  if (!best) return undefined;
  const { release } = best;
  return {
    version: release.tag_name.replace(/^v/, ''),
    name: release.name || release.tag_name,
    url: release.html_url,
    publishedAt: release.published_at || undefined,
    notes: String(release.body || '').slice(0, 4000),
    prerelease: Boolean(release.prerelease)
  };
}

/** Pre-releases are offered while the app is in testing (version 0.x) or when the running build is one. */
export function includesPrereleases(current: string): boolean {
  const version = parseVersion(current);
  return !version || version.major === 0 || version.prerelease.length > 0;
}

export async function fetchReleases(): Promise<GitHubRelease[]> {
  const response = await axios.get<GitHubRelease[]>(`https://api.github.com/repos/${UPDATE_OWNER}/${UPDATE_REPO}/releases`, {
    params: { per_page: 30 },
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Arzeno-update-check' },
    timeout: 15000
  });
  return Array.isArray(response.data) ? response.data : [];
}

export interface CheckResult {
  current: string;
  latest?: ReleaseInfo;
  available: boolean;
  checkedAt: number;
}

export async function checkForUpdate(options: { current?: string; fetchReleases?: () => Promise<GitHubRelease[]>; now?: number } = {}): Promise<CheckResult> {
  const current = options.current ?? APP_VERSION;
  const releases = await (options.fetchReleases ?? fetchReleases)();
  const latest = pickLatest(releases, includesPrereleases(current));
  return {
    current,
    latest,
    available: Boolean(latest && compareVersions(latest.version, current) > 0),
    checkedAt: options.now ?? Date.now()
  };
}

/** The part of a check the chat page shows. */
export function toUpdateInfo(result: CheckResult, host: { canInstall: boolean; installHint?: string }, extra: Partial<UpdateInfo> = {}): UpdateInfo {
  return {
    current: result.current,
    latest: result.latest,
    available: result.available,
    checkedAt: result.checkedAt,
    canInstall: host.canInstall,
    installHint: host.installHint,
    ...extra
  };
}
