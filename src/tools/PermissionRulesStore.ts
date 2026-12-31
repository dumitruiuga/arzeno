import { PermissionRule } from '../types';
import { hasShellMetacharacters, isReadOnlySegment, splitSegments, withoutHarmlessRedirects } from '../agent/arzeno/ShellRunner';

export type PermissionDecision = 'allow' | 'deny' | 'ask';

/** What `*` stands for in an allow rule for a command: anything but what starts another command or a redirection. */
const WITHIN_ONE_COMMAND = '[^;&|<>`(){}\\r\\n]*';
const COMMAND_BOUNDARY = /[;&|<>`(){}\r\n]+/;

/**
 * Evaluates user-defined permission rules against a tool call.
 *
 * Rules are matched in the order they are declared and the first match wins.
 * A rule matches on:
 *   1. the exact tool name (case-insensitive), or
 *   2. the `matcher`, interpreted as:
 *        - a shell/glob pattern using `*` (e.g. `npm test*` or `src/**`), or
 *        - a JavaScript regular expression when it starts and ends with `/`.
 *      The matcher is compared against the most relevant parameter for the tool
 *      (the command for `run_terminal`, the file path for file tools, etc.).
 *
 * One shell command line can hold several commands (`npm test && rm -rf x`). An
 * `allow` rule therefore covers a line only when it covers every command in it:
 * `*` does not reach across `&&`, `;`, `|`, redirections or substitutions. A
 * `deny` or `ask` rule applies as soon as one of the commands matches.
 */
export class PermissionRulesStore {
  private readonly rules: PermissionRule[];

  constructor(rules: PermissionRule[]) {
    this.rules = Array.isArray(rules) ? rules : [];
  }

  getRules(): PermissionRule[] {
    return this.rules.slice();
  }

  /**
   * Returns the decision for a tool call. Defaults to `ask` when no rule
   * matches, so the user is always prompted unless explicitly allowed/denied.
   */
  check(toolName: string, parameters: Record<string, any>): PermissionDecision {
    const rule = this.findRule(toolName, parameters);
    if (rule) return rule.decision;
    const command = parameters?.command;
    if (typeof command !== 'string' || hasShellMetacharacters(command.trim())) return 'ask';
    // Several commands, each allowed by a rule of its own (or only reading): the line is allowed.
    const segments = splitSegments(withoutHarmlessRedirects(command));
    const allowed = segments.filter((segment) => this.findRule(toolName, { command: segment })?.decision === 'allow');
    return allowed.length > 0 && segments.every((segment) => allowed.includes(segment) || isReadOnlySegment(segment)) ? 'allow' : 'ask';
  }

  private findRule(toolName: string, parameters: Record<string, any>): PermissionRule | undefined {
    const normalizedTool = (toolName || '').toLowerCase();
    const target = this.getTargetValue(parameters);

    for (const rule of this.rules) {
      if ((rule.tool || '').toLowerCase() !== normalizedTool) continue;
      if (!rule.matcher || rule.matcher.trim() === '') return rule;
      const matched = typeof parameters?.command !== 'string' ? this.matches(rule.matcher, target)
        : rule.decision === 'allow' ? this.allowsCommand(rule.matcher, target)
        : [target, ...target.split(COMMAND_BOUNDARY)].some((part) => this.matches(rule.matcher!, part.trim()));
      if (matched) return rule;
    }
    return undefined;
  }

  /** Whether an allow rule covers the whole command line, not only its beginning. */
  private allowsCommand(pattern: string, command: string): boolean {
    const matcher = pattern.trim();
    if (/^\*+$/.test(matcher)) return command !== '';
    const line = withoutHarmlessRedirects(command).trim();
    if (matcher.length > 1 && matcher.startsWith('/') && matcher.endsWith('/')) {
      return !hasShellMetacharacters(line) && splitSegments(line).length === 1 && this.matches(matcher, line);
    }
    // Operators written in the rule itself still match: `cd app && npm test*` allows just that.
    return this.matches(matcher, command.trim(), WITHIN_ONE_COMMAND) || this.matches(matcher, line, WITHIN_ONE_COMMAND);
  }

  private matches(pattern: string, target: string, wildcard = '.*'): boolean {
    if (target === '') return false;
    const normalizedPattern = pattern.trim();
    if (normalizedPattern.startsWith('/') && normalizedPattern.endsWith('/') && normalizedPattern.length > 1) {
      try {
        return new RegExp(normalizedPattern.slice(1, -1)).test(target);
      } catch {
        return false;
      }
    }
    // Treat everything else as a glob: escape regex metacharacters, then turn `*` into `.*`.
    const escaped = normalizedPattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, () => wildcard);
    try {
      return new RegExp(`^${escaped}$`, 'i').test(target);
    } catch {
      return false;
    }
  }

  private getTargetValue(parameters: Record<string, any>): string {
    const value = parameters
      ? (parameters.command ?? parameters.file_path ?? parameters.filePath ?? parameters.filename ?? parameters.path ?? parameters.url ?? parameters.cwd)
      : undefined;
    return typeof value === 'string' ? value : '';
  }
}
