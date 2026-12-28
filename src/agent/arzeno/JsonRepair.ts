/**
 * Tool arguments that are complete but not valid JSON: raw line breaks or tabs inside strings, trailing commas,
 * surplus closing brackets, a Markdown fence around them. Nothing that would have to invent content is repaired:
 * an unfinished string or object means the reply was cut off, and stays invalid.
 */
export function repairJsonObject(raw: string): Record<string, any> | undefined {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  if (!text.startsWith('{')) return undefined;
  let output = '';
  const open: string[] = [];
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (char === '\\') { output += char + (text[++index] ?? ''); continue; }
      if (char === '"') inString = false;
      output += char < ' ' ? JSON.stringify(char).slice(1, -1) : char;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{' || char === '[') open.push(char === '{' ? '}' : ']');
    else if (char === '}' || char === ']') {
      if (open[open.length - 1] !== char) return undefined;
      open.pop();
      output = output.replace(/,\s*$/, '') + char;
      if (open.length === 0) {
        // Only more closing brackets may follow the object.
        if (!/^[\s}\]]*$/.test(text.slice(index + 1))) return undefined;
        break;
      }
      continue;
    }
    output += char;
  }
  if (inString || open.length) return undefined;
  try {
    const parsed = JSON.parse(output);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
