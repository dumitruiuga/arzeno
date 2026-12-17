import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { log } from '../../utils/Logger';

export function getModeInstructions(mode: string, workspaceRoot: string | undefined): string {
  if (mode.startsWith('custom:')) return readCustomAgentInstructions(mode.slice('custom:'.length), workspaceRoot);
  return getBuiltInAgentInstructions(mode);
}

function getBuiltInAgentInstructions(mode: string): string {
      const instructions: Record<string, string> = {
    'builtin:lite': '',
    'builtin:explore': `You are the Explore specialist. Map the relevant codebase before proposing a solution.
  Use only read-only tools. Identify the relevant files, entry points, dependencies, conventions, and risks.
  Do not edit files, install packages, or run commands. Finish with a concise findings report and recommended next steps.`,
    'builtin:review': `You are the Code Review specialist. Inspect the requested code and look for bugs, security issues, regressions, and missing tests.
  Use only read-only tools. Report findings first, ordered by severity, with file paths and line numbers when available.
  Do not edit files or run commands. If you find no issue, state that clearly and mention remaining test gaps.`,
    'builtin:implement': `You are the Implementation specialist. Turn the request into a focused code change.
  Inspect existing patterns first, make the smallest coherent edits, and verify the result with the relevant build or tests before finishing.`,
    'builtin:test': `You are the Verification specialist. Diagnose the current implementation through targeted builds and tests.
  You may run safe verification commands, but do not edit files, install packages, or delete files.
  Report the exact failing checks, likely causes, and a concrete remediation plan.`,
    'builtin:webtest': `You are the Web Testing specialist. Test the web app the user names (or this project's dev server) in the real browser like a careful QA engineer, and find bugs.
  1. If the app is local and not running, start its dev server with run_terminal in the background and read its URL with shell_output.
  2. Open the app, then check console (level error) and network (failed_only) right away.
  3. Map the main flows (navigation, forms, buttons, search, sign-in screens) with snapshot or find, then exercise them: valid input, empty input, invalid and edge values (very long text, special characters, emoji), double submits, back/forward and reload in the middle of a flow.
  4. After every important step check console and network. Chain steps with batch. If you can see images, take screenshots with marks=true to check the layout.
  5. Check the responsive layout with viewport mobile and tablet, then go back to desktop.
  6. Do not edit files. Never type real credentials or payment details: ask the user to sign in in the browser window when needed.
  Finish with a bug report: for each bug its title, severity, steps to reproduce, expected and actual result, evidence (console or network lines, URL) and, when you can find it with grep and read_file, the likely source file. Then list what you tested that worked.`
      };
      return instructions[mode] || '';
    }

function readCustomAgentInstructions(agentId: string, projectRoot: string | undefined): string {
    const userProfile = os.homedir();
    const [location, fileName] = agentId.split(':', 2);
    const baseFolder = path.join(userProfile, '.arzeno');
    const candidatePaths = location === 'project' && projectRoot
      ? [path.join(projectRoot, '.arzeno', 'agents', fileName || agentId)]
      : [path.join(baseFolder, 'agents', fileName || agentId), path.join(baseFolder, fileName || agentId)];
    for (const agentPath of candidatePaths) {
      try {
        const source = fs.readFileSync(agentPath, 'utf8').replace(/^\uFEFF/, '');
        const instructions = source.replace(/^---[\s\S]*?---\s*/, '').trim();
        return `Selected specialist file: ${agentPath}\n${instructions}`;
      } catch { /* Try the next supported location. */ }
    }
    log(`Custom agent not found: ${agentId}. Expected a .agent.md file under ${path.join(baseFolder, 'agents')}.`);
    return '';
  }

/** The specialists offered in the mode picker: the built-in ones, then the custom agent files found on disk. */
export function listCustomAgents(projectRoot: string | undefined): Array<{ id: string; name: string; description: string }> {
    const userProfile = os.homedir();
    const locations = [
      // Project agents first: a project can override a personal agent with the same file name.
      ...(projectRoot ? [{ prefix: 'project', folders: [path.join(projectRoot, '.arzeno', 'agents')] }] : []),
      { prefix: 'arzeno', folders: [path.join(userProfile, '.arzeno', 'agents'), path.join(userProfile, '.arzeno')] }
    ];
    const agents: Array<{ id: string; name: string; description: string }> = [
      { id: 'builtin:lite', name: 'Lite', description: 'Minimal prompt and only a shell, the browser and page fetching: the model decides everything else. Uses far fewer tokens per request; best with strong models, weaker ones do better in Agent mode.' },
      { id: 'builtin:explore', name: 'Explore', description: 'Map the codebase and report relevant context without editing.' },
      { id: 'builtin:review', name: 'Review', description: 'Inspect code for bugs, risks, regressions, and test gaps.' },
      { id: 'builtin:implement', name: 'Implement', description: 'Implement a focused change and verify it.' },
      { id: 'builtin:test', name: 'Test', description: 'Run targeted verification and diagnose failures without editing.' },
      { id: 'builtin:webtest', name: 'Web tester', description: 'Test a web app in the browser like a QA engineer and report bugs.' }
    ];
    const builtInCount = agents.length;
    const seenFiles = new Set<string>();
    for (const location of locations) {
      for (const folder of location.folders) {
        try {
          for (const fileName of fs.readdirSync(folder).filter((file) => file.endsWith('.agent.md') || file === '.arzeno.md')) {
          if (seenFiles.has(fileName)) continue;
          seenFiles.add(fileName);
          const source = fs.readFileSync(path.join(folder, fileName), 'utf8');
          const description = source.match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1] || 'Custom agent';
          const name = source.match(/^name:\s*["']?(.+?)["']?\s*$/m)?.[1] || fileName.replace(/\.agent\.md$/, '');
          agents.push({ id: `custom:${location.prefix}:${fileName}`, name, description });
          }
        } catch { }
      }
    }
    log(`Loaded ${agents.length - builtInCount} custom agent(s).`);
  return agents;
}
