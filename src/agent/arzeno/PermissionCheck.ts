import { ChatMode, ToolCall } from '../../types';
import { AgentCallbacks, ToolApprovalMeta } from './types';
import { browserActionKind } from '../browser/BrowserTool';
import { ARZENO_READ_ONLY_TOOLS } from './ArzenoTools';
import { ArzenoToolExecutor } from './ArzenoToolExecutor';
import { SubagentType } from './AgentConstants';
import { approvalScope, describeCall } from './ApprovalScope';

/** Returns an error message when the call must not run, or undefined when it may proceed. */
export async function checkToolPermission(executor: ArzenoToolExecutor, subagentType: SubagentType | undefined, call: ToolCall, callbacks: AgentCallbacks, mode: ChatMode): Promise<string | undefined> {
  const readOnlyMode = mode === 'plan' || mode === 'ask' || mode === 'builtin:explore' || mode === 'builtin:review' || subagentType === 'explore';
  let readOnly = ARZENO_READ_ONLY_TOOLS.has(call.name);
  // Set for a destructive command, which the user is asked about every time.
  let risk: { command: string; reason: string; critical: boolean } | undefined;
  if (call.name === 'run_terminal') {
    const command = String(call.parameters.command || '').trim();
    const assessment = executor.assessCommand(command);
    if (assessment.decision === 'deny') return `Command refused for safety: ${assessment.reason}`;
    if (assessment.alwaysAsk) risk = { command, reason: assessment.reason || '', critical: assessment.critical === true };
    readOnly = assessment.decision === 'readonly' && call.parameters.run_in_background !== true;
  }
  if (call.name === 'terminal') {
    readOnly = ['read', 'list'].includes(String(call.parameters.action));
    if (call.parameters.action === 'send') {
      const input = String(call.parameters.input || '').trim();
      const assessment = executor.assessCommand(input);
      if (assessment.decision === 'deny') return `Command refused for safety: ${assessment.reason}`;
      if (assessment.alwaysAsk) risk = { command: input, reason: assessment.reason || '', critical: assessment.critical === true };
    }
  }
  if (call.name === 'worktree') readOnly = call.parameters.action === 'list';
  if (call.name === 'schedule') readOnly = call.parameters.action === 'list';
  const browserKind = call.name === 'browser' ? browserActionKind(call.parameters) : undefined;
  if (browserKind) readOnly = browserKind === 'read';
  // Read-only modes may still look things up on the web (open and read pages), but not click or type on sites.
  if (readOnlyMode && !readOnly && call.name !== 'web_fetch' && call.name !== 'web_search' && browserKind !== 'navigate') {
    return `${call.name} is not available in ${mode === 'plan' ? 'plan' : mode === 'ask' ? 'ask' : 'read-only'} mode. Present your plan or findings instead.`;
  }
  const riskMeta = (description: string): Partial<ToolApprovalMeta> => risk
    ? { alwaysAsk: true, critical: risk.critical, riskReason: risk.reason, description: `${risk.reason}\n${description}`, scopeKey: undefined, scopeLabel: undefined }
    : {};
  // Reading another open project: allowed in every mode, but the user approves each project (once per session).
  const pathParam = ['read_file', 'glob', 'grep', 'list_directory'].includes(call.name)
    ? String(call.parameters.file_path ?? call.parameters.path ?? call.parameters.dir_path ?? '')
    : '';
  const otherProject = pathParam ? executor.otherProjectFor(pathParam) : undefined;
  if (otherProject) {
    if (!callbacks.onToolApprovalNeeded) return `Reading project ${otherProject.name} needs the user's approval, which is not available here.`;
    const crossMeta: ToolApprovalMeta = {
      readOnly: false,
      crossProject: true,
      description: `Read from another project: ${otherProject.name}\n${describeCall(call)}`,
      scopeKey: `project:${otherProject.path}`,
      scopeLabel: `reading files of ${otherProject.name}`
    };
    if (await callbacks.onToolApprovalNeeded(call.name, call.parameters, crossMeta)) return undefined;
    return `The user did not allow reading project ${otherProject.name}. Do not try other paths into it; continue with this project or ask the user.`;
  }
  // Anywhere else outside the workspace: reading asks once per folder (then that folder stays readable for this
  // conversation); changing a file or running a command there asks every time, even with auto-approve.
  const writeTools = ['write_file', 'edit_file', 'multi_replace_string_in_file', 'delete_file'];
  const isWrite = !pathParam;
  const outsideTarget = pathParam
    || (writeTools.includes(call.name) ? String(call.parameters.file_path ?? call.parameters.path ?? '') : '')
    || (call.name === 'run_terminal' && typeof call.parameters.cwd === 'string' ? call.parameters.cwd : '');
  const outside = outsideTarget ? executor.outsideAccessFor(outsideTarget, isWrite) : undefined;
  if (outside) {
    if (!callbacks.onToolApprovalNeeded) return `${outside.path} is outside the project and needs the user's approval, which is not available here.`;
    // Granted before asking so the diff preview can be computed; taken back if the user says no.
    executor.grantOutside(outside.folder, isWrite);
    const outsideMeta: ToolApprovalMeta = {
      readOnly: false,
      crossProject: true,
      description: isWrite
        ? `${call.name === 'run_terminal' ? 'Run a command in a folder' : 'Change a file'} outside the project: ${outside.path}\n${describeCall(call)}`
        : `Read outside the project: ${outside.folder} (and its subfolders, for the rest of this conversation)\n${describeCall(call)}`,
      ...(isWrite ? {} : { scopeKey: `outside:${outside.folder}`, scopeLabel: `reading ${outside.folder}` })
    };
    Object.assign(outsideMeta, riskMeta(outsideMeta.description || ''));
    if (isWrite && call.name !== 'run_terminal') outsideMeta.preview = executor.previewChange(call);
    if (await callbacks.onToolApprovalNeeded(call.name, call.parameters, outsideMeta)) {
      if (risk?.critical) executor.approveCritical(risk.command);
      return undefined;
    }
    executor.revokeOutside(outside.folder, isWrite);
    const feedback = outsideMeta.feedback?.trim();
    if (feedback) return `The user did not allow this ${isWrite ? 'change' : 'read'} outside the project. The user said:\n${feedback}\nFollow these instructions in your next step.`;
    return `The user did not allow ${isWrite ? 'this change' : 'reading'} outside the project (${outside.folder}). Do not retry it; continue inside the project or ask the user.`;
  }
  if (!callbacks.onToolApprovalNeeded) return risk ? `This command needs the user's approval, which is not available here: ${risk.reason}` : undefined;
  const meta: ToolApprovalMeta = { readOnly, description: describeCall(call), ...(readOnly ? {} : approvalScope(call)) };
  Object.assign(meta, riskMeta(meta.description || ''));
  if (!readOnly && ['edit_file', 'multi_replace_string_in_file', 'write_file', 'delete_file'].includes(call.name)) {
    meta.preview = executor.previewChange(call);
  }
  const approved = await callbacks.onToolApprovalNeeded(call.name, call.parameters, meta);
  if (approved) {
    if (risk?.critical) executor.approveCritical(risk.command);
    return undefined;
  }
  const feedback = meta.feedback?.trim();
  if (feedback) {
    return `The user doesn't want to proceed with this ${call.name} call. The tool use was rejected and nothing was changed. The user said:\n${feedback}\nFollow these instructions in your next step.`;
  }
  return `The user denied permission to run ${call.name}. The tool use was rejected and nothing was changed. Do not retry the same action; continue with a different approach, or ask the user how to proceed.`;
}