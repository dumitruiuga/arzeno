import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';

export interface ScheduledPrompt {
  id: string;
  prompt: string;
  /** Next time it runs (ms since the epoch). */
  nextRun: number;
  /** Repeat every this many minutes. */
  everyMinutes?: number;
  /** Repeat every day at this local time, "HH:MM". */
  dailyAt?: string;
  lastRun?: number;
  createdAt: number;
}

const MAX_SCHEDULES = 20;

/** Schedules of one project, kept in ~/.arzeno/workspaces/<project id>/schedules.json. */
export class ScheduleStore {
  constructor(private readonly workspaceId: string, private readonly baseFolder = path.join(os.homedir(), '.arzeno', 'workspaces')) {}

  private get file(): string {
    return path.join(this.baseFolder, this.workspaceId, 'schedules.json');
  }

  list(): ScheduledPrompt[] {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(value) ? value.filter((item) => item && typeof item.id === 'string' && typeof item.prompt === 'string' && Number.isFinite(item.nextRun)) : [];
    } catch {
      return [];
    }
  }

  private save(items: ScheduledPrompt[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(items, null, 2), 'utf8');
  }

  create(input: { prompt: string; at?: string; everyMinutes?: number; dailyAt?: string }, now = Date.now()): ScheduledPrompt {
    const items = this.list();
    if (items.length >= MAX_SCHEDULES) throw new Error(`At most ${MAX_SCHEDULES} schedules per project; delete one first.`);
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error('prompt is required.');
    let nextRun: number;
    if (input.everyMinutes !== undefined) {
      if (!Number.isFinite(input.everyMinutes) || input.everyMinutes < 1) throw new Error('every_minutes must be at least 1.');
      nextRun = now + input.everyMinutes * 60000;
    } else if (input.dailyAt) {
      const next = nextDailyRun(input.dailyAt, now);
      if (next === undefined) throw new Error('daily_at must be a time like 09:30.');
      nextRun = next;
    } else if (input.at) {
      nextRun = Date.parse(input.at);
      if (!Number.isFinite(nextRun)) throw new Error('at must be an ISO date-time like 2026-12-09T09:30:00.');
      if (nextRun < now) throw new Error('at is in the past.');
    } else {
      throw new Error('Give one of: at, every_minutes, daily_at.');
    }
    const item: ScheduledPrompt = { id: crypto.randomBytes(3).toString('hex'), prompt, nextRun, everyMinutes: input.everyMinutes, dailyAt: input.everyMinutes === undefined ? input.dailyAt : undefined, createdAt: now };
    this.save([...items, item]);
    return item;
  }

  delete(id: string): boolean {
    const items = this.list();
    const kept = items.filter((item) => item.id !== id);
    if (kept.length === items.length) return false;
    this.save(kept);
    return true;
  }

  /** Takes the schedules that are due: repeating ones move to their next run, single ones are removed. */
  takeDue(now = Date.now()): ScheduledPrompt[] {
    const items = this.list();
    const due = items.filter((item) => item.nextRun <= now);
    if (due.length === 0) return [];
    const remaining: ScheduledPrompt[] = [];
    for (const item of items) {
      if (item.nextRun > now) { remaining.push(item); continue; }
      if (item.everyMinutes) remaining.push({ ...item, lastRun: now, nextRun: now + item.everyMinutes * 60000 });
      else if (item.dailyAt) remaining.push({ ...item, lastRun: now, nextRun: nextDailyRun(item.dailyAt, now) ?? now + 86400000 });
    }
    this.save(remaining);
    return due;
  }
}

export function nextDailyRun(time: string, now: number): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return undefined;
  const next = new Date(now);
  next.setHours(hours, minutes, 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next.getTime();
}

export function describeSchedule(item: ScheduledPrompt): string {
  const when = item.everyMinutes ? `every ${item.everyMinutes} min` : item.dailyAt ? `daily at ${item.dailyAt}` : 'once';
  return `${item.id}  ${when}, next ${new Date(item.nextRun).toLocaleString()}  "${item.prompt.slice(0, 80)}"`;
}
