import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../src/agent/AgentStore';
import { SkillStore } from '../src/agent/SkillStore';

describe('AgentStore built-in items', () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-store-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('installs a skill as a folder with a SKILL.md, so the agent can find and load it', async () => {
    const store = new AgentStore();
    await store.install('skill.code-review');
    expect(fs.existsSync(path.join(home, '.arzeno', 'skills', 'code-review', 'SKILL.md'))).toBe(true);
    const skills = new SkillStore(path.join(home, 'project'));
    expect(skills.list().map((skill) => skill.name)).toContain('code-review');
    expect(skills.load('code-review')?.instructions).toContain('Report concrete findings first');
    expect(store.list().find((item) => item.id === 'skill.code-review')?.installed).toBe(true);
    expect(await store.uninstall('skill.code-review')).toBe(true);
    expect(skills.list()).toEqual([]);
  });

  it('installs an agent as a single file', async () => {
    const store = new AgentStore();
    await store.install('agent.implementer');
    expect(fs.statSync(path.join(home, '.arzeno', 'agents', 'implementer.agent.md')).isFile()).toBe(true);
    expect(store.list().find((item) => item.id === 'agent.implementer')?.installed).toBe(true);
  });
});
