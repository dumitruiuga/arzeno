import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { SkillStore } from '../src/agent/SkillStore';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe('SkillStore', () => {
  it('discovers frontmatter and loads the skill body', async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'arzeno-skills-'));
    temporaryDirectories.push(projectRoot);
    const skillDirectory = path.join(projectRoot, '.github', 'skills', 'frontend-design');
    await fs.mkdir(skillDirectory, { recursive: true });
    await fs.writeFile(path.join(skillDirectory, 'SKILL.md'), `---\nname: frontend-design\ndescription: Build polished frontend interfaces.\n---\n\nUse the existing design system.\n`, 'utf8');

    const store = new SkillStore(projectRoot);
    expect(store.list()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'frontend-design', description: 'Build polished frontend interfaces.' })]));
    expect(store.load('frontend-design')?.instructions).toContain('Use the existing design system.');
    expect(store.catalog()).toContain('frontend-design: Build polished frontend interfaces.');
  });

  it('rejects unknown and traversal skill names', async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'arzeno-skills-'));
    temporaryDirectories.push(projectRoot);
    const store = new SkillStore(projectRoot);

    expect(store.load('../SKILL.md')).toBeNull();
    expect(store.load('missing-skill')).toBeNull();
  });
});
