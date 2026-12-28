import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ArzenoAgent } from '../agent/arzeno/ArzenoAgent';
import { ProviderFactory } from '../providers/ProviderFactory';
import { OpenAICompatibleProvider } from '../providers/OpenAICompatibleProvider';
import { AppSettings, ChatMode, DEFAULT_SETTINGS } from '../types';
import { executeMaintenance, MAINTENANCE_USAGE, parseMaintenanceArgs } from './maintenance';

/**
 * Arzeno without a window, for scripts and CI:
 *
 *   arzeno run "fix the failing test" [--cwd DIR] [--mode agent|plan|ask] [--yes] [--json] [--model NAME]
 *   echo "what changed?" | arzeno run -        (the prompt from stdin)
 *
 * Providers come from ~/.arzeno/settings.json (the file the app writes). API keys are not stored there: set
 * ARZENO_API_KEY (or ARZENO_API_KEY_<PROVIDER ID in capitals, "-" as "_">). Without --yes only read-only actions run;
 * with it every action is approved except deleting files, which stays refused. The answer goes to stdout, progress to
 * stderr; the exit code is 1 when the run failed.
 */
export interface CliOptions {
  prompt: string;
  cwd: string;
  mode: ChatMode;
  yes: boolean;
  json: boolean;
  model?: string;
  provider?: string;
}

export function parseArguments(argv: string[]): CliOptions | string {
  const args = [...argv];
  if (args[0] === 'run') args.shift();
  const options: CliOptions = { prompt: '', cwd: process.cwd(), mode: 'agent', yes: false, json: false };
  const words: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const value = () => {
      const next = args[++index];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      return next;
    };
    try {
      if (arg === '--cwd') options.cwd = path.resolve(value());
      else if (arg === '--mode') options.mode = value() as ChatMode;
      else if (arg === '--model') options.model = value();
      else if (arg === '--provider') options.provider = value();
      else if (arg === '--yes' || arg === '-y') options.yes = true;
      else if (arg === '--json') options.json = true;
      else if (arg === '--prompt-file') options.prompt = fs.readFileSync(value(), 'utf8');
      else if (arg === '--help' || arg === '-h') return 'help';
      else if (arg.startsWith('--')) return `Unknown option ${arg}.`;
      else words.push(arg);
    } catch (error: any) {
      return error.message;
    }
  }
  if (words.length > 0) options.prompt = words.join(' ');
  return options;
}

export const USAGE = [
  'Usage: arzeno run "<prompt>" [options]',
  '  --cwd DIR          project folder (default: the current folder)',
  '  --mode MODE        agent (default), plan or ask',
  '  --yes, -y          approve every action except deleting files (otherwise only read-only actions run)',
  '  --json             print one JSON object per event instead of text',
  '  --model NAME       use this model instead of the one in settings',
  '  --provider ID      use this provider (id from ~/.arzeno/settings.json)',
  '  --prompt-file F    read the prompt from a file; use "-" as the prompt to read stdin',
  'API keys: ARZENO_API_KEY, or ARZENO_API_KEY_<PROVIDER_ID> (capitals, "-" as "_").'
].join('\n');

