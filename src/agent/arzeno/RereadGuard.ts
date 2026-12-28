import { ToolCall } from '../../types';
import { ToolResult } from './types';
import { MAX_REPEATED_READS } from './AgentConstants';

/**
 * Notices a model that keeps re-reading files it already read in this request: only a read of lines already read
 * since the file's last edit counts, so a big file read in sections is not a loop.
 */
export class RereadGuard {
  /** Line ranges of each file read since its last edit: a read only counts as a re-read when it overlaps one of them. */
  private readsSinceEdit = new Map<string, Array<[number, number]>>();
  private repeatedReads = 0;
  private lastText = '';
  private sameText = 0;
  /** Set once the re-reads pass the limit: the reason to give for ending the run with an answer. */
  pendingForcedAnswer = '';

  /** Start of a request. */
  reset(): void {
    this.readsSinceEdit.clear();
    this.repeatedReads = 0;
    this.pendingForcedAnswer = '';
    this.lastText = '';
    this.sameText = 0;
  }

  /** A model that writes the same sentences before every tool call is going round in circles, whatever it calls. */
  trackText(text: string): void {
    const normalized = text.replace(/\s+/g, ' ').trim();
    // Short lead-ins ("Now the next file:") repeat naturally.
    if (normalized.length < 80) return;
    this.sameText = normalized === this.lastText ? this.sameText + 1 : 1;
    this.lastText = normalized;
    if (this.sameText >= 4) this.pendingForcedAnswer = 'You wrote the same text four times in a row.';
  }

  /** The reads were cleared from the model's context, so reading them again is not a loop. */
  clearReads(): void {
    this.readsSinceEdit.clear();
  }

  track(call: ToolCall, result: ToolResult, resolvePath: (filePath: string) => string): void {
    if (!result.success || typeof call.parameters.file_path !== 'string') return;
    let key: string;
    try {
      key = resolvePath(call.parameters.file_path).toLowerCase();
    } catch {
      return;
    }
    if (call.name === 'read_file') {
      // A big file read in sections is not a loop: only a read of lines already read counts.
      const start = Math.max(1, Number(call.parameters.offset) || 1);
      const end = start + (Number(call.parameters.limit) > 0 ? Number(call.parameters.limit) : 2000) - 1;
      const earlier = this.readsSinceEdit.get(key) || [];
      if (earlier.some(([from, to]) => start <= to && end >= from)) this.repeatedReads++;
      earlier.push([start, end]);
      this.readsSinceEdit.set(key, earlier);
      if (this.repeatedReads > MAX_REPEATED_READS) {
        this.pendingForcedAnswer = 'You keep re-reading files you already read in this request.';
      }
    } else if (['edit_file', 'write_file', 'multi_replace_string_in_file', 'delete_file'].includes(call.name)) {
      this.readsSinceEdit.delete(key);
    }
  }
}
