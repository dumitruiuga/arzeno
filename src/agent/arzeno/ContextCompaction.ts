import { ChatMessage } from '../../types';
import { IModelProvider } from '../../providers/IModelProvider';
import { ModelTranscriptLogger } from '../../utils/Logger';
import { estimateTokens } from '../../utils/TokenCounter';
import { CLEARED_GIST_CHARS, CLEARED_MARKER, CLEARED_TOOL_RESULT } from './AgentConstants';

export interface UserJournalEntry { kind: 'request' | 'guidance'; text: string }

/**
 * Cheap context relief that never drops knowledge the current request still needs: clears tool results
 * from earlier, finished requests and results superseded by a newer identical call. Everything the model
 * learned during the current request stays until a full compaction summarizes it.
 */
export function microcompactHistory(history: ChatMessage[], turnStartIndex: number, targetTokens: number): number {
  const callKeys = new Map<string, string>();
  for (const message of history) {
    for (const toolCall of message.tool_calls || []) callKeys.set(toolCall.id, `${toolCall.function.name}:${toolCall.function.arguments}`);
  }
  const toolIndexes = history.map((message, index) => message.role === 'tool' ? index : -1).filter((index) => index >= 0);
  const lastIndexByKey = new Map<string, number>();
  for (const index of toolIndexes) {
    const key = callKeys.get(history[index].tool_call_id || '');
    if (key) lastIndexByKey.set(key, index);
  }
  let cleared = 0;
  let tokens = estimateTokens(history);
  for (const index of toolIndexes) {
    if (tokens <= targetTokens) break;
    const message = history[index];
    const key = callKeys.get(message.tool_call_id || '');
    const fromEarlierRequest = index < turnStartIndex;
    const superseded = !!key && (lastIndexByKey.get(key) ?? index) > index;
    if (!fromEarlierRequest && !superseded) continue;
    if (typeof message.content === 'string' && message.content.length > 400 && !message.content.startsWith(CLEARED_MARKER)) {
      // A result from an earlier request keeps its first words, so the model knows what it already looked at and does not
      // run the same search again; one superseded by an identical newer call needs nothing (the newer one is there).
      const gist = fromEarlierRequest && !superseded ? message.content.replace(/\s+/g, ' ').trim().slice(0, CLEARED_GIST_CHARS) : '';
      const replacement = gist ? `${CLEARED_TOOL_RESULT} It began: ${gist}…` : CLEARED_TOOL_RESULT;
      tokens -= Math.ceil((message.content.length - replacement.length) / 4);
      message.content = replacement;
      cleared++;
    }
  }
  return cleared;
}

export function isResultVisible(history: ChatMessage[], toolCallId: string): boolean {
  const message = history.find((item) => item.role === 'tool' && item.tool_call_id === toolCallId);
  return !!message && !String(message.content).startsWith(CLEARED_MARKER);
}

/**
 * Which results of this round do not fit what is left of the context window. Ten parallel file reads would
 * otherwise add more than the window holds, forcing a compaction, after which the same files are read again.
 * Results are never cut: the first ones are kept whole, and the rest are deferred (the model asks again).
 */
export function deferredResultIds(contents: Map<string, string>, readOnly: Set<string>, roundCapTokens: number | undefined, capToolRound: boolean | undefined): Set<string> {
  const deferred = new Set<string>();
  if (capToolRound === false || !roundCapTokens) return deferred;
  let remaining = roundCapTokens * 4;
  let kept = 0;
  for (const [id, text] of contents) {
    if (kept > 0 && text.length > remaining && readOnly.has(id)) { deferred.add(id); continue; }
    remaining -= text.length;
    kept++;
  }
  return deferred;
}

/**
 * Everything the user wrote, verbatim, oldest to newest. The first request (the original task) and the
 * latest one are always kept; middle entries fill the remaining budget; very long entries keep head and tail.
 */
export function formatUserJournal(journal: UserJournalEntry[], budgetTokens: number): string {
  if (journal.length === 0) return '';
  const budgetChars = Math.min(32000, Math.max(6000, budgetTokens));
  const perEntry = Math.max(1500, Math.floor(budgetChars / Math.min(journal.length, 4)));
  const clip = (text: string) => text.length > perEntry ? `${text.slice(0, Math.floor(perEntry * 0.7))}\n...[${text.length - perEntry} characters omitted]...\n${text.slice(-Math.floor(perEntry * 0.3))}` : text;
  const lastIndex = journal.length - 1;
  let currentRequestIndex = lastIndex;
  while (currentRequestIndex > 0 && journal[currentRequestIndex].kind !== 'request') currentRequestIndex--;
  const render = (index: number) => {
    const entry = journal[index];
    const label = entry.kind === 'guidance'
      ? 'message the user sent while you were working'
      : index === currentRequestIndex ? 'CURRENT REQUEST' : index === 0 ? 'original request' : 'earlier request';
    return `[${index + 1}. ${label}]\n${clip(entry.text)}`;
  };
  // The original task, the current request and any guidance sent after it are always kept.
  const mandatory = new Set([0, ...Array.from({ length: lastIndex - currentRequestIndex + 1 }, (_, offset) => currentRequestIndex + offset)]);
  let used = [...mandatory].reduce((sum, index) => sum + render(index).length, 0);
  const included = new Set(mandatory);
  for (let index = lastIndex - 1; index > 0; index--) {
    const length = render(index).length;
    if (used + length > budgetChars) break;
    included.add(index);
    used += length;
  }
  const omitted = journal.length - included.size;
  const lines = [...included].sort((left, right) => left - right).map(render);
  return `All messages the user wrote in this session, verbatim (these are authoritative; the summary above may be imperfect)${omitted > 0 ? `; ${omitted} older message(s) omitted for space` : ''}:\n\n${lines.join('\n\n')}`;
}

