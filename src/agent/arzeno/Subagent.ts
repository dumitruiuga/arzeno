import { ChatMode, ToolCall } from '../../types';
import { AgentCallbacks, ToolResult } from './types';
import { SubagentType, SUBAGENT_MESSAGE_TOOL } from './AgentConstants';
import { subagentLabel } from './ApprovalScope';

/** What a parent agent needs from a sub-agent it launched. */
export interface SubagentChild {
  run(userPrompt: string, callbacks: AgentCallbacks, mode?: ChatMode): Promise<void>;
  stop(): void;
}

/** What runSubagent needs from the parent agent, so it does not reach into private fields. */
export interface SubagentHost<Child extends SubagentChild> {
  /** The parent's own sub-agent type: a sub-agent cannot launch further ones. */
  subagentType?: SubagentType;
  activeChildren: Set<Child>;
  subagentsByLabel: Map<string, Child>;
  stopWaiters: Set<() => void>;
  isStopRequested(): boolean;
  createChild(type: SubagentType): Child;
}

export function resolveSubagentType(call: ToolCall, mode: ChatMode): SubagentType {
  // Only agent mode may launch a sub-agent that edits files (test mode runs commands but must not edit).
  const readOnlyMode = mode !== 'agent';
  return readOnlyMode || call.parameters.subagent_type !== 'general-purpose' ? 'explore' : 'general-purpose';
}

export async function runSubagent<Child extends SubagentChild>(host: SubagentHost<Child>, call: ToolCall, callbacks: AgentCallbacks, mode: ChatMode): Promise<ToolResult> {
  if (host.subagentType) return { success: false, output: '', error: 'Sub-agents cannot launch further sub-agents.' };
  const type = resolveSubagentType(call, mode);
  const label = subagentLabel(call);
  const child = host.createChild(type);
  host.activeChildren.add(child);
  host.subagentsByLabel.delete(label);
  host.subagentsByLabel.set(label, child);
  while (host.subagentsByLabel.size > 30) host.subagentsByLabel.delete(host.subagentsByLabel.keys().next().value as string);
  let finalReport = '';
  let failure = '';
  callbacks.onToolLog?.(call.name, `[sub-agent: ${label}] Started (${type})`);
  // Stop does not wait for a sub-agent to finish its current step: the parent returns at once.
  let stopWaiter: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => { stopWaiter = resolve; host.stopWaiters.add(resolve); });
  const finished = child.run(String(call.parameters.prompt || ''), {
    onAgentMessage: (content, streaming) => {
      if (streaming || !content.trim() || content === 'Stopped by user.') return;
      finalReport = content.trim();
      // What the sub-agent says between its tool calls shows in its card, in order; the UI drops the last one
      // when it turns out to be the final report (shown separately).
      callbacks.onToolLog?.(SUBAGENT_MESSAGE_TOOL, `[sub-agent: ${label}] ${finalReport}`);
    },
    onToolLog: (tool, content, filePath) => { if (content !== 'Executing...') callbacks.onToolLog?.(tool, `[sub-agent: ${label}] ${content}`, filePath); },
    onFileChange: callbacks.onFileChange,
    onToolApprovalNeeded: callbacks.onToolApprovalNeeded,
    onError: (message) => { failure = message; }
  }, 'agent');
  if (host.isStopRequested()) child.stop();
  await Promise.race([finished.catch(() => undefined), stopped]);
  host.stopWaiters.delete(stopWaiter);
  host.activeChildren.delete(child);
  if (host.isStopRequested()) return { success: false, output: '', error: 'The sub-agent was interrupted by the user.' };
  if (!finalReport) return { success: false, output: '', error: `The sub-agent finished without a report.${failure ? ` Last error: ${failure}` : ''}` };
  return { success: true, output: finalReport };
}