export function loadSettings(options: Pick<CliOptions, 'model' | 'provider'>, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): AppSettings {
  let raw: Partial<AppSettings> = {};
  try { raw = JSON.parse(fs.readFileSync(path.join(home, '.arzeno', 'settings.json'), 'utf8')); } catch { /* defaults */ }
  const known = Object.fromEntries(Object.entries(raw).filter(([key]) => key in DEFAULT_SETTINGS)) as Partial<AppSettings>;
  const settings: AppSettings = { ...DEFAULT_SETTINGS, ...known, providers: raw.providers?.length ? raw.providers : DEFAULT_SETTINGS.providers, streamResponses: false };
  if (options.provider) {
    if (!settings.providers.some((provider) => provider.id === options.provider)) throw new Error(`No provider "${options.provider}" in settings. Known: ${settings.providers.map((provider) => provider.id).join(', ')}`);
    settings.activeProviderId = options.provider;
  }
  settings.providers = settings.providers.map((provider) => {
    const key = env[`ARZENO_API_KEY_${provider.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] || (provider.id === settings.activeProviderId ? env.ARZENO_API_KEY : undefined) || provider.apiKey || '';
    return { ...provider, apiKey: key, model: provider.id === settings.activeProviderId && options.model ? options.model : provider.model };
  });
  return settings;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

export async function main(argv: string[]): Promise<number> {
  // doctor, gc and trace are offline maintenance; they never start a run.
  if (argv[0] === 'doctor' || argv[0] === 'gc' || argv[0] === 'trace') {
    const parsed = parseMaintenanceArgs(argv);
    if (typeof parsed === 'string') { process.stderr.write(parsed + '\n' + MAINTENANCE_USAGE + '\n'); return 2; }
    return executeMaintenance(parsed);
  }
  const parsed = parseArguments(argv);
  if (typeof parsed === 'string') {
    process.stderr.write(parsed === 'help' ? `${USAGE}\n` : `${parsed}\n${USAGE}\n`);
    return parsed === 'help' ? 0 : 2;
  }
  if (parsed.prompt.trim() === '-') parsed.prompt = await readStdin();
  if (!parsed.prompt.trim()) {
    process.stderr.write(`No prompt given.\n${USAGE}\n`);
    return 2;
  }
  if (!fs.existsSync(parsed.cwd) || !fs.statSync(parsed.cwd).isDirectory()) {
    process.stderr.write(`Not a folder: ${parsed.cwd}\n`);
    return 2;
  }
  let settings: AppSettings;
  try { settings = loadSettings(parsed); } catch (error: any) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  const emit = (event: Record<string, unknown>) => { if (parsed.json) process.stdout.write(`${JSON.stringify(event)}\n`); };
  // The app learns which reasoning levels the model's template accepts before the first request; so does the CLI.
  const provider = ProviderFactory.createProvider(settings);
  if (provider instanceof OpenAICompatibleProvider && !provider.knownEfforts()) await provider.detectEfforts().catch(() => false);
  const agent = new ArzenoAgent(parsed.cwd, settings, [], [], { hostName: 'the Arzeno command line', provider, onSensitiveNotice: (message) => process.stderr.write(`${message}\n`) });
  process.once('SIGINT', () => agent.stop());
  const startedAt = Date.now();
  let failed = false;
  let lastAnswer = '';
  await agent.run(parsed.prompt, {
    onAgentMessage: (content) => { lastAnswer = content; emit({ type: 'message', content }); },
    onToolLog: (tool, content) => {
      if (content === 'Executing...') return;
      emit({ type: 'tool', tool, content });
      if (!parsed.json) process.stderr.write(`[${tool}] ${content.split('\n')[0].slice(0, 160)}\n`);
    },
    onFileChange: (change) => emit({ type: 'file-change', file: change.filePath, created: change.created }),
    onThinking: () => { /* reasoning stays out of the output */ },
    onToolApprovalNeeded: async (toolName, _parameters, meta) => {
      if (meta?.readOnly) return true;
      if (toolName === 'delete_file' || toolName === 'install_skill') return false;
      if (parsed.yes && !meta?.crossProject && !meta?.alwaysAsk) return true;
      if (!parsed.json) process.stderr.write(`[refused] ${toolName}: ${(meta?.description || '').split('\n')[0]} (run with --yes to allow actions)\n`);
      return false;
    },
    onAskUser: async () => undefined,
    onPlanApproval: undefined,
    onError: (message) => { failed = true; emit({ type: 'error', message }); process.stderr.write(`Error: ${message}\n`); }
  }, parsed.mode);
  const stats = agent.getContextStats();
  emit({ type: 'done', failed, seconds: Math.round((Date.now() - startedAt) / 100) / 10, contextTokens: stats.messagesTokens + stats.toolTokens + stats.systemTokens, systemTokens: stats.systemTokens, toolTokens: stats.toolTokens });
  agent.stopEverything();
  if (!parsed.json && lastAnswer) process.stdout.write(`${lastAnswer}\n`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => { process.stderr.write(`${error?.stack || error}\n`); process.exit(1); });
}
