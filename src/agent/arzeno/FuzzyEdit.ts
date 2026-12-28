/**
 * Where an old_string that does not match exactly was meant to apply. Models often lose indentation, trailing
 * spaces or typographic characters, or copy read_file's line-number prefixes. A match is used only when exactly
 * one place in the file qualifies, so a tolerant match can never pick between two candidates.
 */
export interface FuzzyMatch {
  start: number;
  end: number;
  replacement: string;
  note: string;
}

const LINE_NUMBER_PREFIX = /^ *\d+(?:\t|→)/;

const straighten = (line: string) => line
  .replace(/[‘’‚‛]/g, "'")
  .replace(/[“”„‟]/g, '"')
  .replace(/[‐-―−]/g, '-')
  .replace(/\u00a0/g, ' ');

const indentOf = (line: string) => line.match(/^[ \t]*/)![0];

interface Strategy {
  note: string;
  key: (line: string) => string;
}

const STRATEGIES: Strategy[] = [
  { note: 'ignoring trailing spaces', key: (line) => line.trimEnd() },
  { note: 'ignoring indentation', key: (line) => line.trim() },
  { note: 'ignoring indentation and typographic characters', key: (line) => straighten(line).trim() }
];

/** Removes the `cat -n` prefixes when every non-empty line has one. */
function stripLineNumbers(text: string): string | undefined {
  const lines = text.split('\n');
  const filled = lines.filter((line) => line.trim());
  if (!filled.length || !filled.every((line) => LINE_NUMBER_PREFIX.test(line))) return undefined;
  return lines.map((line) => line.replace(LINE_NUMBER_PREFIX, '')).join('\n');
}

/**
 * The new text moved to the file's indentation. Undefined when the old lines are not all shifted by the same
 * amount: then the structure differs, and guessing the indentation could change what the code means.
 */
function reindent(oldLines: string[], fileLines: string[], newLines: string[]): string[] | undefined {
  const first = oldLines.findIndex((line) => line.trim());
  const from = indentOf(oldLines[first]);
  const to = indentOf(fileLines[first]);
  const shift = (line: string) => (line.startsWith(from) ? to + line.slice(from.length) : undefined);
  for (let index = 0; index < oldLines.length; index++) {
    if (!oldLines[index].trim()) continue;
    const moved = shift(oldLines[index]);
    if (moved === undefined || indentOf(moved) !== indentOf(fileLines[index])) return undefined;
  }
  return newLines.map((line) => (line.trim() ? shift(line) ?? to + line.trimStart() : line));
}

export function findFuzzyMatch(content: string, oldString: string, newString: string): FuzzyMatch | undefined {
  const crlf = content.includes('\r\n');
  let wanted = oldString.replace(/\r\n/g, '\n');
  let replacement = newString.replace(/\r\n/g, '\n');
  let prefixNote = '';
  const stripped = stripLineNumbers(wanted);
  if (stripped !== undefined) {
    wanted = stripped;
    replacement = stripLineNumbers(replacement) ?? replacement;
    prefixNote = 'without the line-number prefixes, ';
  }
  const endsWithNewline = wanted.endsWith('\n');
  const oldLines = (endsWithNewline ? wanted.slice(0, -1) : wanted).split('\n');
  if (!oldLines.some((line) => line.trim())) return undefined;
  let newLines = (endsWithNewline && replacement.endsWith('\n') ? replacement.slice(0, -1) : replacement).split('\n');
  if (replacement === '') newLines = [];

  const raw = content.split('\n');
  const lines = raw.map((line) => line.replace(/\r$/, ''));
  const offsets: number[] = [];
  raw.reduce((offset, line) => { offsets.push(offset); return offset + line.length + 1; }, 0);

  for (const strategy of STRATEGIES) {
    const keys = oldLines.map(strategy.key);
    const found: number[] = [];
    for (let start = 0; start + keys.length <= lines.length; start++) {
      if (keys.every((key, index) => strategy.key(lines[start + index]) === key)) found.push(start);
    }
    if (found.length === 0) continue;
    if (found.length > 1) return undefined;
    const start = found[0];
    const last = start + oldLines.length - 1;
    const moved = newLines.length ? reindent(oldLines, lines.slice(start, last + 1), newLines) : [];
    if (moved === undefined) return undefined;
    const eol = crlf ? '\r\n' : '\n';
    // The match takes the last line's ending only when old_string had one.
    const hasEnding = last < raw.length - 1;
    const takeEnding = hasEnding && (endsWithNewline || moved.length === 0);
    const end = takeEnding ? offsets[last] + raw[last].length + 1 : offsets[last] + lines[last].length;
    const text = moved.join(eol) + (takeEnding && moved.length ? eol : '');
    return { start: offsets[start], end, replacement: text, note: `${prefixNote}${strategy.note} (line ${start + 1})` };
  }
  return undefined;
}

/** The part of the file most like old_string, so the model can correct itself without reading the file again. */
export function closestLines(content: string, oldString: string): string {
  const wanted = (stripLineNumbers(oldString) ?? oldString).split(/\r?\n/).map((line) => straighten(line).trim());
  const lines = content.split(/\r?\n/);
  const keys = lines.map((line) => straighten(line).trim());
  const known = new Set(wanted.filter((line) => line.length > 3));
  if (!known.size) return '';
  let best = -1;
  let bestScore = 0;
  for (let start = 0; start < lines.length; start++) {
    const window = keys.slice(start, start + wanted.length);
    const score = window.reduce((sum, line) => sum + (known.has(line) ? 1 : 0), 0);
    if (score > bestScore) { best = start; bestScore = score; }
  }
  if (best < 0) return '';
  const from = Math.max(0, best - 1);
  const to = Math.min(lines.length, best + Math.min(wanted.length, 20) + 1);
  const shown = lines.slice(from, to).map((line, index) => `${String(from + index + 1).padStart(6)}\t${line.slice(0, 200)}`).join('\n');
  return `\nThe closest lines in the file are:\n${shown}`;
}
