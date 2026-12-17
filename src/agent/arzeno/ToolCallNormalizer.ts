import { ChatCompletionResponse, ToolCall } from '../../types';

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
    const name = String(call.name || '').trim().replace(/^functions\./, '');
    let parameters: any = call.parameters;
    if (typeof parameters === 'string') {
      try { parameters = JSON.parse(parameters); } catch { parameters = { __invalid_json: parameters }; }
    }
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) parameters = {};
    const signature = `${name}:${JSON.stringify(parameters)}`;
    if (!name || seen.has(signature)) continue;
    seen.add(signature);
    normalized.push({ id: call.id || `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, name, parameters, ...(call.invalidArguments ? { invalidArguments: true, rawArguments: call.rawArguments } : {}) });
  }
  return normalized;
}