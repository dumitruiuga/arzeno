import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as https from 'https';
import { createHash } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { StoreItem } from '../types/messages';

const execFileAsync = promisify(execFile);

const STORE_ITEMS: StoreItem[] = [
  {
    id: 'skill.frontend-design',
    kind: 'skill',
    name: 'Frontend Design',
    description: 'Create distinctive, production-grade web interfaces with intentional visual direction.',
    fileName: 'frontend-design',
    source: 'local',
    content: `---\nname: frontend-design\ndescription: Create distinctive, production-grade web interfaces with intentional visual direction.\n---\n\nChoose a clear visual concept before coding. Match the layout, typography, colors, motion, and assets to the product domain. Preserve existing design-system conventions when working in an established interface. Build the real usable experience first, keep controls accessible, and verify desktop and mobile layouts before finishing.\n`
  },
  {
    id: 'skill.code-review',
    kind: 'skill',
    name: 'Code Review',
    description: 'Review changes for bugs, regressions, security risks, and missing tests.',
    fileName: 'code-review',
    source: 'local',
    content: `---\nname: code-review\ndescription: Review changes for bugs, regressions, security risks, and missing tests.\n---\n\nInspect the changed behavior and its call sites. Report concrete findings first, ordered by severity, with file and line references. Check error paths, permissions, data validation, compatibility, and test coverage. Do not modify files unless explicitly requested.\n`
  },
  {
    id: 'agent.implementer',
    kind: 'agent',
    name: 'Implementer',
    description: 'Implement focused changes using existing project patterns and verify them.',
    fileName: 'implementer.agent.md',
    source: 'local',
    content: `---\nname: Implementer\ndescription: Implement focused changes using existing project patterns and verify them.\n---\n\nInspect the nearest owning abstraction first. Make the smallest coherent edit that addresses the request, then run the narrowest relevant validation before expanding scope. Keep unrelated changes untouched and summarize verification results.\n`
  }
];

export class AgentStore {
  list(): StoreItem[] {
    return STORE_ITEMS.map((item) => ({ ...item, installed: this.isInstalled(item) }));
  }

  async listAll(): Promise<StoreItem[]> {
    return this.list();
  }

