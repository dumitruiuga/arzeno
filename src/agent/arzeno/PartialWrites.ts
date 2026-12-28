import { ChatRequest, ToolCall } from '../../types';
import { AgentCallbacks, resolveFilePartLines } from './types';
import { appendText, startsLikeWholeFile } from './ArzenoToolExecutor';

export type RunawayReasoning = 'length' | 'code';

/**
 * Reasoning tokens after which a streamed reply that has not answered yet is stopped: a share of the output limit
 * that grows with the chosen level (low 30%, default and medium 50%, high 75%), never under 3000 tokens.
 */
export function runawayReasoningLimit(maxTokens: number, level: ChatRequest['reasoning'] = 'auto'): number {
  const high = level === 'high' || level === 'xhigh';
  const share = level === 'low' ? 0.3 : high ? 0.75 : 0.5;
  const cap = level === 'low' ? 6000 : high ? 24000 : 12000;
  return Math.max(3000, Math.min(cap, Math.floor(maxTokens * share)));
}

const CODE_LINE = /^\s*(?:[{}\])]|<\/?[a-z][\w-]*[\s>]|(?:const|let|var|function|class|return|if|for|while|import|export|def|async|this\.)\b|.*[;{}]\s*$)/;

/**
 * Whether streamed reasoning has run away: longer than `limitTokens`, or drafting code (many code-like lines) that
 * belongs in a tool call. Local models do this with large files: minutes of "thinking" that end at the output limit.
 * Code is caught after 40 code-like lines: the drafted code is thrown away, so every line more is time lost.
 */
export function detectRunawayReasoning(reasoning: string, limitTokens: number): RunawayReasoning | undefined {
  if (reasoning.length / 4 > limitTokens) return 'length';
  if (reasoning.length < 2500) return undefined;
  let codeLines = 0;
  for (const line of reasoning.split('\n')) {
    if (CODE_LINE.test(line) && ++codeLines >= 40) return 'code';
  }
  return undefined;
}

/** Longest block looked for by `repeatedTextEnd`. */
const LOOP_PERIOD = 400;
/** Copies of a block, and characters of copies, before a reply counts as looping: lists, tables and code with a few
 * equal lines are left alone. */
const LOOP_COPIES = 8;
const LOOP_CHARS = 600;

/**
 * Whether the text ends in one block written over and over (a model stuck on a line or a paragraph). Returns where to
 * cut it: after the first copy. A block with hardly any letters or digits (a rule, a row of dashes) does not count.
 */
export function repeatedTextEnd(text: string): number | undefined {
  const length = text.length;
  for (let period = 1; period <= Math.min(LOOP_PERIOD, length >> 1); period++) {
    const needed = Math.max(period * LOOP_COPIES, LOOP_CHARS);
    if (needed > length) continue;
    let start = length - period;
    while (start > 0 && text.charCodeAt(start - 1) === text.charCodeAt(start - 1 + period)) start--;
    if (length - start < needed || (text.slice(-period).match(/[a-z0-9]/gi)?.length ?? 0) < 3) continue;
    return start + period;
  }
  return undefined;
}

/**
 * Lines of one write_file part after which the reply is stopped and the part saved: half again the part size the
 * model is asked for, so a part a little over it is still written whole.
 */
export function partStopLinesFor(maxTokens: number): number {
  return Math.round(resolveFilePartLines(maxTokens) * 1.5);
}

/** Lines in the JSON-escaped arguments written so far (each newline of the content is the two characters \n). */
export function countEscapedLines(raw: string): number {
  let lines = 0;
  for (let index = raw.indexOf('\\n'); index >= 0; index = raw.indexOf('\\n', index + 2)) {
    // "\\n" is an escaped backslash followed by n, not a newline.
    let slashes = 0;
    for (let back = index - 1; back >= 0 && raw[back] === '\\'; back--) slashes++;
    if (slashes % 2 === 0) lines++;
  }
  return lines;
}

/** How a write_file part ended before its arguments were complete, for the notes to the model. */
const cutPhrase = (maxTokens: number, partCut?: number): string => partCut
  ? `was stopped after ${partCut} lines, well past the ~${resolveFilePartLines(maxTokens)} lines one call may hold`
  : `was cut off at the output limit (${maxTokens} tokens)`;

/** The complete lines of a write_file cut off before its file_path, waiting for the next write_file. */
export interface PendingPart {
  content: string;
  append: boolean;
  lines: number;
  maxTokens: number;
  /** Set when Arzeno stopped the part for its size (lines written by then), not the output limit. */
  partCut?: number;
}

