import { PermissionRule } from '../types';

export type PermissionDecision = 'allow' | 'deny' | 'ask';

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
 * The module is intentionally dependency-free so it can be unit tested without
 * a VS Code host.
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
    return rule ? rule.decision : 'ask';
  }

  private findRule(toolName: string, parameters: Record<string, any>): PermissionRule | undefined {
    const normalizedTool = (toolName || '').toLowerCase();
    const target = this.getTargetValue(parameters);

    for (const rule of this.rules) {
      if ((rule.tool || '').toLowerCase() !== normalizedTool) continue;
      if (!rule.matcher || rule.matcher.trim() === '') return rule;
      if (this.matches(rule.matcher, target)) return rule;
    }
    return undefined;
  }

  private matches(pattern: string, target: string): boolean {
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
    const escaped = normalizedPattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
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