  async search(query: string): Promise<StoreItem[]> {
    const normalizedQuery = query.trim();
    if (normalizedQuery.length < 2) throw new Error('Skill search requires at least 2 characters.');
    if (!/^[a-zA-Z0-9._:+#\-\s]+$/.test(normalizedQuery)) throw new Error('Skill search contains unsupported characters.');
    return this.searchWithCli(normalizedQuery);
  }

  private async searchWithCli(query: string): Promise<StoreItem[]> {
    try {
      const queries = [query, ...query.split(/\s+/)
        .map((word) => word.replace(/[^a-zA-Z0-9._:+#-]/g, ''))
        .filter((word) => word.length >= 3)
        .slice(0, 4)];
      const results = new Map<string, StoreItem>();
      for (const candidate of queries) {
        const { stdout } = await this.runSkillsCli(['find', candidate], os.tmpdir());
        for (const item of this.parseCliResults(stdout)) results.set(item.id, item);
        if (results.size >= 20) break;
      }
      return Promise.all([...results.values()].map(async (result) => {
        const description = await this.fetchSkillDescription(result.id.slice('skills.sh:'.length));
        return { ...(description ? { ...result, description } : result), installed: Boolean(this.findExistingSkill(result.fileName)) };
      }));
    } catch (error: any) {
      const detail = error?.stderr?.trim() || error?.message || String(error);
      throw new Error(`Could not search skills with the skills CLI: ${detail}`);
    }
  }

  private parseCliResults(stdout: string): StoreItem[] {
    const results: StoreItem[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const cleanLine = line.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').trim();
      const match = cleanLine.match(/^([^\s/]+\/[^\s@]+)@([^\s]+)\s+([\d.,]+[KM]?)\s+installs?$/i);
      if (!match) continue;
      const source = match[1];
      const slug = match[2];
      results.push({
        id: `skills.sh:${source}/${slug}`,
        kind: 'skill',
        name: slug,
        description: `Skill from ${source}. ${match[3]} installs.`,
        fileName: slug,
        content: '',
        source: 'skills.sh',
        installs: this.parseInstallCount(match[3])
      });
    }
    return results;
  }

  private parseInstallCount(value: string): number | undefined {
    const normalized = value.trim().toUpperCase().replace(/,/g, '');
    const match = normalized.match(/^([\d.]+)([KM]?)$/);
    if (!match) return undefined;
    const multiplier = match[2] === 'M' ? 1_000_000 : match[2] === 'K' ? 1_000 : 1;
    return Math.round(Number(match[1]) * multiplier);
  }

  private async fetchSkillDescription(skillId: string): Promise<string | undefined> {
    try {
      const content = await this.fetchSkillContent(skillId);
      const separator = skillId.lastIndexOf('/');
      const source = skillId.slice(0, separator);
      const description = content.match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1]?.trim();
      return description ? `${description} (${source})` : undefined;
    } catch {
      return undefined;
    }
  }

  private async fetchSkillContent(skillId: string): Promise<string> {
    const separator = skillId.lastIndexOf('/');
    if (separator <= 0 || separator === skillId.length - 1) throw new Error(`Invalid skills.sh skill id: ${skillId}`);
    const source = skillId.slice(0, separator);
    const slug = skillId.slice(separator + 1);
    const candidates = [
      `https://raw.githubusercontent.com/${source}/main/skills/${slug}/SKILL.md`,
      `https://raw.githubusercontent.com/${source}/main/${slug}/SKILL.md`,
      `https://raw.githubusercontent.com/${source}/master/skills/${slug}/SKILL.md`,
      `https://raw.githubusercontent.com/${source}/master/${slug}/SKILL.md`
    ];
    for (const url of candidates) {
      try {
        const content = await this.requestText(url);
        return content;
      } catch {
        continue;
      }
    }
    throw new Error(`Could not find online SKILL.md for ${skillId}`);
  }

  private contentHash(content: string): string {
    return createHash('sha256').update(content.replace(/\r\n/g, '\n').trim()).digest('hex');
  }

  async install(id: string): Promise<StoreItem> {
    const item = STORE_ITEMS.find((entry) => entry.id === id);
    if (item) {
      // A skill is a folder with a SKILL.md (that is what SkillStore reads); an agent is a single file.
      const target = path.join(os.homedir(), '.arzeno', item.kind === 'skill' ? 'skills' : 'agents', item.fileName);
      this.writeFile(item.kind === 'skill' ? path.join(target, 'SKILL.md') : target, item.content);
      return { ...item };
    }
    if (!id.startsWith('skills.sh:')) throw new Error(`Store item not found: ${id}`);
    return this.installRemote(id.slice('skills.sh:'.length));
  }

  async preview(id: string): Promise<{ name: string; description: string }> {
    if (!id.startsWith('skills.sh:')) throw new Error(`Online skill preview is not available for: ${id}`);
    const skillId = id.slice('skills.sh:'.length);
    const content = await this.fetchSkillContent(skillId);
    const name = content.match(/^name:\s*["']?([^"'\r\n]+)["']?\s*$/m)?.[1]?.trim() || skillId.slice(skillId.lastIndexOf('/') + 1);
    const description = content.match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1]?.trim() || `Skill from ${skillId.slice(0, skillId.lastIndexOf('/'))}.`;
    return { name, description };
  }

  async uninstall(id: string): Promise<boolean> {
    const item = STORE_ITEMS.find((entry) => entry.id === id);
    if (item) {
      const filePath = path.join(os.homedir(), '.arzeno', item.kind === 'skill' ? 'skills' : 'agents', item.fileName);
      if (!fs.existsSync(filePath)) return false;
      fs.rmSync(filePath, { recursive: true, force: true });
      return true;
    }
    if (!id.startsWith('skills.sh:')) throw new Error(`Store item not found: ${id}`);
    const skillId = id.slice('skills.sh:'.length);
    const slug = skillId.slice(skillId.lastIndexOf('/') + 1);
    const existing = this.findExistingSkill(slug);
    if (!existing) return false;
    fs.rmSync(path.dirname(existing.filePath), { recursive: true, force: true });
    return true;
  }

  async checkForUpdate(id: string): Promise<{ installed: boolean; updateAvailable: boolean }> {
    if (!id.startsWith('skills.sh:')) throw new Error(`Online update is not available for: ${id}`);
    const skillId = id.slice('skills.sh:'.length);
    const separator = skillId.lastIndexOf('/');
    if (separator <= 0 || separator === skillId.length - 1) throw new Error(`Invalid skills.sh skill id: ${skillId}`);
    const slug = skillId.slice(separator + 1);
    const local = this.findExistingSkill(slug);
    if (!local) return { installed: false, updateAvailable: false };
    const onlineContent = await this.fetchSkillContent(skillId);
    return { installed: true, updateAvailable: this.contentHash(local.content) !== this.contentHash(onlineContent) };
  }

  async update(id: string): Promise<StoreItem | undefined> {
    if (!id.startsWith('skills.sh:')) throw new Error(`Online update is not available for: ${id}`);
    const result = await this.checkForUpdate(id);
    if (!result.installed || !result.updateAvailable) return undefined;
    return this.installRemote(id.slice('skills.sh:'.length), true);
  }
  private async installRemote(skillId: string, force = false): Promise<StoreItem> {
    const separator = skillId.lastIndexOf('/');
    if (separator <= 0 || separator === skillId.length - 1) throw new Error(`Invalid skills.sh skill id: ${skillId}`);
    const source = skillId.slice(0, separator);
    const slug = skillId.slice(separator + 1);
    const existing = this.findExistingSkill(slug);
    if (existing && !force) {
      const folderName = path.basename(path.dirname(existing.filePath));
      return { id: `skills.sh:local/${slug}`, kind: 'skill', name: existing.name, description: existing.description, fileName: folderName, content: existing.content, source: 'local' };
    }
    return this.installRemoteWithCli(source, slug, skillId);
  }

  private isInstalled(item: StoreItem): boolean {
    return fs.existsSync(path.join(os.homedir(), '.arzeno', item.kind === 'skill' ? 'skills' : 'agents', item.fileName));
  }

  private findExistingSkill(slug: string): { content: string; filePath: string; name: string; description: string } | undefined {
    const skillsRoot = path.join(os.homedir(), '.arzeno', 'skills');
    if (!fs.existsSync(skillsRoot)) return undefined;
    const candidates = fs.readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.toLowerCase() === slug.toLowerCase())
      .map((entry) => path.join(skillsRoot, entry.name, 'SKILL.md'));
    const filePath = candidates.find((candidate) => fs.existsSync(candidate));
    if (!filePath) return undefined;
    const content = fs.readFileSync(filePath, 'utf8');
    const folderName = path.basename(path.dirname(filePath));
    const name = content.match(/^name:\s*["']?([^"'\r\n]+)["']?\s*$/m)?.[1]?.trim() || folderName;
    const description = content.match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1]?.trim() || `Skill ${name} already installed locally.`;
    return { content, filePath, name, description };
  }

  private async installRemoteWithCli(source: string, slug: string, skillId: string): Promise<StoreItem> {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-skill-'));
    try {
      const packageName = source;
      await this.runSkillsCli(['add', packageName, '--skill', slug, '--copy', '--yes'], temporaryRoot);
      const installedRoot = path.join(temporaryRoot, '.agents', 'skills');
      const skillRoot = this.findInstalledSkill(installedRoot, slug);
      if (!skillRoot) throw new Error('The skills CLI did not produce a local SKILL.md file.');
      const skillFilePath = path.join(skillRoot, 'SKILL.md');
      const skillContent = fs.readFileSync(skillFilePath, 'utf8');
      const folderName = this.safeName(path.basename(skillRoot));
      const targetRoot = path.join(os.homedir(), '.arzeno', 'skills', folderName);
      this.copySkillFiles(skillRoot, targetRoot);
      const name = skillContent.match(/^name:\s*["']?([^"'\r\n]+)["']?\s*$/m)?.[1]?.trim() || folderName;
      const description = skillContent.match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1]?.trim() || `Skill from ${source}.`;
      return { id: `skills.sh:${skillId}`, kind: 'skill', name, description, fileName: folderName, content: skillContent, source: 'skills.sh' };
    } catch (error: any) {
      const detail = error?.stderr?.trim() || error?.message || String(error);
      throw new Error(`Could not install with the skills CLI: ${detail}`);
    } finally {
      fs.rmSync(temporaryRoot, { recursive: true, force: true });
    }
  }