export const lineCount = (content: string): number => content.replace(/\r?\n$/, '').split(/\r?\n/).length;
const firstLineOf = (content: string): string => content.split(/\r?\n/).find((line) => line.trim())?.trim() || '';
/** Whether content is the next part after the kept lines: it starts neither like them nor like a whole file. */
export const continuesPart = (content: string, kept: string, filePath = ''): boolean =>
  firstLineOf(content) !== firstLineOf(kept) && !startsLikeWholeFile(content, filePath);

/** The note sent to the model after the lines of a write_file cut off before its file_path were kept. */
export function describeKeptPart(part: PendingPart): string {
  const ending = part.content.replace(/\r?\n$/, '').split(/\r?\n/).slice(-6).join('\n');
  return `Your write_file call ${cutPhrase(part.maxTokens, part.partCut)} before you gave its file_path, so nothing was written yet. Arzeno KEPT the ${part.lines} complete lines you wrote; they end with:\n\`\`\`\n${ending}\n\`\`\`\n`
    + `Continue now: call write_file with the file_path of that file and, as content, only the NEXT part, starting right after those lines. The kept lines are written first, then your part. Do not repeat them. Keep each part well under the limit (at most ~${resolveFilePartLines(part.maxTokens)} lines per call), and write the remaining parts the same way until the file is complete.`;
}

export interface SalvagedWrite {
  /** The write_file call that saves the complete lines, run in place of the cut-off one. */
  call: ToolCall;
  filePath: string;
  append: boolean;
  /** Complete lines saved from the cut-off call. */
  lines: number;
  /** The saved part, for the note's "it ends with" lines. */
  tail: string;
  maxTokens: number;
  /** Set when Arzeno stopped the part for its size (lines written by then), not the output limit. */
  partCut?: number;
  /** The cut-off call was run_terminal writing the file with cat and a heredoc. */
  viaTerminal?: boolean;
}

/**
 * Reads a JSON string value that may be cut off, from `start` (just after its opening quote): the decoded text
 * and whether its closing quote was reached.
 */
