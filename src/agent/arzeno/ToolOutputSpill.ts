import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { agentTempRoot } from '../AgentRuntime';

export const DEFAULT_SPILL_THRESHOLD_CHARS = 30000;
const HEAD_CHARS = 12000;
const TAIL_CHARS = 6000;

/** Tools that page their own output (read_file) or whose output is the file itself: never spilled. */
const NEVER_SPILLED = new Set(['read_file', 'todo_write', 'ask_user', 'exit_plan_mode']);

export interface SpillResult {
  text: string;
  /** Where the full text was saved; undefined when it was short enough to stay as it is. */
  file?: string;
}

/**
 * A tool result longer than the threshold is saved in full under the agent's temp folder, and the model gets its
 * start and end plus the file's path: it can read exactly the part it needs with read_file (offset/limit) or grep
 * instead of losing the middle, and the conversation does not carry tens of thousands of characters it may never need.
 */
export function spillLargeOutput(toolName: string, text: string, threshold: number | undefined): SpillResult {
  const limit = threshold ?? DEFAULT_SPILL_THRESHOLD_CHARS;
  if (limit <= 0 || text.length <= limit || NEVER_SPILLED.has(toolName)) return { text };
  const folder = path.join(agentTempRoot(), 'spill');
  const safeTool = toolName.replace(/[^a-z0-9_-]/gi, '_').slice(0, 40) || 'tool';
  const file = path.join(folder, `${Date.now()}-${safeTool}-${crypto.randomBytes(3).toString('hex')}.txt`);
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  } catch {
    // No place to save it: fall back to cutting the middle, as before.
    return { text: `${text.slice(0, HEAD_CHARS)}\n\n... [${text.length - HEAD_CHARS - TAIL_CHARS} characters cut] ...\n\n${text.slice(-TAIL_CHARS)}` };
  }
  const lines = text.split('\n').length;
  const head = text.slice(0, HEAD_CHARS);
  const tail = text.slice(-TAIL_CHARS);
  return {
    file,
    text: [
      head,
      '',
      `... [${text.length - HEAD_CHARS - TAIL_CHARS} characters in the middle not shown] ...`,
      '',
      tail,
      '',
      `[Output too long: ${text.length} characters, ${lines} lines. The full output is saved in ${file}. Read the part you need with read_file (file_path, offset, limit) or search it with grep; do not run the command again just to see more.]`
    ].join('\n')
  };
}
