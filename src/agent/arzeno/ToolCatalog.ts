import { ChatMode, ToolDefinition } from '../../types';
import { ToolResult } from './types';
import { ARZENO_TOOL_SCHEMAS, EXIT_PLAN_MODE_SCHEMA, EXPLORE_TOOL_NAMES, RARE_BUILTIN_TOOLS, READ_ONLY_TASK_SCHEMA, TOOL_SEARCH_SCHEMA } from './ArzenoTools';
import { ASK_MODE_TOOLS, READ_ONLY_MODE_TOOLS, SubagentType } from './AgentConstants';
import { AppSettings } from '../../types';

/** Which tools are offered to the model in each mode, including the deferred ones it has found with tool_search. */
export class ToolCatalog {
  /** Deferred tools the model has found with tool_search in this run. */
  readonly foundDeferredTools = new Set<string>();
  /** Set when tool_search made more tools callable: the caller offers them from the next request on. */
  deferredToolsFound = false;
  canApprovePlans = false;
  /** False when the host has no saved conversations (the command line). */
  hasPastConversations = false;

  constructor(private readonly getSettings: () => AppSettings, private readonly additionalTools: ToolDefinition[], private readonly subagentType?: SubagentType) {}

  toolsForMode(mode: ChatMode): ToolDefinition[] {
    return this.allToolsForMode(mode).filter((tool) => tool.name !== 'session_search' || this.hasPastConversations);
  }

  private allToolsForMode(mode: ChatMode): ToolDefinition[] {
    if (this.subagentType === 'explore') return ARZENO_TOOL_SCHEMAS.filter((tool) => EXPLORE_TOOL_NAMES.includes(tool.name));
    if (this.subagentType === 'general-purpose') {
      return [...ARZENO_TOOL_SCHEMAS.filter((tool) => !['task', 'todo_write', 'ask_user', 'install_skill', 'search_skills', 'goal', 'schedule', 'memory', 'session_search'].includes(tool.name)), ...this.offeredAdditionalTools()];
    }
    // Ask: answer questions about the code. The model may read and search the workspace, never change it.
    // (Without any tool it kept "announcing" reads it could not do, and some servers then buffered its output.)
    if (mode === 'ask') return ARZENO_TOOL_SCHEMAS.filter((tool) => ASK_MODE_TOOLS.includes(tool.name));
    if (mode === 'plan' || mode === 'builtin:explore' || mode === 'builtin:review') {
      const readOnly = ARZENO_TOOL_SCHEMAS.filter((tool) => READ_ONLY_MODE_TOOLS.includes(tool.name)).map((tool) => tool.name === 'task' ? READ_ONLY_TASK_SCHEMA : tool);
      return mode === 'plan' && this.canApprovePlans ? [...readOnly, EXIT_PLAN_MODE_SCHEMA] : readOnly;
    }
    if (mode === 'builtin:test' || mode === 'builtin:webtest') {
      // Verification and web testing run commands (tests, the dev server) and use the browser, but edit nothing.
      return ARZENO_TOOL_SCHEMAS.filter((tool) => [...READ_ONLY_MODE_TOOLS, 'run_terminal', 'shell_output', 'kill_shell'].includes(tool.name));
    }
    if (mode === 'builtin:lite') {
      // Lite: a shell, the browser and page fetching (plus apply_patch where shell quoting makes edits fragile); nothing else.
      const names = ['run_terminal', 'shell_output', 'kill_shell', 'browser', 'web_fetch', ...(process.platform === 'win32' ? ['apply_patch'] : [])];
      return ARZENO_TOOL_SCHEMAS.filter((tool) => names.includes(tool.name));
    }
    return [...ARZENO_TOOL_SCHEMAS.filter((tool) => !this.isHiddenBuiltin(tool.name)), ...this.offeredAdditionalTools()];
  }

  isHiddenBuiltin(name: string): boolean {
    return this.getSettings().deferRareTools !== false && RARE_BUILTIN_TOOLS.includes(name) && !this.foundDeferredTools.has(name);
  }

  /** MCP tools shown to the model: the direct ones, the deferred ones it has found, and tool_search while some remain hidden. */
  offeredAdditionalTools(): ToolDefinition[] {
    const hidden = this.additionalTools.filter((tool) => tool.deferred && !this.foundDeferredTools.has(tool.name));
    const shown = this.additionalTools.filter((tool) => !tool.deferred || this.foundDeferredTools.has(tool.name));
    const hiddenBuiltins = ARZENO_TOOL_SCHEMAS.filter((tool) => this.isHiddenBuiltin(tool.name)).map((tool) => tool.name);
    if (!hidden.length && !hiddenBuiltins.length) return shown;
    const hint = hiddenBuiltins.length ? ` Not listed yet: ${hiddenBuiltins.join(', ')}${hidden.length ? ' and MCP tools' : ''}.` : '';
    return [...shown, { ...TOOL_SEARCH_SCHEMA, description: TOOL_SEARCH_SCHEMA.description + hint }];
  }

  searchDeferredTools(query: string): ToolResult {
    const words = String(query || '').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1);
    const hidden: ToolDefinition[] = [
      ...ARZENO_TOOL_SCHEMAS.filter((tool) => this.isHiddenBuiltin(tool.name)),
      ...this.additionalTools.filter((tool) => tool.deferred && !this.foundDeferredTools.has(tool.name))
    ];
    const scored = hidden
      .map((tool) => {
        const text = `${tool.name} ${tool.description}`.toLowerCase();
        return { tool, score: words.reduce((sum, word) => sum + (text.includes(word) ? (tool.name.toLowerCase().includes(word) ? 2 : 1) : 0), 0) };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
    if (!scored.length) return { success: true, output: `No hidden tool matches "${query}". ${hidden.length} hidden tools remain; try other keywords.` };
    for (const { tool } of scored) this.foundDeferredTools.add(tool.name);
    this.deferredToolsFound = true;
    const lines = scored.map(({ tool }) => `- ${tool.name}: ${tool.description.split('\n')[0].slice(0, 200)}`);
    return { success: true, output: `Now available to call:\n${lines.join('\n')}` };
  }
}
