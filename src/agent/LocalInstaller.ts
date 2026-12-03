import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Installs skills (folders with a SKILL.md) and agents (*.agent.md files) from the local disk.
 * Host-agnostic (no VS Code API), so the same code serves the extension and a future desktop app.
 */

export type InstallScope = 'user' | 'project';
export type InstallKind = 'skill' | 'agent';

export interface InstalledEntry {
  kind: InstallKind;
  scope: InstallScope;
  name: string;
  description: string;
  /** Skill folder or agent file that was written. */
  path: string;
}

export interface InstallResult {
  installed: Array<InstalledEntry & { updated: boolean }>;
  skipped: string[];
}

interface Installable {
  kind: InstallKind;
  /** Skill folder or agent file to copy. */
  sourcePath: string;
}

const MAX_SCAN_DEPTH = 4;
const MAX_ITEMS = 100;
const MAX_SKILL_FILES = 2000;
const MAX_SKILL_BYTES = 50 * 1024 * 1024;
const SKIPPED_FOLDERS = new Set(['node_modules', '.git', '.svn', '.hg', 'bin', 'obj', 'dist', 'out', '__pycache__', '.venv']);

export function installRoots(projectRoot: string | undefined, scope: InstallScope): { skills: string; agents: string } {
  const base = scope === 'user' ? path.join(os.homedir(), '.arzeno') : path.join(requireProject(projectRoot), '.arzeno');
  return { skills: path.join(base, 'skills'), agents: path.join(base, 'agents') };
}

function requireProject(projectRoot: string | undefined): string {
  if (!projectRoot) throw new Error('Open a folder or workspace to install for this project.');
  return projectRoot;
}

const isSkillFile = (name: string) => name.toLowerCase() === 'skill.md';
const isAgentFile = (name: string) => name.toLowerCase().endsWith('.agent.md');

/** Finds what can be installed at a path: one skill, one agent, or every skill and agent inside a folder. */
export function findInstallables(sourcePath: string): Installable[] {
  const resolved = path.resolve(sourcePath);
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    const name = path.basename(resolved);
    if (isSkillFile(name)) return [{ kind: 'skill', sourcePath: path.dirname(resolved) }];
    if (isAgentFile(name)) return [{ kind: 'agent', sourcePath: resolved }];
    throw new Error(`${name} is neither a SKILL.md nor an *.agent.md file.`);
  }
  if (hasSkillFile(resolved)) return [{ kind: 'skill', sourcePath: resolved }];

  const found: Installable[] = [];
  const visit = (folder: string, depth: number) => {
    if (found.length >= MAX_ITEMS) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_ITEMS) return;
      const child = path.join(folder, entry.name);
      if (entry.isFile() && isAgentFile(entry.name)) found.push({ kind: 'agent', sourcePath: child });
      if (!entry.isDirectory() || SKIPPED_FOLDERS.has(entry.name.toLowerCase())) continue;
      if (hasSkillFile(child)) found.push({ kind: 'skill', sourcePath: child }); // A skill's own sub-folders are its resources.
      else if (depth < MAX_SCAN_DEPTH) visit(child, depth + 1);
    }
  };
  visit(resolved, 1);
  if (found.length === 0) {
    throw new Error(`No skills or agents found in ${resolved}. A skill is a folder with a SKILL.md file; an agent is a *.agent.md file.`);
  }
  return found;
}

function hasSkillFile(folder: string): boolean {
  try {
    return fs.readdirSync(folder).some(isSkillFile);
  } catch {
    return false;
  }
}

function skillFileIn(folder: string): string {
  const name = fs.readdirSync(folder).find(isSkillFile);
  if (!name) throw new Error(`No SKILL.md in ${folder}.`);
  return path.join(folder, name);
}

export function readFrontmatter(source: string): { name?: string; description?: string } {
  const text = source.replace(/^﻿/, '');
  const header = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? text;
  const field = (key: string) => header.match(new RegExp(`^${key}:\\s*["']?(.+?)["']?\\s*$`, 'm'))?.[1]?.trim();
  return { name: field('name'), description: field('description') };
}

/** File-system safe name; keeps letters, digits, dot, dash and underscore. */
export function safeName(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 80);
  if (!cleaned) throw new Error(`Cannot derive a valid name from "${value}".`);
  return cleaned;
}

const samePath = (left: string, right: string) => {
  const normalize = (value: string) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
  return normalize(left) === normalize(right);
};

const isInside = (child: string, parent: string) => {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
};

