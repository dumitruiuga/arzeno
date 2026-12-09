import * as path from 'path';

/**
 * Projects whose own instructions and skills are not loaded. A cloned or uploaded project is untrusted until its
 * owner says otherwise: files such as AGENTS.md or .github/skills/* come from someone else and steer the agent, so
 * they are only read once the project is trusted. Folders nobody marked behave as before (trusted).
 */
const untrusted = new Set<string>();

const key = (folder: string): string => {
  const resolved = path.resolve(folder);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

export function markProjectUntrusted(folder: string): void { untrusted.add(key(folder)); }
export function markProjectTrusted(folder: string): void { untrusted.delete(key(folder)); }
export function isProjectTrusted(folder: string): boolean { return !untrusted.has(key(folder)); }