/** The transcript as plain text for the summarizer: long messages keep head and tail, and the whole is capped by the window. */
export function buildCompactionSource(history: ChatMessage[], budget: number, aggressive: boolean): string {
  const perMessage = aggressive ? 1500 : 4000;
  const transcriptText = history.map((message) => {
    const content = Array.isArray(message.content) ? message.content.map((part) => part.text || '[image]').join('\n') : String(message.content || '');
    const calls = message.tool_calls?.map((call) => `\n-> ${call.function.name}(${call.function.arguments.slice(0, 600)})`).join('') || '';
    const label = message.role === 'tool' ? `tool result (${message.name})` : message.role;
    return `[${label}]\n${content.length > perMessage ? `${content.slice(0, perMessage / 2)}\n...\n${content.slice(-perMessage / 2)}` : content}${calls}`;
  }).join('\n\n');
  const sourceLimit = Math.max(16000, Math.floor(budget * (aggressive ? 1.6 : 2.4)));
  const source = transcriptText.length > sourceLimit
    ? `${transcriptText.slice(0, Math.floor(sourceLimit * 0.3))}\n\n...[middle omitted]...\n\n${transcriptText.slice(-Math.floor(sourceLimit * 0.7))}`
    : transcriptText;
  return source;
}

/** What requestCompactionSummary needs from the agent, so it does not reach into private fields. */
export interface CompactionDeps {
  provider: IModelProvider;
  transcript: ModelTranscriptLogger;
  sleep(ms: number): Promise<void>;
  /** True once the run was stopped or aborted. */
  isStopped(): boolean;
  signal(): AbortSignal | undefined;
}

/** Asks the model for the structured summary (one retry with twice the room); empty when it failed or was stopped. */
export async function requestCompactionSummary(deps: CompactionDeps, source: string, summaryTokens: number): Promise<string> {
  let summary = '';
  // One retry: a transient provider error (429, timeout) should not turn into a lossy truncation.
  for (let attempt = 0; attempt < 2 && !summary; attempt++) {
  if (attempt > 0) {
    if (deps.isStopped()) break;
    await deps.sleep(3000);
  }
  // The limit of this attempt, and the length the model is asked to aim for: well under it (a word is more than a
  // token in some languages), so the summary is finished before it could be cut off.
  const limitTokens = Math.min(32000, summaryTokens * (attempt > 0 ? 2 : 1));
  const targetWords = Math.max(150, Math.round(limitTokens * 0.45 / 50) * 50);
  try {
    const response = await deps.provider.invokeAsync({
      messages: [
        { role: 'system', content: 'You summarize coding-agent conversations so the work can continue in a fresh context. Be precise and complete; never invent details. Do not call tools.' },
        { role: 'user', content: `Write a detailed summary of the conversation below so another instance can continue the work seamlessly. Use these sections:
1. Primary request and intent - every explicit user request, in detail.
2. Key technical concepts - technologies, frameworks, conventions.
3. Files and code sections - each file examined, modified or created, why it matters, and the important code snippets or exact changes.
4. Collected data - every value, name, number, path, identifier, command or short passage that was read or computed and that the final result may need, copied EXACTLY (never described, never rounded), as compact "source: value" lines, one per item. This is what the next context cannot afford to re-read: if the task is to gather or transform information from many files, list the finished items here (for example "src/config.ts: timeout=30s" or "api/users.md: 14 endpoints"), and say which sources are still unread. Do not copy bulk text; copy only what the result depends on.
5. Errors and fixes - errors encountered, how they were fixed, and any user feedback.
6. Problem solving - what was solved and what is still being investigated.
7. All user messages - every user message (not tool results), verbatim when short.
8. Pending tasks - what was asked and is not done yet, naming the items still to do.
9. Current work - exactly what was being done immediately before this summary, with file names and code.
10. Next step - the single next step that directly continues the current work, quoting the most recent instruction it serves.
Style: telegraphic and dense, to fit as much exact detail as possible in few tokens. Use short lines and lists; no filler, no repetition between sections, no restating the instructions above. For files that were only read, give one line (path, role, line ranges that matter) and do not paste their content, unless the content is collected data (section 4). Prefer exact identifiers, paths, numbers and error text over paraphrase.
Length: aim for about ${targetWords} words in total, and never more than ${Math.round(targetWords * 1.3)}: you are cut off at the limit, and a cut-off summary is lost, so finish every section. If space runs short, shorten the long sections (3, 6, 9) before leaving out the later ones.
Write the summary in the same language as the user.

<conversation>
${source}
</conversation>` }
      ],
      temperature: 0,
      // A summary needs no thinking: with the server's default reasoning, a reasoning model spends the whole limit
      // on it and the summary comes back as a few words. The retry gets twice the room.
      reasoning: 'off',
      max_tokens: limitTokens
    }, [], deps.signal());
    const text = response.content?.trim() || '';
    // Cut off by the limit, or far too short for what it has to cover: not a summary, so it is not used.
    const cutOff = /length|max_tokens/i.test(response.stop_reason || '');
    const tooShort = source.length > 6000 && text.length < 400;
    if (cutOff || tooShort) {
      deps.transcript.append('COMPACT REJECTED', { reason: cutOff ? 'cut off by the token limit' : 'too short', chars: text.length });
    } else {
      summary = text;
    }
  } catch (error: any) {
    deps.transcript.append('COMPACT ERROR', { message: error?.message || String(error) });
  }
  }
  return summary;
}
