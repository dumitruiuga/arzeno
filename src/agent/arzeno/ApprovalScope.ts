import { ToolCall } from '../../types';
import { ToolApprovalMeta } from './types';
import { browserActionHost, browserActionKind, describeBrowserCall } from '../browser/BrowserTool';
import { hasShellMetacharacters } from './ShellRunner';

/** One-line label shared by a sub-agent's progress logs ("[sub-agent: label] ...") and its final report, so the UI can group them. */
export function subagentLabel(call: ToolCall): string {
  return String(call.parameters.description || 'Sub-agent task').replace(/[\]\r\n]+/g, ' ').trim() || 'Sub-agent task';
}

const SUBCOMMAND_PROGRAMS = new Set(['npm', 'pnpm', 'yarn', 'npx', 'bun', 'git', 'dotnet', 'cargo', 'go', 'mvn', 'gradle', 'make', 'docker', 'kubectl', 'pip', 'poetry', 'uv']);

/**
 * The "allow for this session" scope of a state-changing call ("Yes, and don't ask again for ...").
 * Compound shell commands (pipes, &&, redirection) and deletions get no scope, so they are always confirmed.
 */
export function approvalScope(call: ToolCall): Pick<ToolApprovalMeta, 'scopeKey' | 'scopeLabel'> {
  switch (call.name) {
    case 'browser': {
      const host = browserActionHost(call.parameters) || 'local pages';
      if (browserActionKind(call.parameters) === 'navigate') return { scopeKey: `browse:${host}`, scopeLabel: `opening pages on ${host}` };
      if (call.parameters.action === 'evaluate') return { scopeKey: `browser-js:${host}`, scopeLabel: `running JavaScript on ${host}` };
      return { scopeKey: `browser-interact:${host}`, scopeLabel: `clicks and typing on ${host}` };
    }
    case 'edit_file':
    case 'multi_replace_string_in_file':
    case 'write_file':
    case 'apply_patch':
      return { scopeKey: 'edits', scopeLabel: 'file edits' };
    case 'memory':
      return { scopeKey: 'memory', scopeLabel: 'saving to memory' };
    case 'web_search':
      return { scopeKey: 'web_search', scopeLabel: 'web searches' };
    case 'terminal':
      return call.parameters.action === 'send' ? {} : { scopeKey: 'terminal', scopeLabel: 'opening terminals' };
    case 'run_terminal': {
      const command = String(call.parameters.command || '').trim();
      if (!command || /[|;&]/.test(command) || hasShellMetacharacters(command)) return {};
      const tokens = command.split(/\s+/);
      const program = tokens[0].replace(/^["']|["']$/g, '').replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
      const parts = [program];
      if (SUBCOMMAND_PROGRAMS.has(program) && tokens[1] && !tokens[1].startsWith('-')) {
        parts.push(tokens[1]);
        if (['run', 'exec', 'x'].includes(tokens[1]) && tokens[2] && !tokens[2].startsWith('-')) parts.push(tokens[2]);
      }
      const prefix = parts.join(' ');
      return { scopeKey: `run:${prefix}`, scopeLabel: `\`${prefix}\` commands` };
    }
    case 'web_fetch': {
      try {
        const host = new URL(String(call.parameters.url || '')).hostname;
        return host ? { scopeKey: `fetch:${host}`, scopeLabel: `fetches from ${host}` } : {};
      } catch {
        return {};
      }
    }
    case 'kill_shell':
      return { scopeKey: 'kill_shell', scopeLabel: 'stopping background commands' };
    case 'delete_file':
    case 'install_skill':
      return {};
    default:
      return { scopeKey: `tool:${call.name}`, scopeLabel: `${call.name} calls` };
  }
}

export function describeCall(call: ToolCall): string {
  const p = call.parameters;
  switch (call.name) {
    case 'run_terminal': return `${p.description ? `${p.description}\n` : ''}$ ${p.command}${p.cwd && p.cwd !== '.' ? `\n(cwd: ${p.cwd})` : ''}${p.run_in_background ? '\n(background)' : ''}`;
    case 'write_file': return `${p.append === true ? 'Append to' : 'Write'} ${p.file_path} (${String(p.content || '').split(/\r?\n/).length} lines)`;
    case 'edit_file': return `Edit ${p.file_path}${p.replace_all ? ' (replace all)' : ''}`;
    case 'multi_replace_string_in_file': return `Apply ${Array.isArray(p.edits) ? p.edits.length : 0} edits to ${p.file_path}`;
    case 'delete_file': return `Delete ${p.file_path}`;
    case 'apply_patch': return `Apply a patch:\n${String(p.patch || '').split('\n').filter((line) => /^\*\*\* (Add|Update|Delete) File:/.test(line)).join('\n')}`;
    case 'web_search': return `Search the web: ${p.query}`;
    case 'memory': return `${p.action === 'remove' ? 'Forget' : p.action === 'replace' ? 'Change a memory' : 'Remember'} (${p.target === 'user' ? 'about you, all projects' : 'this project'}):\n${p.action === 'remove' ? p.old_text : p.content}`;
    case 'terminal': return `Terminal ${p.action}${p.id ? ` ${p.id}` : ''}${p.input ? `
> ${p.input}` : ''}`;
    case 'web_fetch': return `Fetch ${p.url}`;
    case 'browser': return describeBrowserCall(p);
    default: return Object.entries(p).map(([key, value]) => `${key}: ${typeof value === 'string' ? value.slice(0, 300) : JSON.stringify(value).slice(0, 300)}`).join('\n');
  }
}
