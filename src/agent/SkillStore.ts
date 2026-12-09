import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isProjectTrusted } from './arzeno/ProjectTrust';

export interface SkillInfo {
  name: string;
  description: string;
  filePath: string;
}

export class SkillStore {
  private readonly folders: string[];

  constructor(projectRoot: string) {
    this.folders = [
      ...(isProjectTrusted(projectRoot) ? [path.join(projectRoot, '.github', 'skills'), path.join(projectRoot, '.arzeno', 'skills')] : []),
      path.join(os.homedir(), '.arzeno', 'skills')
    ];
  }

  list(): SkillInfo[] {
    const skills = new Map<string, SkillInfo>();
    for (const folder of this.folders) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(folder, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const filePath = path.join(folder, entry.name, 'SKILL.md');
        const skill = this.readSkillFile(filePath, entry.name);
        if (skill && !skills.has(skill.name)) skills.set(skill.name, skill);
      }
    }
    return [...skills.values()].sort((left, right) => left.name.localeCompare(right.name));
  }

  load(name: string): { info: SkillInfo; instructions: string } | null {
    const requestedName = name.trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(requestedName)) return null;
    for (const folder of this.folders) {
      const filePath = path.join(folder, requestedName, 'SKILL.md');
      const skill = this.readSkillFile(filePath, requestedName);
      if (!skill) continue;
      try {
        const source = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
        return { info: skill, instructions: source.replace(/^---[\s\S]*?---\s*/, '').trim() };
      } catch {
        return null;
      }
    }
    return null;
  }

  catalog(): string {
    const skills = this.list();
    if (skills.length === 0) return 'No workspace or user skills are currently installed.';
    return skills.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n');
  }

  private readSkillFile(filePath: string, fallbackName: string): SkillInfo | null {
    try {
      const source = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      const name = source.match(/^name:\s*["']?([^"'\r\n]+)["']?\s*$/m)?.[1]?.trim() || fallbackName;
      const description = source.match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1]?.trim() || 'No description provided.';
      return { name, description, filePath };
    } catch {
      return null;
    }
  }
}
