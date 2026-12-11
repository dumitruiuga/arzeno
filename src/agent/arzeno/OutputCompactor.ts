/** Tools whose output is terminal text, where colour codes, progress redraws and repeated lines carry no information. */
const COMPACTED_TOOLS = new Set(['run_terminal', 'shell_output', 'terminal']);

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const MIN_REPEAT = 3;

/**
 * Cleans terminal output before it enters the conversation: removes ANSI colour codes, keeps only the final state of
 * lines redrawn with a carriage return (progress bars), strips trailing spaces, collapses runs of blank lines and
 * runs of identical lines. Nothing but noise is removed, and it runs before the result is added to the history, so
 * messages already sent never change and a local server's prefix cache stays valid.
 */
export function compactToolOutput(toolName: string, text: string): string {
  if (!COMPACTED_TOOLS.has(toolName) || !text) return text;
  const lines = text
    .replace(ANSI, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const redrawn = line.split('\r');
      return (redrawn[redrawn.length - 1] || redrawn.filter(Boolean).pop() || '').replace(/[ \t]+$/, '');
    });
  const out: string[] = [];
  let blank = 0;
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (line === '') {
      if (++blank <= 1) out.push(line);
      i++;
      continue;
    }
    blank = 0;
    let j = i + 1;
    while (j < lines.length && lines[j] === line) j++;
    const count = j - i;
    if (count >= MIN_REPEAT) out.push(line, `[previous line repeated ${count - 1} more times]`);
    else for (let k = i; k < j; k++) out.push(line);
    i = j;
  }
  return out.join('\n');
}
