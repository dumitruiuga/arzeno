import { ToolCall } from '../../types';
import { ToolResult } from './types';
import { BackgroundShellManager } from './ShellRunner';

export type SubagentType = 'explore' | 'general-purpose';

export const READ_ONLY_MODE_TOOLS = ['read_file', 'glob', 'grep', 'list_directory', 'list_skills', 'load_skill', 'search_skills', 'todo_write', 'ask_user', 'task', 'web_fetch', 'web_search', 'lsp', 'browser'];
/** Ask mode: reading and searching only. */
export const ASK_MODE_TOOLS = ['read_file', 'glob', 'grep', 'list_directory'];
export const MAX_IDENTICAL_CALLS = 10;
/**
 * A shell command may rightly run again after a change (npm test after an edit), so it counts as a repeat only
 * when nothing changed since and it printed the same; the fourth such run is answered with the earlier output.
 */
export const MAX_IDENTICAL_SHELL_CALLS = 4;
/** Tools that change nothing: running them between two identical shell commands does not make the second one new. */
export const STATE_PRESERVING_TOOLS = new Set(['read_file', 'glob', 'grep', 'list_directory', 'list_skills', 'load_skill', 'search_skills', 'todo_write', 'web_fetch', 'web_search', 'lsp', 'shell_output']);
export const FAILURE_REMINDER_THRESHOLD = 5;
export const MAX_CONSECUTIVE_FAILURES = 10;
export const MAX_REPEAT_STRIKES = 2;
/** More calls than this in one response are not executed (models sometimes emit dozens of guessed reads at once). */
export const MAX_TOOL_CALLS_PER_RESPONSE = 16;
export const TODO_REMINDER_INTERVAL = 10;
export const MAX_PROVIDER_RETRIES = 4;
/** How many times an active goal sends the agent back to work within one request. */
export const MAX_GOAL_ROUNDS = 6;
export const SUBAGENT_MAX_STEPS = 60;
/** Tool name of a sub-agent's own text in the log (not a real tool; the UI renders it as a message in the card). */
export const SUBAGENT_MESSAGE_TOOL = 'subagent_message';
/** Explore sub-agents report back sooner: on a local model every step can take minutes. */
export const EXPLORE_MAX_STEPS = 30;
/** Reminders sent when the model only announces its next step instead of calling a tool. */
export const MAX_ANNOUNCEMENT_NUDGES = 2;
/** Replies cut off at the output limit (finish_reason "length") that are retried before the run stops with an explanation. */
export const MAX_LENGTH_RECOVERIES = 3;
export const CLEARED_MARKER = '[Cleared to save context]';
export const CLEARED_TOOL_RESULT = `${CLEARED_MARKER} This older tool result is no longer needed: it belongs to an earlier, finished request or was superseded by a newer identical call.`;
/** How much of a cleared result from an earlier request stays as a hint of what it contained. */
export const CLEARED_GIST_CHARS = 120;
export const MAX_REPEATED_READS = 8;
export const MAX_REPEATED_RESULT_CHARS = 6000;
export const REPEATED_CALL_PREFIX = 'This exact ';
export const REMINDER_SUFFIX = /\n\n<system-reminder>[\s\S]*<\/system-reminder>$/;

/** One background-shell registry per extension host, so shell ids survive engine re-creation between turns. */
export const sharedBackgroundShells = new BackgroundShellManager();

/** Stops every background command (dev servers, watchers) started by the agent; called when the extension deactivates. */
export function killAllBackgroundShells(): void {
  sharedBackgroundShells.killAll();
}

/** Background commands for the UI's Background tasks panel. */
export function listBackgroundShells(): ReturnType<BackgroundShellManager['list']> {
  return sharedBackgroundShells.list();
}

export function killBackgroundShell(id: string): string {
  return sharedBackgroundShells.kill(id);
}

export interface ToolRun {
  call: ToolCall;
  result: ToolResult;
}
