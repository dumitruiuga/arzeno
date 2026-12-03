import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findInstallables, installFromPath, listInstalled, removeInstalled, safeName } from '../src/agent/LocalInstaller';
import { SkillStore } from '../src/agent/SkillStore';

let sandbox: string;
let home: string;
let project: string;
let source: string;
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

const write = (filePath: string, content: string | Buffer) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
};

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'local-install-'));
  home = path.join(sandbox, 'home');
  project = path.join(sandbox, 'project');
  source = path.join(sandbox, 'source');
  fs.mkdirSync(home);
  fs.mkdirSync(project);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  write(path.join(source, 'skills', 'pdf-tools', 'SKILL.md'), '---\nname: pdf-tools\ndescription: Work with PDF files\n---\nUse the scripts.');
  write(path.join(source, 'skills', 'pdf-tools', 'scripts', 'merge.py'), 'print("merge")');
  write(path.join(source, 'skills', 'pdf-tools', 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10]));
  write(path.join(source, 'skills', 'pdf-tools', 'node_modules', 'dep', 'index.js'), 'ignored');
  write(path.join(source, 'agents', 'reviewer.agent.md'), '---\nname: Reviewer\ndescription: Reviews code\n---\nReview carefully.');
  write(path.join(source, 'README.md'), '# not installable');
});

afterEach(() => {
  process.env.HOME = savedEnv.HOME;
  process.env.USERPROFILE = savedEnv.USERPROFILE;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('LocalInstaller', () => {
  it('finds every skill folder and agent file inside a folder', () => {
    const found = findInstallables(source).map((item) => `${item.kind}:${path.basename(item.sourcePath)}`).sort();
    expect(found).toEqual(['agent:reviewer.agent.md', 'skill:pdf-tools']);
  });

  it('accepts a single SKILL.md, a skill folder or an *.agent.md file, and rejects other files', () => {
    expect(findInstallables(path.join(source, 'skills', 'pdf-tools', 'SKILL.md'))).toEqual([{ kind: 'skill', sourcePath: path.join(source, 'skills', 'pdf-tools') }]);
    expect(findInstallables(path.join(source, 'skills', 'pdf-tools'))[0].kind).toBe('skill');
    expect(findInstallables(path.join(source, 'agents', 'reviewer.agent.md'))[0].kind).toBe('agent');
    expect(() => findInstallables(path.join(source, 'README.md'))).toThrow(/neither a SKILL\.md nor an \*\.agent\.md/);
    fs.mkdirSync(path.join(sandbox, 'empty'));
    expect(() => findInstallables(path.join(sandbox, 'empty'))).toThrow(/No skills or agents found/);
  });

  it('installs into the project, copies skill resources byte for byte and skips dependency folders', () => {
    const result = installFromPath(source, 'project', project);
    expect(result.skipped).toEqual([]);
    expect(result.installed.map((entry) => `${entry.kind}:${entry.name}:${entry.updated}`).sort()).toEqual(['agent:Reviewer:false', 'skill:pdf-tools:false']);
    const skillRoot = path.join(project, '.arzeno', 'skills', 'pdf-tools');
    expect(fs.readFileSync(path.join(skillRoot, 'assets', 'logo.png'))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10]));
    expect(fs.existsSync(path.join(skillRoot, 'scripts', 'merge.py'))).toBe(true);
    expect(fs.existsSync(path.join(skillRoot, 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.arzeno', 'agents', 'reviewer.agent.md'))).toBe(true);
    // The agent's skill loader sees the new skill right away.
    expect(new SkillStore(project).load('pdf-tools')?.instructions).toBe('Use the scripts.');
  });

  it('installs for the user and replaces an existing copy on re-install', () => {
    installFromPath(path.join(source, 'skills', 'pdf-tools'), 'user', project);
    write(path.join(source, 'skills', 'pdf-tools', 'SKILL.md'), '---\nname: pdf-tools\ndescription: Updated\n---\nNew.');
    fs.rmSync(path.join(source, 'skills', 'pdf-tools', 'scripts'), { recursive: true });
    const again = installFromPath(path.join(source, 'skills', 'pdf-tools'), 'user', project);
    expect(again.installed[0].updated).toBe(true);
    const target = path.join(home, '.arzeno', 'skills', 'pdf-tools');
    expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toContain('Updated');
    expect(fs.existsSync(path.join(target, 'scripts'))).toBe(false);
  });

  it('skips a skill that is already the installed copy', () => {
    installFromPath(source, 'user', project);
    const result = installFromPath(path.join(home, '.arzeno'), 'user', project);
    expect(result.installed).toEqual([]);
    expect(result.skipped.length).toBe(2);
  });

  it('lists installed items per scope and removes only installed paths', () => {
    installFromPath(path.join(source, 'agents'), 'user', project);
    installFromPath(path.join(source, 'skills'), 'project', project);
    const listed = listInstalled(project).map((entry) => `${entry.scope}:${entry.kind}:${entry.name}`);
    expect(listed).toEqual(['user:agent:Reviewer', 'project:skill:pdf-tools']);
    expect(() => removeInstalled(path.join(source, 'skills', 'pdf-tools'), project)).toThrow(/Not an installed skill or agent/);
    removeInstalled(path.join(project, '.arzeno', 'skills', 'pdf-tools'), project);
    expect(listInstalled(project).map((entry) => entry.name)).toEqual(['Reviewer']);
  });

  it('requires an open project for project installs and sanitizes names', () => {
    expect(() => installFromPath(source, 'project', undefined)).toThrow(/Open a folder/);
    expect(safeName('My Skill / v2')).toBe('My-Skill-v2');
    expect(() => safeName('../..')).toThrow();
  });
});
