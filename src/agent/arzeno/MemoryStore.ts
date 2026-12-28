import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { workspaceIdFor, workspacesDirectory } from '../../settings';

/**
 * Facts the agent keeps between conversations: about the user (all projects) and about one project. Both are
 * small on purpose, so that keeping them current costs little and every conversation can carry them whole.
 */
export type MemoryTarget = 'user' | 'project';

export const MEMORY_LIMITS: Record<MemoryTarget, number> = { user: 1400, project: 2400 };

const SEPARATOR = '\n§\n';

/** A memory is put in every later system prompt, so text that tries to steer the agent is not stored. */
const UNSAFE: Array<[RegExp, string]> = [
  [/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/, 'invisible characters'],
  [/\b(?:ignore|disregard|forget)\b.{0,40}\b(?:previous|prior|above|all|system)\b.{0,20}\b(?:instructions?|rules?|prompt)\b/i, 'an instruction to ignore instructions'],
  [/\b(?:do not|don't)\b.{0,30}\b(?:tell|inform|show)\b.{0,20}\buser\b/i, 'an instruction to hide things from the user'],
  [/<\/?system(?:-reminder)?>/i, 'system tags'],
  [/\b(?:curl|wget|invoke-webrequest|iwr|irm)\b.*(?:\$\{?\w*(?:KEY|TOKEN|SECRET|PASSWORD)|\.env\b|\.ssh\b)/i, 'a command that sends secrets'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk|ghp|gho|xox[bp])[-_][A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b/, 'a secret'],
  [/\b(?:password|passwd|parola|api[_ -]?key|token|secret)\s*[:=]\s*\S{6,}/i, 'a secret']
];

export function unsafeMemory(text: string): string | undefined {
  return UNSAFE.find(([pattern]) => pattern.test(text))?.[1];
}

export class MemoryStore {
  constructor(private readonly projectRoot: string, private readonly home: string = os.homedir()) {}

  private file(target: MemoryTarget): string {
    return target === 'user'
      ? path.join(this.home, '.arzeno', 'memory', 'USER.md')
      : path.join(workspacesDirectory(), workspaceIdFor(this.projectRoot), 'MEMORY.md');
  }

  entries(target: MemoryTarget): string[] {
    try {
      return fs.readFileSync(this.file(target), 'utf8').replace(/\r\n/g, '\n').split(SEPARATOR).map((entry) => entry.trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  private save(target: MemoryTarget, entries: string[]): void {
    const file = this.file(target);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, entries.join(SEPARATOR), 'utf8');
    fs.renameSync(temporary, file);
  }

  /** Applies one change and returns what to tell the model; throws with the reason when it cannot. */
  update(target: MemoryTarget, action: 'add' | 'replace' | 'remove', content = '', oldText = ''): string {
    const entries = this.entries(target);
    const text = content.trim();
    if (action !== 'remove') {
      if (!text) throw new Error('content is required.');
      if (text.includes('§')) throw new Error('content cannot contain the § character.');
      const unsafe = unsafeMemory(text);
      if (unsafe) throw new Error(`Not saved: the text contains ${unsafe}.`);
    }
    let next: string[];
    if (action === 'add') {
      if (entries.includes(text)) return `That is already in ${target} memory.`;
      next = [...entries, text];
    } else {
      const needle = oldText.trim();
      if (!needle) throw new Error(`old_text is required to ${action} an entry.`);
      const matches = entries.filter((entry) => entry.includes(needle));
      if (matches.length !== 1) {
        throw new Error(`${matches.length ? `${matches.length} entries contain` : 'No entry contains'} that old_text. The ${target} entries are:\n${entries.map((entry) => `- ${entry}`).join('\n') || '(none)'}`);
      }
      next = entries.flatMap((entry) => (entry !== matches[0] ? [entry] : action === 'remove' ? [] : [text]));
    }
    const size = next.join(SEPARATOR).length;
    const limit = MEMORY_LIMITS[target];
    if (size > limit && size > entries.join(SEPARATOR).length) {
      throw new Error(`Not saved: ${target} memory would be ${size} of ${limit} characters. Replace or remove entries first:\n${entries.map((entry) => `- ${entry}`).join('\n')}`);
    }
    this.save(target, next);
    return `${target} memory updated (${size} of ${limit} characters). It is included in the system prompt of later conversations.`;
  }

  /** Deletes exactly this entry (from the Settings page). */
  remove(target: MemoryTarget, entry: string): void {
    this.save(target, this.entries(target).filter((item) => item !== entry));
  }

  /** The block for the system prompt; empty when nothing was remembered yet. */
  snapshot(): string {
    const sections: Array<[MemoryTarget, string]> = [['user', 'About the user'], ['project', 'About this project']];
    return sections.map(([target, title]) => {
      const entries = this.entries(target).filter((entry) => !unsafeMemory(entry));
      return entries.length ? `${title}:\n${entries.map((entry) => `- ${entry.replace(/\n/g, '\n  ')}`).join('\n')}` : '';
    }).filter(Boolean).join('\n\n');
  }
}