/** Copies a skill folder (binary-safe), skipping links, VCS and dependency folders, with size limits. */
function copySkillFolder(source: string, target: string): void {
  let files = 0;
  let bytes = 0;
  const plan: Array<{ from: string; to: string }> = [];
  const visit = (from: string, to: string) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const childFrom = path.join(from, entry.name);
      const childTo = path.join(to, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry.name.toLowerCase())) visit(childFrom, childTo);
      } else if (entry.isFile()) {
        files++;
        bytes += fs.statSync(childFrom).size;
        if (files > MAX_SKILL_FILES || bytes > MAX_SKILL_BYTES) {
          throw new Error(`Skill folder ${source} is too large (over ${MAX_SKILL_FILES} files or ${MAX_SKILL_BYTES / 1024 / 1024} MB).`);
        }
        plan.push({ from: childFrom, to: childTo });
      }
    }
  };
  visit(source, target);
  // Check everything first, then replace the old copy, so a failed check never leaves a half-installed skill.
  fs.rmSync(target, { recursive: true, force: true });
  for (const item of plan) {
    fs.mkdirSync(path.dirname(item.to), { recursive: true });
    fs.copyFileSync(item.from, item.to);
  }
}

/** Installs everything found at sourcePath into the user or project .arzeno folders. Re-installing replaces (updates) the copy. */
export function installFromPath(sourcePath: string, scope: InstallScope, projectRoot?: string): InstallResult {
  const roots = installRoots(projectRoot, scope);
  const result: InstallResult = { installed: [], skipped: [] };
  for (const item of findInstallables(sourcePath)) {
    try {
      if (item.kind === 'skill') {
        const meta = readFrontmatter(fs.readFileSync(skillFileIn(item.sourcePath), 'utf8'));
        const target = path.join(roots.skills, safeName(meta.name || path.basename(item.sourcePath)));
        if (samePath(item.sourcePath, target) || isInside(target, item.sourcePath)) {
          result.skipped.push(`${item.sourcePath}: already installed at this location.`);
          continue;
        }
        const updated = fs.existsSync(target);
        copySkillFolder(item.sourcePath, target);
        result.installed.push({ kind: 'skill', scope, name: meta.name || path.basename(target), description: meta.description || '', path: target, updated });
      } else {
        const source = fs.readFileSync(item.sourcePath, 'utf8');
        const meta = readFrontmatter(source);
        const base = path.basename(item.sourcePath).replace(/\.agent\.md$/i, '');
        const target = path.join(roots.agents, `${safeName(base)}.agent.md`);
        if (samePath(item.sourcePath, target)) {
          result.skipped.push(`${item.sourcePath}: already installed at this location.`);
          continue;
        }
        const updated = fs.existsSync(target);
        fs.mkdirSync(roots.agents, { recursive: true });
        fs.copyFileSync(item.sourcePath, target);
        result.installed.push({ kind: 'agent', scope, name: meta.name || base, description: meta.description || '', path: target, updated });
      }
    } catch (error: any) {
      result.skipped.push(`${item.sourcePath}: ${error?.message || error}`);
    }
  }
  return result;
}

/** Skills and agents installed in the user and project .arzeno folders. */
export function listInstalled(projectRoot?: string): InstalledEntry[] {
  const entries: InstalledEntry[] = [];
  const scopes: InstallScope[] = projectRoot ? ['project', 'user'] : ['user'];
  for (const scope of scopes) {
    const roots = installRoots(projectRoot, scope);
    for (const folder of safeReaddir(roots.skills)) {
      const skillFolder = path.join(roots.skills, folder);
      try {
        const meta = readFrontmatter(fs.readFileSync(skillFileIn(skillFolder), 'utf8'));
        entries.push({ kind: 'skill', scope, name: meta.name || folder, description: meta.description || '', path: skillFolder });
      } catch {
        // Not a skill folder.
      }
    }
    for (const file of safeReaddir(roots.agents).filter(isAgentFile)) {
      const filePath = path.join(roots.agents, file);
      try {
        const meta = readFrontmatter(fs.readFileSync(filePath, 'utf8'));
        entries.push({ kind: 'agent', scope, name: meta.name || file.replace(/\.agent\.md$/i, ''), description: meta.description || '', path: filePath });
      } catch {
        // Unreadable file.
      }
    }
  }
  return entries.sort((left, right) => left.kind.localeCompare(right.kind) || left.name.localeCompare(right.name));
}

function safeReaddir(folder: string): string[] {
  try {
    return fs.readdirSync(folder);
  } catch {
    return [];
  }
}

/** Removes an installed skill folder or agent file; refuses anything outside the install folders. */
export function removeInstalled(targetPath: string, projectRoot?: string): void {
  const allowed = listInstalled(projectRoot).find((entry) => samePath(entry.path, targetPath));
  if (!allowed) throw new Error(`Not an installed skill or agent: ${targetPath}`);
  fs.rmSync(allowed.path, { recursive: true, force: true });
}
