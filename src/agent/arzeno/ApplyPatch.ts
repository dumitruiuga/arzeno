/**
 * The patch format of apply_patch (the one several models are trained to write):
 *
 *   *** Begin Patch
 *   *** Add File: path          (every following line starts with +)
 *   *** Update File: path       (optionally followed by *** Move to: new path)
 *   @@ optional line of context
 *    context line
 *   -removed line
 *   +added line
 *   *** Delete File: path
 *   *** End Patch
 */
export type PatchOperation =
  | { kind: 'add'; path: string; content: string }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; moveTo?: string; chunks: PatchChunk[] };

export interface PatchChunk {
  /** The line after "@@", when there is one: where in the file the chunk is. */
  anchor?: string;
  oldLines: string[];
  newLines: string[];
}

export function parsePatch(text: string): PatchOperation[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let index = lines.findIndex((line) => line.trim() === '*** Begin Patch');
  if (index < 0) throw new Error('The patch must start with "*** Begin Patch".');
  const operations: PatchOperation[] = [];
  index++;
  let ended = false;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === '*** End Patch') { ended = true; break; }
    const add = /^\*\*\* Add File: (.+)$/.exec(line);
    const del = /^\*\*\* Delete File: (.+)$/.exec(line);
    const upd = /^\*\*\* Update File: (.+)$/.exec(line);
    if (add) {
      index++;
      const body: string[] = [];
      while (index < lines.length && !lines[index].startsWith('*** ')) {
        if (!lines[index].startsWith('+')) throw new Error(`Line ${index + 1}: every line of an added file must start with "+".`);
        body.push(lines[index].slice(1));
        index++;
      }
      operations.push({ kind: 'add', path: add[1].trim(), content: body.length ? `${body.join('\n')}\n` : '' });
    } else if (del) {
      operations.push({ kind: 'delete', path: del[1].trim() });
      index++;
    } else if (upd) {
      index++;
      let moveTo: string | undefined;
      const move = /^\*\*\* Move to: (.+)$/.exec(lines[index] || '');
      if (move) { moveTo = move[1].trim(); index++; }
      const chunks: PatchChunk[] = [];
      let current: PatchChunk | undefined;
      while (index < lines.length && !/^\*\*\* (Add|Delete|Update) File:|^\*\*\* End Patch/.test(lines[index])) {
        const row = lines[index];
        if (row.startsWith('@@')) {
          current = { anchor: row.slice(2).trim() || undefined, oldLines: [], newLines: [] };
          chunks.push(current);
        } else if (row.startsWith('*** End of File')) {
          // Marks that the chunk ends the file; matching does not need it.
        } else {
          if (!current) { current = { oldLines: [], newLines: [] }; chunks.push(current); }
          const mark = row[0];
          const rest = row.slice(1);
          if (mark === '+') current.newLines.push(rest);
          else if (mark === '-') current.oldLines.push(rest);
          else if (mark === ' ') { current.oldLines.push(rest); current.newLines.push(rest); }
          else if (row === '') { current.oldLines.push(''); current.newLines.push(''); }
          else throw new Error(`Line ${index + 1}: a line of a change must start with " ", "+" or "-" (got "${row.slice(0, 40)}").`);
        }
        index++;
      }
      if (chunks.length === 0 && !moveTo) throw new Error(`"*** Update File: ${upd[1].trim()}" has no changes.`);
      operations.push({ kind: 'update', path: upd[1].trim(), moveTo, chunks });
    } else if (line.trim() === '') {
      index++;
    } else {
      throw new Error(`Line ${index + 1}: unexpected "${line.slice(0, 60)}". Expected "*** Add File:", "*** Update File:", "*** Delete File:" or "*** End Patch".`);
    }
  }
  if (!ended) throw new Error('The patch must end with "*** End Patch".');
  if (operations.length === 0) throw new Error('The patch contains no operations.');
  return operations;
}

function sameLines(file: string[], at: number, wanted: string[], normalize: (value: string) => string): boolean {
  for (let offset = 0; offset < wanted.length; offset++) {
    if (normalize(file[at + offset]) !== normalize(wanted[offset])) return false;
  }
  return true;
}

interface Found { at: number; loose: boolean }

function findLines(file: string[], wanted: string[], from: number): Found | undefined {
  if (wanted.length === 0) return undefined;
  const normalizers = [(value: string) => value, (value: string) => value.trimEnd(), (value: string) => value.trim()];
  for (const [mode, normalize] of normalizers.entries()) {
    for (let at = from; at + wanted.length <= file.length; at++) {
      if (sameLines(file, at, wanted, normalize)) return { at, loose: mode === 2 };
    }
  }
  return undefined;
}

const indentOf = (line: string) => /^[ 	]*/.exec(line)![0];

/**
 * When the lines only matched with different indentation: lines the patch kept are taken from the file as they are,
 * and the lines it adds get the file's indentation (the difference found on the first line that differs).
 */
function reindent(newLines: string[], oldLines: string[], matched: string[]): string[] {
  let patchIndent = '';
  let fileIndent = '';
  for (let index = 0; index < oldLines.length; index++) {
    if (oldLines[index].trim() && indentOf(oldLines[index]) !== indentOf(matched[index])) {
      patchIndent = indentOf(oldLines[index]);
      fileIndent = indentOf(matched[index]);
      break;
    }
  }
  let next = 0;
  return newLines.map((line) => {
    const kept = line.trim() ? oldLines.findIndex((old, index) => index >= next && old.trim() === line.trim()) : -1;
    if (kept >= 0) { next = kept + 1; return matched[kept]; }
    if (!line.trim()) return line;
    return line.startsWith(patchIndent) ? fileIndent + line.slice(patchIndent.length) : fileIndent + line.trimStart();
  });
}

/** Applies the chunks of one Update File to a file's text; throws with the chunk that did not match. */
export function applyChunks(original: string, chunks: PatchChunk[], label: string): string {
  const crlf = original.includes('\r\n');
  const file = original.replace(/\r\n/g, '\n').split('\n');
  const trailingNewline = file[file.length - 1] === '';
  if (trailingNewline) file.pop();
  let cursor = 0;
  for (const [number, chunk] of chunks.entries()) {
    let from = cursor;
    if (chunk.anchor) {
      const anchor = findLines(file, [chunk.anchor], cursor);
      if (anchor) from = anchor.at;
    }
    if (chunk.oldLines.length === 0) {
      // Pure insertion without context: at the end of the file.
      file.push(...chunk.newLines);
      cursor = file.length;
      continue;
    }
    const found = findLines(file, chunk.oldLines, from) || (from > cursor ? findLines(file, chunk.oldLines, cursor) : undefined) || findLines(file, chunk.oldLines, 0);
    if (!found) {
      throw new Error(`${label}: change ${number + 1} does not match the file. These lines were not found (check indentation and read the file again):\n${chunk.oldLines.slice(0, 6).join('\n')}`);
    }
    const replacement = found.loose ? reindent(chunk.newLines, chunk.oldLines, file.slice(found.at, found.at + chunk.oldLines.length)) : chunk.newLines;
    file.splice(found.at, chunk.oldLines.length, ...replacement);
    cursor = found.at + replacement.length;
  }
  const joined = file.join('\n') + (trailingNewline || file.length === 0 ? '\n' : '');
  return crlf ? joined.replace(/\n/g, '\r\n') : joined;
}
