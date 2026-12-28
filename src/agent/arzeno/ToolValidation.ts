import { ToolCall, ToolDefinition } from '../../types';
import { ARZENO_TOOL_SCHEMAS, EXIT_PLAN_MODE_SCHEMA, TOOL_SEARCH_SCHEMA } from './ArzenoTools';

export function validateToolCall(call: ToolCall, additionalTools: ToolDefinition[], allowedToolNames: Set<string>, modeLabel: string): string | undefined {
  if (call.invalidArguments || call.parameters.__invalid_json !== undefined) return `InputValidationError: the arguments for ${call.name} were not valid JSON. Send a JSON object matching the tool schema.`;
  const schema = [...ARZENO_TOOL_SCHEMAS, EXIT_PLAN_MODE_SCHEMA, TOOL_SEARCH_SCHEMA, ...additionalTools].find((tool) => tool.name === call.name);
  if (!schema) return `Unknown tool: ${call.name}. Use only the tools in your tool definitions.`;
  if (allowedToolNames.size > 0 && !allowedToolNames.has(call.name)) {
    return `${call.name} is not available in ${modeLabel} mode. Use only the tools in your current tool definitions${modeLabel === 'plan' ? ', and present your plan instead of making changes' : ''}.`;
  }
  const properties: Record<string, any> = schema.parameters?.properties || {};
  for (const required of schema.parameters?.required || []) {
    if (call.parameters[required] === undefined || call.parameters[required] === null) return `InputValidationError: ${call.name} requires the "${required}" parameter.`;
  }
  for (const [name, value] of Object.entries(call.parameters)) {
    const expected = properties[name]?.type;
    if (!expected || value === undefined || value === null) continue;
    if ((expected === 'integer' || expected === 'number') && typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)) {
      call.parameters[name] = Number(value);
      continue;
    }
    if (expected === 'boolean' && (value === 'true' || value === 'false')) {
      call.parameters[name] = value === 'true';
      continue;
    }
    const actual = Array.isArray(value) ? 'array' : typeof value;
    const ok = expected === actual || (expected === 'integer' && actual === 'number' && Number.isInteger(value));
    if (!ok) return `InputValidationError: "${name}" for ${call.name} must be ${expected}, got ${actual}.`;
  }
  return undefined;
}