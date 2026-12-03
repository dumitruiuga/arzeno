/**
 * Sanitises user-provided strings so they can be safely interpolated into
 * shell commands (prevents injection through tool parameters).
 */
export function sanitizeShellInput(input: string): string {
  return input
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`');
}

export function truncateOutput(output: string, max = 10000): string {
  if (output.length <= max) {
    return output;
  }
  return output.substring(0, max) + `\n[Output truncated (${output.length} chars total)]`;
}