function readPartialJsonString(raw: string, start: number): { text: string; closed: boolean } {
  const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f' };
  let text = '';
  for (let index = start; index < raw.length; index++) {
    const char = raw[index];
    if (char === '"') return { text, closed: true };
    if (char !== '\\') { text += char; continue; }
    const next = raw[index + 1];
    if (next === undefined) break;
    if (next === 'u') {
      const hex = raw.slice(index + 2, index + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      text += String.fromCharCode(parseInt(hex, 16));
      index += 5;
      continue;
    }
    text += escapes[next] ?? next;
    index++;
  }
  return { text, closed: false };
}

const PREVIEW_CHARS = 3000;
const PREVIEW_LINES = 8;

/** The argument that says what any other tool is about to do, the most telling first. */
const PREVIEW_KEYS = ['command', 'pattern', 'query', 'url', 'file_path', 'path', 'prompt', 'description', 'action'];

/**
 * The end of what a tool call still being written is about, for the UI to show under the status: the file text of a
 * write or edit, otherwise the command, search, address or path.
 * Only the end of the arguments is decoded: they can be tens of KB and this runs while they stream.
 */
export function writingPreview(tool: string, raw: string): string | undefined {
  const key = tool === 'write_file' ? 'content'
    : tool === 'edit_file' || tool === 'multi_replace_string_in_file' ? 'new_string'
    : PREVIEW_KEYS.find((name) => new RegExp(`"${name}"\\s*:\\s*"`).test(raw));
  if (!key) return undefined;
  const matches = [...raw.matchAll(new RegExp(`"${key}"\\s*:\\s*"`, 'g'))];
  const last = matches[matches.length - 1];
  if (!last) return undefined;
  let start = last.index! + last[0].length;
  if (raw.length - start > PREVIEW_CHARS) {
    // Start after an escaped newline, so the cut never falls inside an escape.
    let cut = raw.indexOf('\\n', raw.length - PREVIEW_CHARS);
    while (cut >= 0) {
      let slashes = 0;
      for (let back = cut - 1; back >= 0 && raw[back] === '\\'; back--) slashes++;
      if (slashes % 2 === 0) break;
      cut = raw.indexOf('\\n', cut + 2);
    }
    start = cut >= 0 ? cut + 2 : raw.length - PREVIEW_CHARS;
    while (cut < 0 && raw[start - 1] === '\\') start++;
  }
  const text = readPartialJsonString(raw, start).text.replace(/\n+$/, '');
  return text.split('\n').slice(-PREVIEW_LINES).join('\n').slice(-800) || undefined;
}

const HEREDOC_TO_FILE = /^cat\s*(>>?)\s*(['"]?)([^\s'"<>|;&]+)\2\s*<<-?\s*(['"]?)(\w+)\4$/;
const HEREDOC_FROM_CAT = /^cat\s*<<-?\s*(['"]?)(\w+)\1\s*(>>?)\s*(['"]?)([^\s'"<>|;&]+)\4$/;

/**
 * Reads a run_terminal call cut off while writing a file with a heredoc (cat > file << 'EOF', cat >> file << EOF,
 * cat << 'EOF' > file): the file, whether it appends, and the complete lines of the body. Undefined for any other
 * command, or when no complete line was written.
 */
export function parsePartialHeredoc(raw: string): { filePath: string; append: boolean; content: string } | undefined {
  const commandMatch = /"command"\s*:\s*"/.exec(raw);
  if (!commandMatch) return undefined;
  const { text } = readPartialJsonString(raw, commandMatch.index + commandMatch[0].length);
  const newline = text.indexOf('\n');
  if (newline < 0) return undefined;
  const head = text.slice(0, newline).trim();
  const toFile = HEREDOC_TO_FILE.exec(head);
  const fromCat = toFile ? undefined : HEREDOC_FROM_CAT.exec(head);
  if (!toFile && !fromCat) return undefined;
  const [operator, filePath, delimiter] = toFile ? [toFile[1], toFile[3], toFile[5]] : [fromCat![3], fromCat![5], fromCat![2]];
  const lines = text.slice(newline + 1).split('\n');
  const end = lines.findIndex((line) => line.trim() === delimiter);
  // Up to the delimiter when it was reached; otherwise only complete lines (the last one is cut mid-line).
  const body = end >= 0 ? lines.slice(0, end) : lines.slice(0, -1);
  const content = body.length > 0 ? `${body.join('\n')}\n` : '';
  if (!content.trim()) return undefined;
  return { filePath, append: operator === '>>', content };
}

/**
 * Reads the arguments of a write_file call cut off part way (invalid JSON): its file_path, whether it appends,
 * and the content written so far up to the last complete line (no path when the cut came before it). Undefined
 * when there is no content or no full line.
 */
export function parsePartialWrite(raw: string): { filePath?: string; append: boolean; content: string } | undefined {
  const pathMatch = /"(?:file_path|path)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
  const contentMatch = /"content"\s*:\s*"/.exec(raw);
  if (!contentMatch) return undefined;
  // Some models write content before file_path (arguments in alphabetical order): a cut there has no path yet.
  let filePath: string | undefined;
  if (pathMatch) {
    try { filePath = JSON.parse(`"${pathMatch[1]}"`); } catch { return undefined; }
  }
  const value = readPartialJsonString(raw, contentMatch.index + contentMatch[0].length);
  const closed = value.closed;
  let content = value.text;
  // A cut-off string ends mid-line: keep only complete lines.
  if (!closed) {
    const lastNewline = content.lastIndexOf('\n');
    content = lastNewline >= 0 ? content.slice(0, lastNewline + 1) : '';
  }
  if (!content.trim()) return undefined;
  return { filePath, append: /"append"\s*:\s*true/.test(raw), content };
}

/** The note sent to the model after the complete lines of its cut-off write_file were saved. */
export function describeSalvagedWrite(salvage: SalvagedWrite): string {
  const lines = salvage.tail.replace(/\r?\n$/, '').split(/\r?\n/);
  const ending = lines.slice(-6).join('\n');
  const call = salvage.viaTerminal ? `run_terminal command writing ${salvage.filePath} with cat and a heredoc` : `write_file call for ${salvage.filePath}`;
  const noShell = salvage.viaTerminal ? ' Do not write files through run_terminal (cat, echo, heredocs): a cut-off command is lost whole, while the complete lines of a write_file part are kept.' : '';
  return `Your ${call} ${cutPhrase(salvage.maxTokens, salvage.partCut)}.${noShell} The ${salvage.lines} complete lines you wrote before the cut were ${salvage.append ? 'appended to' : 'saved to'} ${salvage.filePath}, so the file is INCOMPLETE. The saved part ends with:\n\`\`\`\n${ending}\n\`\`\`\nContinue the file now: call write_file with file_path "${salvage.filePath}", append: true, and the next part, starting right after those lines. Do not rewrite or repeat what is already saved. Keep each part well under the limit (at most ~${resolveFilePartLines(salvage.maxTokens)} lines per call) and repeat until the file is complete.`;
}

/** The note sent to the model after a reply was cut off at the output limit. */
export function describeLengthCut(maxTokens: number, cutCalls: ToolCall[], answered: boolean, reasoningChars: number, partCut?: number): string {
  const limit = `Your previous reply ${cutPhrase(maxTokens, partCut)}.`;
  if (cutCalls.length > 0) {
    const names = [...new Set(cutCalls.map((call) => call.name))].join(', ');
    return `${limit} The ${names} call you were writing was incomplete, so it was NOT executed and nothing was written. Keep each tool call well under that limit: write a large file in parts, the first with write_file and each next part with write_file and append: true (at most ~${resolveFilePartLines(maxTokens)} lines per call). Think briefly; do not draft the code in your reasoning first.`;
  }
  if (!answered) {
    return `${limit} You spent it all on reasoning${reasoningChars > 0 ? ` (~${Math.round(reasoningChars / 4)} tokens)` : ''} and produced no answer and no tool call, so nothing was done. Do not plan everything or draft code in your reasoning: take the next concrete step now by calling a tool. Write large files in parts (write_file for the first part, then write_file with append: true for each next one).`;
  }
  return `${limit} Continue exactly where you stopped, without repeating what you already wrote. If you were about to write a file, call the tool now and keep each call well under the limit.`;
}

/**
 * Lines of write_file calls cut off by the output limit: the complete lines kept from a cut before its file_path
 * (`pending`), and the files already saved from a cut, so a rewrite of one is not mistaken for its continuation.
 */
export class PartWriteTracker {
  /** Lines of a write_file cut off before its file_path, waiting for the next write_file. */
  pending?: PendingPart;
  readonly salvagedFiles = new Set<string>();

  /**
   * The write_file call among `cut` whose complete lines can be saved, as a call to run in its place. A cut-off
   * rewrite (no append) of a file already saved this way is not salvaged: it is most likely the continuation
   * written without append: true, and saving it would replace the first part.
   */
  salvageCutWrite(cut: ToolCall[], maxTokens: number, partCut?: number): SalvagedWrite | undefined {
    for (const call of cut) {
      // A file written through the shell (cat > file << 'EOF') is saved the same way, as a write_file.
      const viaTerminal = call.name === 'run_terminal';
      if ((call.name !== 'write_file' && !viaTerminal) || !call.rawArguments) continue;
      const partial = viaTerminal ? parsePartialHeredoc(call.rawArguments) : parsePartialWrite(call.rawArguments);
      if (!partial?.filePath) continue;
      // Lines kept from an earlier pathless cut belong in front of these, in the same file.
      if (!viaTerminal && this.pending && !partial.append && continuesPart(partial.content, this.pending.content, partial.filePath)) {
        partial.content = appendText(this.pending.content, partial.content);
        this.pending = undefined;
      }
      if (!partial.append && this.salvagedFiles.has(partial.filePath)) continue;
      return {
        call: { id: call.id, name: 'write_file', parameters: { file_path: partial.filePath, ...(partial.append ? { append: true } : {}), content: partial.content } },
        filePath: partial.filePath,
        append: partial.append,
        lines: partial.content.replace(/\r?\n$/, '').split(/\r?\n/).length,
        tail: partial.content,
        maxTokens,
        ...(partCut ? { partCut } : {}),
        ...(viaTerminal ? { viaTerminal } : {})
      };
    }
    return undefined;
  }

  /**
   * Keeps the complete lines of a write_file cut off before its file_path, adding them to lines kept from an
   * earlier cut when this one continues them. Undefined when there is no such call or no complete line.
   */
  keepPathlessPart(cut: ToolCall[], maxTokens: number, partCut?: number): PendingPart | undefined {
    for (const call of cut) {
      if (call.name !== 'write_file' || !call.rawArguments) continue;
      const partial = parsePartialWrite(call.rawArguments);
      if (!partial || partial.filePath) continue;
      const earlier = this.pending;
      const content = earlier && continuesPart(partial.content, earlier.content)
        ? appendText(earlier.content, partial.content)
        : partial.content;
      this.pending = { content, append: partial.append || !!earlier?.append, lines: lineCount(content), maxTokens, ...(partCut ? { partCut } : {}) };
      return this.pending;
    }
    return undefined;
  }

  /**
   * Puts the kept lines in front of the next write_file's content. A write that starts like the kept lines, or
   * like a whole file, is the whole file written again, so they are dropped; any other call is left as it is.
   */
  mergePendingPart(call: ToolCall, callbacks: AgentCallbacks): ToolCall {
    const kept = this.pending;
    if (!kept || call.name !== 'write_file' || typeof call.parameters?.content !== 'string') return call;
    this.pending = undefined;
    const filePath = typeof call.parameters.file_path === 'string' ? call.parameters.file_path : '';
    if (!continuesPart(call.parameters.content, kept.content, filePath)) return call;
    callbacks.onThinking?.(`Writing the ${kept.lines} lines kept from the cut-off reply to ${call.parameters.file_path}, followed by the new part.`);
    return {
      ...call,
      parameters: { ...call.parameters, ...(kept.append ? { append: true } : {}), content: appendText(kept.content, call.parameters.content) }
    };
  }
}