  private findInstalledSkill(root: string, slug: string): string | undefined {
    if (!fs.existsSync(root)) return undefined;
    const candidates = [path.join(root, slug), ...fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name))];
    return candidates.find((candidate) => fs.existsSync(path.join(candidate, 'SKILL.md')));
  }

  private copySkillFiles(sourceRoot: string, targetRoot: string): void {
    const visit = (current: string, relative = '') => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        const safeRelative = this.safeRelativePath(childRelative);
        const sourcePath = path.join(current, entry.name);
        const targetPath = path.join(targetRoot, ...safeRelative.split('/'));
        if (entry.isDirectory()) visit(sourcePath, childRelative);
        else this.writeFile(targetPath, fs.readFileSync(sourcePath, 'utf8'));
      }
    };
    visit(sourceRoot);
  }

  private writeFile(filePath: string, content: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
  }

  private runSkillsCli(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
    const commandArgs = ['--yes', 'skills', ...args];
    const command = process.platform === 'win32'
      ? ['npx.cmd', ...commandArgs.map((argument) => this.quoteCmdArgument(argument))].join(' ')
      : undefined;
    const executable = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : 'npx';
    const executableArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command!] : commandArgs;
    return execFileAsync(executable, executableArgs, {
      cwd,
      timeout: 120000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024
    });
  }

  private quoteCmdArgument(value: string): string {
    return /^[a-zA-Z0-9._:+#/@%=-]+$/.test(value)
      ? value
      : `"${value.replace(/"/g, '""')}"`;
  }

  private safeName(value: string): string {
    if (!/^[a-z0-9-]+$/.test(value)) throw new Error(`Invalid skill folder name: ${value}`);
    return value;
  }

  private safeRelativePath(value: string): string {
    const normalized = value.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.split('/').some((part) => part === '..' || part === '.')) throw new Error(`Unsafe skill file path: ${value}`);
    return normalized;
  }
  private requestText(url: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const request = https.get(url, { headers: { Accept: 'application/json', 'User-Agent': 'Arzeno' } }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => {
          if ((response.statusCode || 500) >= 400) return reject(new Error(`skills.sh returned HTTP ${response.statusCode}`));
          resolve(body);
        });
      });
      request.setTimeout(15000, () => request.destroy(new Error('skills.sh request timed out.')));
      request.on('error', reject);
    });
  }
}