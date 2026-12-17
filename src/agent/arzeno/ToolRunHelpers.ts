import { ToolCall } from '../../types';
import { AgentCallbacks, ToolResult } from './types';

export async function askUser(call: ToolCall, callbacks: AgentCallbacks): Promise<ToolResult> {
  const question = String(call.parameters.question || '').trim();
  const options = (Array.isArray(call.parameters.options) ? call.parameters.options : [])
    .map((option: any) => typeof option === 'string' ? { label: option } : { label: String(option?.label || ''), description: option?.description ? String(option.description) : undefined })
    .filter((option: { label: string }) => option.label);
  if (!callbacks.onAskUser) {
    return { success: false, output: '', error: 'Asking the user is not available here. Make the most reasonable choice, state your assumption, and continue.' };
  }
  const answer = await callbacks.onAskUser(question, options, call.parameters.multi_select === true);
  if (!answer) return { success: false, output: '', error: 'The user dismissed the question without answering. Choose a sensible default, state it, and continue.' };
  return { success: true, output: `The user answered "${question}": ${answer}` };
}

/**
 * Stops a tool call that does not end by itself after toolTimeoutSeconds (a hung MCP server, a page that never
 * loads), so the run gets an error to react to instead of waiting forever. Shell commands keep their own timeout.
 */
export async function withToolTimeout(call: ToolCall, toolTimeoutSeconds: number | undefined, parent: AbortSignal | undefined, run: (signal: AbortSignal | undefined) => Promise<ToolResult>): Promise<ToolResult> {
  const seconds = toolTimeoutSeconds ?? 600;
  if (seconds <= 0 || call.name === 'run_terminal' || call.name === 'terminal') return run(parent);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  parent?.addEventListener('abort', onAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<ToolResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ success: false, output: '', error: `${call.name} did not finish within ${seconds} seconds and was stopped. Try a smaller request or another approach.` });
      }, seconds * 1000);
    });
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    parent?.removeEventListener('abort', onAbort);
  }
}