import { ExtensionMessage } from '../../types';
import { ToolApprovalMeta } from '../arzeno/types';
import { AgentStore } from '../AgentStore';

/** What the approval card says about an install_skill call: the skill's own name and description, looked up first. */
export async function skillApprovalSummary(agentStore: AgentStore, parameters: Record<string, any>): Promise<string> {
  try {
    const preview = await agentStore.preview(parameters.skill_id);
    return `Skill: ${preview.name}\nDescription: ${preview.description}\nID: ${parameters.skill_id}`;
  } catch (error: any) {
    return `Skill ID: ${parameters.skill_id}\nPreview unavailable: ${error?.message || error}`;
  }
}

/**
 * The approval card the chat shows for a tool call: what it would do, with a preview of the change when there is one.
 * Synchronous on purpose: the card must be posted in the same tick as the request, except when a skill lookup is needed.
 */
export function buildApprovalRequest(
  id: string,
  toolName: string,
  parameters: Record<string, any>,
  meta?: ToolApprovalMeta,
  summaryOverride?: string
): ExtensionMessage & { id: string } {
  const summary = summaryOverride ?? (meta?.description || Object.entries(parameters)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value.slice(0, 500) : JSON.stringify(value)}`)
    .join('\n'));
  return {
    type: 'approval-request',
    id,
    fileName: meta?.preview?.filePath || toolName,
    oldContent: meta?.preview?.oldContent || '',
    newContent: meta?.preview?.newContent || '',
    hasPreview: Boolean(meta?.preview),
    created: meta?.preview?.created === true,
    toolName,
    parameters: toolName === 'run_terminal' ? { command: parameters.command, description: parameters.description, cwd: parameters.cwd } : undefined,
    scopeKey: meta?.scopeKey,
    scopeLabel: meta?.scopeLabel,
    risk: meta?.alwaysAsk ? { critical: meta.critical === true, reason: meta.riskReason || '' } : undefined,
    description: summary || 'No parameters'
  };
}
