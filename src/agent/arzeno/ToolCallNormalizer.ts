import { ChatCompletionResponse, ToolCall } from '../../types';
import { repairJsonObject } from './JsonRepair';

const squash = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/tool$/, '');

/** "ReadFile", "read-file" or "read_file_tool" for read_file: only when exactly one offered tool fits. */
function offeredName(name: string, allowedNames: string[]): string {
  if (allowedNames.includes(name)) return name;
  const matches = allowedNames.filter((allowed) => squash(allowed) === squash(name));
  return matches.length === 1 ? matches[0] : name;
}

export function normalizeToolCalls(response: ChatCompletionResponse, allowedNames: string[]): ToolCall[] {
  let calls = Array.isArray(response.tool_calls) ? response.tool_calls : [];
  if (calls.length === 0 && response.content?.trim().startsWith('{')) {
    // Recovery for models that print a JSON tool call instead of using native tool calling.
    try {
      const parsed = JSON.parse(response.content.trim());
      const name = parsed?.name || parsed?.function?.name;
      if (typeof name === 'string' && allowedNames.includes(name)) {
        const args = parsed.arguments ?? parsed.parameters ?? parsed.function?.arguments ?? {};
        calls = [{ id: '', name, parameters: typeof args === 'string' ? JSON.parse(args) : args }];
        response.content = '';
      }
    } catch {
      // Not a tool call.
    }
  }
  const seen = new Set<string>();
  const normalized: ToolCall[] = [];
  for (const call of calls) {
    const name = offeredName(String(call.name || '').trim().replace(/^functions\./, ''), allowedNames);
    let parameters: any = call.parameters;
    let invalid = call.invalidArguments;
    const repaired = invalid && call.rawArguments ? repairJsonObject(call.rawArguments) : undefined;
    if (repaired) { parameters = repaired; invalid = false; }
    if (typeof parameters === 'string') {
      try { parameters = JSON.parse(parameters); } catch { parameters = repairJsonObject(parameters) ?? { __invalid_json: parameters }; }
    }
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) parameters = {};
    const signature = `${name}:${JSON.stringify(parameters)}`;
    if (!name || seen.has(signature)) continue;
    seen.add(signature);
    normalized.push({ id: call.id || `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, name, parameters, ...(invalid ? { invalidArguments: true, rawArguments: call.rawArguments } : {}) });
  }
  return normalized;
}