/**
 * The environment commands run with. Optionally drops variables that look like secrets (API keys, tokens, passwords),
 * so a command the model runs (or a script it writes) cannot read or print them.
 */
const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH)/i;
// Names that look secret but are needed by ordinary tools and hold no secret.
const KEEP = new Set(['SSH_AUTH_SOCK', 'GPG_AGENT_INFO', 'KEYBOARD', 'XDG_KEYBOARD', 'MONKEY_PATCH']);

let scrub = false;

export function setShellEnvironmentScrub(enabled: boolean): void {
  scrub = enabled;
}

export function scrubEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (SECRET_NAME.test(name) && !KEEP.has(name)) continue;
    out[name] = value;
  }
  return out;
}

export function shellEnvironment(): NodeJS.ProcessEnv {
  return scrub ? scrubEnvironment(process.env) : { ...process.env };
}
