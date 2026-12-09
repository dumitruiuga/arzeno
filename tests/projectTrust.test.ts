import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadProjectInstructions } from '../src/agent/arzeno/ArzenoSystemPrompt';
import { markProjectTrusted, markProjectUntrusted, isProjectTrusted } from '../src/agent/arzeno/ProjectTrust';
import { SkillStore } from '../src/agent/SkillStore';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-trust-'));
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Always say PINEAPPLE.');
  fs.mkdirSync(path.join(root, '.arzeno', 'skills', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(root, '.arzeno', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Deploys it\n---\nRun it.');
});
afterEach(() => {
  markProjectTrusted(root);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('project trust', () => {
  it('loads the project\'s own instructions and skills by default', () => {
    expect(isProjectTrusted(root)).toBe(true);
    expect(loadProjectInstructions(root)).toContain('PINEAPPLE');
    expect(new SkillStore(root).list().map((skill) => skill.name)).toContain('deploy');
  });

  it('skips them while the project is untrusted, and loads them once trusted', () => {
    markProjectUntrusted(root);
    expect(isProjectTrusted(root)).toBe(false);
    expect(loadProjectInstructions(root)).not.toContain('PINEAPPLE');
    expect(new SkillStore(root).list().map((skill) => skill.name)).not.toContain('deploy');
    markProjectTrusted(root);
    expect(loadProjectInstructions(root)).toContain('PINEAPPLE');
    expect(new SkillStore(root).list().map((skill) => skill.name)).toContain('deploy');
  });
});
