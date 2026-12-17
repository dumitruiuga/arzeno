import { ChatMessage, ToolCall } from '../../types';
import { ToolRun } from './AgentConstants';

/**
 * The tool messages for one round: one per call (a call that did not run gets an error, so every call in the
 * assistant message has a matching result), with repeated folder listings shortened and deferred results replaced.
 */
export function buildToolMessages(allCalls: ToolCall[], runs: ToolRun[], deferredResults: Set<string>, canSeeImages: boolean): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const listedFolders = new Set<string>();
  for (const call of allCalls) {
    const run = runs.find((item) => item.call.id === call.id);
    let content = run
      ? (run.result.success ? run.result.output : `Error: ${run.result.error || 'Tool failed.'}`)
      : 'Error: Tool call was not executed because the user interrupted the request.';
    if (run?.result.images?.length && !canSeeImages) {
      content += '\n(The image was not shown to you: the current model does not accept images, or it is not known to. Read pages with the browser snapshot action instead.)';
    }
    // Several guessed paths in the same folder: show that folder's listing only once.
    content = content.replace(/\nThe folder (\S+) contains: [^\n]*/, (listing, folder: string) => {
      if (listedFolders.has(folder)) return `\n(See the listing of ${folder} above.)`;
      listedFolders.add(folder);
      return listing;
    });
    if (deferredResults.has(call.id)) {
      content = "Not shown: the results of the calls before this one already fill the context window. Nothing is lost: call this again (alone or with fewer other calls) to get it.";
    }
    messages.push({ role: 'tool', content: content || '(no output)', tool_call_id: call.id, name: call.name });
  }
  return messages;
}
