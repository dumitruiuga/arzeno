import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyChunks, parsePatch } from '../src/agent/arzeno/ApplyPatch';
import { ArzenoToolExecutor } from '../src/agent/arzeno/ArzenoToolExecutor';
import { ArzenoAgent } from '../src/agent/arzeno/ArzenoAgent';
import { spillLargeOutput } from '../src/agent/arzeno/ToolOutputSpill';
import { hooksFor, runHooks } from '../src/agent/arzeno/HookRunner';
import { nextDailyRun, ScheduleStore } from '../src/agent/arzeno/ScheduleStore';
import { formatHits, parseDuckDuckGo } from '../src/agent/arzeno/WebSearch';
import { bubblewrapArguments } from '../src/agent/arzeno/Sandbox';
import { diagnosticLines, hoverText, symbolLines } from '../src/agent/arzeno/LspClient';
import { TerminalManager } from '../src/agent/arzeno/PersistentTerminal';
import { configureAgentRuntime } from '../src/agent/AgentRuntime';
import { parseArguments } from '../src/cli/headless';
import { AppSettings, ChatCompletionResponse, ChatRequest, DEFAULT_SETTINGS, ToolDefinition } from '../src/types';

let root: string;
let temp: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-new-'));
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-new-temp-'));
  configureAgentRuntime({ tempRoot: temp });
});
afterEach(() => {
  configureAgentRuntime({});
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

describe('apply_patch', () => {
  const patch = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;

  it('parses add, update, move and delete operations', () => {
    const operations = parsePatch(patch('*** Add File: a.txt\n+one\n+two\n*** Update File: b.txt\n*** Move to: c.txt\n@@ fn\n keep\n-old\n+new\n*** Delete File: d.txt'));
    expect(operations.map((operation) => operation.kind)).toEqual(['add', 'update', 'delete']);
    expect(operations[0]).toMatchObject({ path: 'a.txt', content: 'one\ntwo\n' });
    expect(operations[1]).toMatchObject({ path: 'b.txt', moveTo: 'c.txt' });
  });

  it('rejects a patch without markers or with a bad line', () => {
    expect(() => parsePatch('nothing')).toThrow(/Begin Patch/);
    expect(() => parsePatch('*** Begin Patch\n*** Add File: a\nplain\n*** End Patch')).toThrow(/start with "\+"/);
    expect(() => parsePatch('*** Begin Patch\n*** Add File: a\n+x')).toThrow(/End Patch/);
  });

  it('applies chunks even when the indentation differs, and keeps CRLF files', () => {
    const original = 'function a() {\r\n  return 1;\r\n}\r\n';
    const [operation] = parsePatch(patch('*** Update File: x.ts\n function a() {\n-return 1;\n+return 2;\n }'));
    const updated = applyChunks(original, (operation as any).chunks, 'x.ts');
    expect(updated).toBe('function a() {\r\n  return 2;\r\n}\r\n');
  });

  it('says which change did not match', () => {
    const [operation] = parsePatch(patch('*** Update File: x.ts\n-missing line\n+x'));
    expect(() => applyChunks('abc\n', (operation as any).chunks, 'x.ts')).toThrow(/change 1 does not match/);
  });

  it('applies a multi-file patch through the executor, all or nothing', () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'hello\nworld\n');
    fs.writeFileSync(path.join(root, 'old.txt'), 'bye\n');
    const executor = new ArzenoToolExecutor(root, undefined);
    executor.readFile('a.txt');
    executor.readFile('old.txt');
    const ok = executor.applyPatch(patch('*** Update File: a.txt\n hello\n-world\n+there\n*** Add File: sub/new.txt\n+fresh\n*** Delete File: old.txt'));
    expect(ok.success).toBe(true);
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('hello\nthere\n');
    expect(fs.readFileSync(path.join(root, 'sub', 'new.txt'), 'utf8')).toBe('fresh\n');
    expect(fs.existsSync(path.join(root, 'old.txt'))).toBe(false);
    expect(ok.changes).toHaveLength(3);

    fs.writeFileSync(path.join(root, 'b.txt'), 'one\n');
    executor.readFile('b.txt');
    const failed = executor.applyPatch(patch('*** Add File: c.txt\n+x\n*** Update File: b.txt\n-nothing here\n+y'));
    expect(failed.success).toBe(false);
    expect(failed.error).toContain('Nothing was changed');
    expect(fs.existsSync(path.join(root, 'c.txt'))).toBe(false);
  });

  it('keeps the file when "Move to" names the path it already has', () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'hello\nworld\n');
    const executor = new ArzenoToolExecutor(root, undefined);
    executor.readFile('a.txt');
    const result = executor.applyPatch(patch('*** Update File: a.txt\n*** Move to: ./a.txt\n hello\n-world\n+there'));
    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('hello\nthere\n');
  });

  it('refuses to update a file that was not read', () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'x\n');
    const result = new ArzenoToolExecutor(root, undefined).applyPatch(patch('*** Update File: a.txt\n-x\n+y'));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not been read/);
  });
});

describe('tool output spill', () => {
  it('leaves short output alone and saves a long one to a file the agent can read', () => {
    expect(spillLargeOutput('grep', 'short', 100)).toEqual({ text: 'short' });
    const long = Array.from({ length: 5000 }, (_, index) => `line ${index}`).join('\n');
    const result = spillLargeOutput('run_terminal', long, 1000);
    expect(result.file).toBeTruthy();
    expect(fs.readFileSync(result.file!, 'utf8')).toBe(long);
    expect(result.file!.startsWith(temp)).toBe(true);
    expect(result.text).toContain('line 0');
    expect(result.text).toContain('line 4999');
    expect(result.text).toContain(result.file!);
    expect(result.text.length).toBeLessThan(long.length / 2);
  });

  it('never spills read_file and can be turned off', () => {
    const long = 'x'.repeat(50000);
    expect(spillLargeOutput('read_file', long, 1000).file).toBeUndefined();
    expect(spillLargeOutput('grep', long, 0).file).toBeUndefined();
  });
});

describe('hooks', () => {
  it('matches hooks by tool name', () => {
    const config = { PreToolUse: [{ matcher: 'write_file|edit_file', command: 'a' }, { command: 'b' }, { matcher: '(', command: 'bad' }] };
    expect(hooksFor(config, 'PreToolUse', 'write_file').map((hook) => hook.command)).toEqual(['a', 'b']);
    expect(hooksFor(config, 'PreToolUse', 'read_file').map((hook) => hook.command)).toEqual(['b']);
    expect(hooksFor(config, 'Stop')).toEqual([{ command: 'b' }].filter(() => false));
  });

  it('blocks on exit code 2 with the hook text, passes the event on stdin, collects stdout', async () => {
    const blocking = await runHooks({ PreToolUse: [{ command: 'node -e "process.stderr.write(\'no writes today\'); process.exit(2)"' }] }, 'PreToolUse', { tool_name: 'write_file' }, root, 'write_file');
    expect(blocking.blocked).toBe('no writes today');

    const reading = await runHooks({ PostToolUse: [{ command: 'node -e "let d=\'\';process.stdin.on(\'data\',c=>d+=c).on(\'end\',()=>process.stdout.write(JSON.parse(d).tool_name))"' }] }, 'PostToolUse', { tool_name: 'edit_file' }, root, 'edit_file');
    expect(reading.blocked).toBeUndefined();
    expect(reading.output).toBe('edit_file');
  });

  it('only warns when a hook fails with another code', async () => {
    const result = await runHooks({ Stop: [{ command: 'node -e "process.exit(1)"' }] }, 'Stop', {}, root);
    expect(result.blocked).toBeUndefined();
    expect(result.warnings).toHaveLength(1);
  });
});

describe('schedules', () => {
  it('creates, lists, takes due ones and repeats them', () => {
    const store = new ScheduleStore('abc', temp);
    const now = Date.parse('2026-12-08T10:00:00');
    const once = store.create({ prompt: 'check', at: '2026-12-08T10:05:00' }, now);
    const every = store.create({ prompt: 'poll', everyMinutes: 10 }, now);
    expect(store.list()).toHaveLength(2);
    expect(store.takeDue(now + 60000)).toEqual([]);
    const due = store.takeDue(now + 11 * 60000);
    expect(due.map((item) => item.prompt).sort()).toEqual(['check', 'poll']);
    expect(store.list().map((item) => item.id)).toEqual([every.id]);
    expect(store.list()[0].nextRun).toBe(now + 11 * 60000 + 10 * 60000);
    expect(store.delete(every.id)).toBe(true);
    expect(once.id).not.toBe(every.id);
  });

  it('rejects bad input and computes the next daily run', () => {
    const store = new ScheduleStore('abc', temp);
    expect(() => store.create({ prompt: 'x' })).toThrow(/one of/);
    expect(() => store.create({ prompt: 'x', everyMinutes: 0 })).toThrow(/at least 1/);
    expect(() => store.create({ prompt: 'x', dailyAt: '25:00' })).toThrow(/time like/);
    const now = new Date(2026, 11, 8, 10, 0, 0).getTime();
    expect(new Date(nextDailyRun('09:30', now)!).getDate()).toBe(9);
    expect(new Date(nextDailyRun('11:30', now)!).getDate()).toBe(8);
  });
});

describe('web search', () => {
  it('parses DuckDuckGo results and unwraps the redirect', () => {
    const html = `
      <div class="result"><h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdoc&amp;rut=1">Example <b>Doc</b></a></h2>
      <a class="result__snippet" href="x">How to &amp; why</a></div>
      <div class="result"><h2><a class="result__a" href="https://other.org/page">Other</a></h2></div>`;
    const hits = parseDuckDuckGo(html);
    expect(hits).toEqual([
      { title: 'Example Doc', url: 'https://example.com/doc', snippet: 'How to & why' },
      { title: 'Other', url: 'https://other.org/page', snippet: '' }
    ]);
    expect(formatHits('q', hits)).toContain('1. Example Doc');
    expect(formatHits('q', [])).toContain('No results');
  });
});

describe('sandbox', () => {
  it('builds bubblewrap arguments for each mode', () => {
    const writable = bubblewrapArguments('workspace-write', '/work', 'bash', ['-c', 'ls']);
    expect(writable.join(' ')).toContain('--bind /work /work');
    expect(writable.slice(-3)).toEqual(['bash', '-c', 'ls']);
    const readOnly = bubblewrapArguments('read-only', '/work', 'bash', ['-c', 'ls']);
    expect(readOnly).not.toContain('--bind');
    expect(readOnly.join(' ')).toContain('--ro-bind / /');
  });
});

describe('language server helpers', () => {
  it('formats symbols, hover and diagnostics', () => {
    expect(symbolLines(root, [{ name: 'A', kind: 5, selectionRange: { start: { line: 2, character: 0 } }, children: [{ name: 'm', kind: 6, selectionRange: { start: { line: 3, character: 2 } } }] }]))
      .toEqual(['class A  line 3', '  method m  line 4']);
    expect(hoverText({ contents: { kind: 'markdown', value: 'const x: number' } })).toBe('const x: number');
    expect(diagnosticLines([{ severity: 1, message: 'bad\nmore', range: { start: { line: 4, character: 1 } }, source: 'ts', code: 2322 }])).toEqual(['error 5:2  bad [ts 2322]']);
  });
});

describe('persistent terminal', () => {
  it('keeps state between sends', async () => {
    const terminals = new TerminalManager();
    try {
      const terminal = terminals.open(root);
      const set = process.platform === 'win32' ? '$env:ARZENO_T = "kept"' : 'export ARZENO_T=kept';
      const show = process.platform === 'win32' ? 'Write-Output "v=$env:ARZENO_T"' : 'echo "v=$ARZENO_T"';
      await terminals.send(terminal.id, set, 4000);
      // A shell can be slow to start when the whole suite is running: ask again rather than guess one wait.
      let output = '';
      for (let attempt = 0; attempt < 4 && !output.includes('v=kept'); attempt++) output += await terminals.send(terminal.id, show, 4000);
      expect(output).toContain('v=kept');
      expect(terminals.close(terminal.id)).toContain('Closed');
    } finally {
      terminals.closeAll();
    }
  }, 20000);
});

describe('goal and schedule tools', () => {
  it('tracks a goal', () => {
    const executor = new ArzenoToolExecutor(root, undefined);
    expect(executor.activeGoal()).toBeUndefined();
    return executor.execute({ id: '1', name: 'goal', parameters: { action: 'set', objective: 'tests green' } }).then(async (set) => {
      expect(set.success).toBe(true);
      expect(executor.activeGoal()).toBe('tests green');
      const bare = await executor.execute({ id: '2', name: 'goal', parameters: { action: 'complete' } });
      expect(bare.success).toBe(false);
      expect(executor.activeGoal()).toBe('tests green');
      await executor.execute({ id: '3', name: 'goal', parameters: { action: 'complete', reason: 'npm test: 12 passed' } });
      expect(executor.activeGoal()).toBeUndefined();
    });
  });
});

describe('headless arguments', () => {
  it('parses the prompt and options', () => {
    expect(parseArguments(['run', 'fix', 'the', 'bug', '--yes', '--mode', 'plan', '--json'])).toMatchObject({ prompt: 'fix the bug', yes: true, mode: 'plan', json: true });
    expect(parseArguments(['--bogus'])).toMatch(/Unknown option/);
    expect(parseArguments(['--cwd'])).toMatch(/needs a value/);
  });
});

// ===== The agent loop with the new behaviour =====

type Step = Partial<ChatCompletionResponse> | ((request: ChatRequest, tools: ToolDefinition[]) => Partial<ChatCompletionResponse>);
function scriptedProvider(steps: Step[]) {
  const calls: ChatRequest[] = [];
  const provider = {
    providerName: 'mock',
    modelId: 'mock-model',
    invokeAsync: vi.fn(async (request: ChatRequest, tools: ToolDefinition[] = []) => {
      calls.push(request);
      const step = steps.shift();
      if (!step) return { content: 'Done.', tool_calls: [], stop_reason: 'stop' };
      const value = typeof step === 'function' ? step(request, tools) : step;
      return { content: '', tool_calls: [], stop_reason: 'stop', ...value } as ChatCompletionResponse;
    }),
    testConnectionAsync: vi.fn(async () => true),
    listModelsAsync: vi.fn(async () => [])
  };
  return { provider, calls };
}
const settings = (overrides: Partial<AppSettings> = {}): AppSettings => ({
  ...DEFAULT_SETTINGS,
  deferRareTools: false,
  activeProviderId: 'p',
  providers: [{ id: 'p', name: 'p', type: 'OpenAICompatible', baseUrl: 'http://localhost', model: 'mock-model', apiKey: '' }],
  maxIterations: 30,
  streamResponses: false,
  autoApproveTools: true,
  ...overrides
});
const call = (id: string, name: string, parameters: Record<string, any>) => ({ content: '', tool_calls: [{ id, name, parameters }], stop_reason: 'tool_calls' });
const quiet = (extra: Record<string, any> = {}) => ({ onAgentMessage: () => {}, onToolLog: () => {}, onToolApprovalNeeded: async () => true, ...extra });
const lastToolResult = (calls: ChatRequest[]) => String([...calls[calls.length - 1].messages].reverse().find((message) => message.role === 'tool')?.content || '');

describe('agent loop', () => {
  it('saves a very long tool result to a file and tells the model where', async () => {
    fs.writeFileSync(path.join(root, 'big.txt'), Array.from({ length: 4000 }, (_, index) => `row ${index} ${'x'.repeat(20)}`).join('\n'));
    const { provider, calls } = scriptedProvider([call('1', 'grep', { pattern: 'row', output_mode: 'content', head_limit: 5000 }), { content: 'ok' }]);
    await new ArzenoAgent(root, settings({ spillThresholdChars: 5000 }), [], [], { provider: provider as any }).run('find rows', quiet());
    const result = lastToolResult(calls);
    expect(result).toContain('Output too long');
    const file = /saved in (\S+\.txt)/.exec(result)?.[1];
    expect(file && fs.existsSync(file)).toBe(true);
  });

  it('lets a PreToolUse hook block a tool call', async () => {
    const hooks = { PreToolUse: [{ matcher: 'write_file', command: 'node -e "process.stderr.write(\'protected\'); process.exit(2)"' }] };
    const { provider, calls } = scriptedProvider([call('1', 'write_file', { file_path: 'a.txt', content: 'x' }), { content: 'ok' }]);
    await new ArzenoAgent(root, settings({ hooks }), [], [], { provider: provider as any }).run('write', quiet());
    expect(lastToolResult(calls)).toContain('blocked this write_file call: protected');
    expect(fs.existsSync(path.join(root, 'a.txt'))).toBe(false);
  });

  it('adds PostToolUse hook output to the result', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'hi');
    const hooks = { PostToolUse: [{ command: 'node -e "process.stdout.write(\'lint: clean\')"' }] };
    const { provider, calls } = scriptedProvider([call('1', 'read_file', { file_path: 'a.txt' }), { content: 'ok' }]);
    await new ArzenoAgent(root, settings({ hooks }), [], [], { provider: provider as any }).run('read', quiet());
    expect(lastToolResult(calls)).toContain('lint: clean');
  });

  it('sends the agent back to work when a Stop hook blocks, at most twice', async () => {
    const hooks = { Stop: [{ command: 'node -e "process.stderr.write(\'tests still fail\'); process.exit(2)"' }] };
    const { provider, calls } = scriptedProvider([{ content: 'done' }, { content: 'done again' }, { content: 'done 3' }, { content: 'never' }]);
    await new ArzenoAgent(root, settings({ hooks }), [], [], { provider: provider as any }).run('go', quiet());
    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls[1].messages)).toContain('tests still fail');
  });

  it('keeps going while a goal is active, until it is completed', async () => {
    const { provider, calls } = scriptedProvider([
      call('1', 'goal', { action: 'set', objective: 'ship it' }),
      { content: 'status report' },
      call('2', 'goal', { action: 'complete', reason: 'build passed' }),
      { content: 'finished' }
    ]);
    const messages: string[] = [];
    await new ArzenoAgent(root, settings(), [], [], { provider: provider as any }).run('do the big thing', quiet({ onAgentMessage: (content: string) => { messages.push(content); } }));
    expect(calls).toHaveLength(4);
    expect(JSON.stringify(calls[2].messages)).toContain('The goal is still active: ship it');
    expect(messages[messages.length - 1]).toBe('finished');
  });

  it('marathon mode sets the goal itself and keeps going until it is completed', async () => {
    const { provider, calls } = scriptedProvider([
      { content: 'status report' },
      call('1', 'goal', { action: 'complete', reason: 'tests: all passed' }),
      { content: 'finished' }
    ]);
    await new ArzenoAgent(root, settings({ marathonMode: true }), [], [], { provider: provider as any }).run('fix the bug', quiet());
    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls[1].messages)).toContain('The goal is still active: fix the bug');
  });

  it('says so when the goal rounds run out without completion', async () => {
    const { provider } = scriptedProvider(Array.from({ length: 10 }, (_, i) => ({ content: `report ${i}` })));
    const messages: string[] = [];
    await new ArzenoAgent(root, settings({ marathonMode: true }), [], [], { provider: provider as any }).run('fix the bug', quiet({ onAgentMessage: (content: string) => { messages.push(content); } }));
    expect(messages[messages.length - 1]).toContain('not marked complete');
  });

  it('does not set a goal on its own outside marathon mode', async () => {
    const { provider, calls } = scriptedProvider([{ content: 'done' }, { content: 'never' }]);
    await new ArzenoAgent(root, settings(), [], [], { provider: provider as any }).run('fix the bug', quiet());
    expect(calls).toHaveLength(1);
  });

  it('stops a tool that does not finish within the timeout', async () => {
    const { provider, calls } = scriptedProvider([call('1', 'mcp_hang', {}), { content: 'ok' }]);
    const never = new Promise<any>(() => { /* a hung server */ });
    const agent = new ArzenoAgent(root, settings({ toolTimeoutSeconds: 1 }), [], [], {
      provider: provider as any,
      additionalTools: [{ name: 'mcp_hang', description: 'hangs', parameters: { type: 'object', properties: {} } }],
      additionalToolExecutor: () => never
    });
    await agent.run('hang', quiet());
    expect(lastToolResult(calls)).toContain('did not finish within 1 seconds');
  }, 15000);

  it('lite mode offers only the shell and a very short prompt', async () => {
    const lite = scriptedProvider([{ content: 'hi' }]);
    await new ArzenoAgent(root, settings(), [], [], { provider: lite.provider as any }).run('hi', quiet(), 'builtin:lite');
    const names = (lite.provider.invokeAsync.mock.calls[0][1] as ToolDefinition[]).map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['run_terminal', 'shell_output', 'kill_shell', 'browser']));
    expect(names).not.toContain('read_file');
    expect(names).not.toContain('task');
    const system = String((lite.calls[0] as any).messages[0].content);
    expect(system.length).toBeLessThan(1500);
    expect(system).toContain('minimal framework');
  });

  it('hides rare built-in tools until tool_search finds them', async () => {
    const first = scriptedProvider([call('1', 'tool_search', { query: 'lsp diagnostics' }), { content: 'ok' }]);
    await new ArzenoAgent(root, settings({ deferRareTools: true }), [], [], { provider: first.provider as any }).run('hi', quiet(), 'agent');
    const before = (first.provider.invokeAsync.mock.calls[0][1] as ToolDefinition[]).map((tool) => tool.name);
    const after = (first.provider.invokeAsync.mock.calls[1][1] as ToolDefinition[]).map((tool) => tool.name);
    expect(before).toContain('tool_search');
    expect(before).not.toContain('lsp');
    expect(after).toContain('lsp');
  });

  it('offers the new tools in agent mode and keeps them out of ask mode', async () => {
    const first = scriptedProvider([{ content: 'hi' }]);
    await new ArzenoAgent(root, settings(), [], [], { provider: first.provider as any }).run('hi', quiet(), 'agent');
    const names = (first.provider.invokeAsync.mock.calls[0][1] as ToolDefinition[]).map((tool) => tool.name);
    for (const name of ['apply_patch', 'web_search', 'terminal', 'worktree', 'lsp', 'goal', 'schedule']) expect(names).toContain(name);
    const ask = scriptedProvider([{ content: 'hi' }]);
    await new ArzenoAgent(root, settings(), [], [], { provider: ask.provider as any }).run('hi', quiet(), 'ask');
    const askNames = (ask.provider.invokeAsync.mock.calls[0][1] as ToolDefinition[]).map((tool) => tool.name);
    expect(askNames).not.toContain('apply_patch');
    expect(askNames).not.toContain('terminal');
  });
});

describe('worktree tool', () => {
  it('creates, lists and removes a worktree inside the project', async () => {
    const { execFileSync } = await import('child_process');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    fs.writeFileSync(path.join(root, 'a.txt'), 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    const executor = new ArzenoToolExecutor(root, undefined);
    const created = await executor.execute({ id: '1', name: 'worktree', parameters: { action: 'create', name: 'try-it' } });
    expect(created.success).toBe(true);
    expect(fs.existsSync(path.join(root, '.arzeno', 'worktrees', 'try-it', 'a.txt'))).toBe(true);
    // The agent can edit inside it with the ordinary file tools.
    expect(executor.readFile('.arzeno/worktrees/try-it/a.txt').success).toBe(true);
    expect((await executor.execute({ id: '2', name: 'worktree', parameters: { action: 'list' } })).output).toContain('try-it');
    expect((await executor.execute({ id: '3', name: 'worktree', parameters: { action: 'create', name: '../evil' } })).success).toBe(false);
    expect((await executor.execute({ id: '4', name: 'worktree', parameters: { action: 'remove', name: 'try-it' } })).success).toBe(true);
    expect(fs.existsSync(path.join(root, '.arzeno', 'worktrees', 'try-it'))).toBe(false);
  }, 30000);
});

describe('sandbox on this system', () => {
  it('refuses to run commands unconfined when a sandbox mode is set but unavailable', async () => {
    const { configureSandbox, sandboxUnavailableReason } = await import('../src/agent/arzeno/Sandbox');
    configureSandbox('workspace-write', root);
    try {
      const reason = sandboxUnavailableReason();
      const result = await new ArzenoToolExecutor(root, undefined).execute({ id: '1', name: 'run_terminal', parameters: { command: 'echo hi' } });
      if (reason) {
        expect(result.success).toBe(false);
        expect(result.error).toBe(reason);
      } else {
        expect(result.success).toBe(true);
      }
    } finally {
      configureSandbox('off', root);
    }
  });
});

describe('deferred MCP tools', () => {
  it('hides deferred tools until tool_search finds them, then lets the model call them', async () => {
    const { provider, calls } = scriptedProvider([
      call('1', 'tool_search', { query: 'github issue' }),
      call('2', 'gh_create_issue', { title: 'x' }),
      { content: 'done' }
    ]);
    const executed: string[] = [];
    const tools: ToolDefinition[] = [
      { name: 'gh_create_issue', description: 'Create a GitHub issue', parameters: { type: 'object', properties: {} }, deferred: true },
      { name: 'db_query', description: 'Run a SQL query', parameters: { type: 'object', properties: {} }, deferred: true },
      { name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }
    ];
    const agent = new ArzenoAgent(root, settings(), [], [], {
      provider: provider as any,
      additionalTools: tools,
      additionalToolExecutor: async (toolCall) => { executed.push(toolCall.name); return { success: true, output: 'created' }; }
    });
    await agent.run('open an issue', quiet({ onToolApprovalNeeded: async () => true }));
    const first = (provider.invokeAsync.mock.calls[0][1] as ToolDefinition[]).map((tool) => tool.name);
    expect(first).toContain('tool_search');
    expect(first).toContain('ping');
    expect(first).not.toContain('gh_create_issue');
    expect(first).not.toContain('db_query');
    const second = (provider.invokeAsync.mock.calls[1][1] as ToolDefinition[]).map((tool) => tool.name);
    expect(second).toContain('gh_create_issue');
    expect(second).not.toContain('db_query');
    expect(executed).toEqual(['gh_create_issue']);
    expect(calls.length).toBe(3);
  });
});

describe('terminal output compaction', () => {
  it('removes colour codes, progress redraws, blank runs and repeated lines from terminal tools only', async () => {
    const { compactToolOutput } = await import('../src/agent/arzeno/OutputCompactor');
    const raw = '\u001b[32mok\u001b[0m   \n10%\r50%\r100%\n\n\n\nwarn\nwarn\nwarn\nwarn\nend';
    expect(compactToolOutput('run_terminal', raw)).toBe('ok\n100%\n\nwarn\n[previous line repeated 3 more times]\nend');
    expect(compactToolOutput('read_file', raw)).toBe(raw);
  });
});

describe('redaction', () => {
  const config = async (overrides: Record<string, boolean> = {}, custom: string[] = []) => {
    const { DEFAULT_REDACTION } = await import('../src/types');
    return { ...DEFAULT_REDACTION, customPatterns: custom, categories: { ...DEFAULT_REDACTION.categories, ...overrides } };
  };

  it('hides keys, tokens and passwords, and puts them back for tools', async () => {
    const { Redactor } = await import('../src/agent/arzeno/Redactor');
    const redactor = new Redactor(await config(), root);
    const key = 'sk-abcdefghijklmnopqrstuvwxyz123456';
    const text = `use ${key} and postgres://admin:hunter2pass@db.local/app and token = "ab12cd34ef56"`;
    const masked = redactor.mask(text, 'your message');
    expect(masked).not.toContain(key);
    expect(masked).not.toContain('hunter2pass');
    expect(masked).not.toContain('ab12cd34ef56');
    expect(masked).toContain('[REDACTED_API_KEYS_1]');
    expect(redactor.mask(text)).toBe(masked);
    expect(redactor.unmask(masked)).toBe(text);
    const notice = redactor.takeNotice()!;
    expect(notice).toMatch(/2 API keys/);
    expect(notice).toMatch(/1 password in a connection string/);
    expect(notice).toMatch(/your message/);
    expect(redactor.takeNotice()).toBeUndefined();
  });

  it('leaves code that only names a secret, and personal data unless asked', async () => {
    const { Redactor } = await import('../src/agent/arzeno/Redactor');
    const off = new Redactor(await config(), root);
    const code = 'password = loadPassword(); token: process.env.TOKEN; mail ana@example.com';
    expect(off.mask(code)).toBe(code);
    const on = new Redactor(await config({ email: true, iban: true, cnp: true, card: true }), root);
    const out = on.mask('ana@example.com RO49AAAA1B31007593840000 1800101221144 4111 1111 1111 1111 1234567890123');
    expect(out).not.toMatch(/ana@example|RO49AAAA|1800101221144|4111/);
    expect(out).toContain('1234567890123');
  });

  it('hides values from .env files and custom entries', async () => {
    fs.writeFileSync(path.join(root, '.env'), 'DB_PASSWORD=correct-horse-battery\nPORT=3000\n');
    const { Redactor } = await import('../src/agent/arzeno/Redactor');
    const redactor = new Redactor(await config({}, ['ClientCorp', '/srv-\\d+/']), root);
    const out = redactor.mask('pw correct-horse-battery for clientcorp on srv-42, port 3000');
    expect(out).not.toMatch(/correct-horse|clientcorp|srv-42/i);
    expect(out).toContain('3000');
  });

  it('masks a request, restores the reply and its tool arguments, and skips local endpoints', async () => {
    const { withRedaction, isLocalEndpoint } = await import('../src/agent/arzeno/Redactor');
    expect(isLocalEndpoint('http://localhost:8080/v1')).toBe(true);
    expect(isLocalEndpoint('http://192.168.1.5:8080/v1')).toBe(true);
    expect(isLocalEndpoint('https://api.openai.com/v1')).toBe(false);
    let seen = '';
    const inner: any = {
      providerName: 'x', modelId: 'm',
      async invokeAsync(request: any) {
        seen = JSON.stringify(request.messages);
        const placeholder = /\[REDACTED_API_KEYS_1\]/.exec(seen)![0];
        return { content: `ok ${placeholder}`, tool_calls: [{ id: '1', name: 'run_terminal', parameters: { command: `curl -H "k: ${placeholder}"` } }], stop_reason: 'stop' };
      },
      testConnectionAsync: async () => true, listModelsAsync: async () => []
    };
    const notices: string[] = [];
    const key = 'sk-abcdefghijklmnopqrstuvwxyz123456';
    const wrapped = withRedaction(inner, undefined, 'https://api.openai.com/v1', root, (message) => notices.push(message));
    const response = await wrapped.invokeAsync({ messages: [{ role: 'user', content: `key ${key}` }] } as any);
    expect(seen).not.toContain(key);
    expect(response.content).toBe(`ok ${key}`);
    expect(response.tool_calls[0].parameters.command).toContain(key);
    expect(notices).toHaveLength(1);
    expect(withRedaction(inner, undefined, 'http://localhost:11434/v1', root, () => undefined)).toBe(inner);
  });
});

describe('redaction of random-looking strings', () => {
  it('hides a long mixed token but not hashes, ids or long names', async () => {
    const { Redactor } = await import('../src/agent/arzeno/Redactor');
    const { DEFAULT_REDACTION } = await import('../src/types');
    const redactor = new Redactor(DEFAULT_REDACTION, root);
    const token = '9ft1KjlhyI3oGY91wkaskhRvGQTvtzXL6HkL2g0COAE66i1BkrzGQ1Jz0TBGKy3R';
    const sha = 'da39a3ee5e6b4b0d3255bfef95601890afd80709';
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const name = 'getUserSubscriptionPaymentMethodConfigurationFactory';
    const out = redactor.mask(`${token} ${sha} ${uuid} ${name} /usr/local/lib/node_modules/some-package-name-here/index.js`);
    expect(out).not.toContain(token);
    expect(out).toContain('[REDACTED_ENTROPY_1]');
    for (const keep of [sha, uuid, name, '/usr/local/lib/node_modules/some-package-name-here/index.js']) expect(out).toContain(keep);
    expect(redactor.maskQuiet(`again ${token}`)).toContain('[REDACTED_ENTROPY_1]');
  });
});

describe('workspace index', () => {
  it('is bounded, skips dependency folders, lists top levels first and yields to the event loop', async () => {
    const { indexWorkspace } = await import('../src/agent/arzeno/WorkspaceIndex');
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'x.js'), '');
    fs.writeFileSync(path.join(root, 'top.txt'), '');
    for (let d = 0; d < 20; d++) {
      const dir = path.join(root, 'src', `d${d}`, 'deep');
      fs.mkdirSync(dir, { recursive: true });
      for (let f = 0; f < 30; f++) fs.writeFileSync(path.join(dir, `f${f}.ts`), '');
    }
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const all = await indexWorkspace(root, { maxEntries: 5000 });
    const limited = await indexWorkspace(root, { maxEntries: 50 });
    clearInterval(timer);
    const relative = all.map((entry) => path.relative(root, entry.path).replace(/\\/g, '/'));
    expect(relative).toContain('top.txt');
    expect(relative.some((item) => item.startsWith('node_modules'))).toBe(false);
    expect(relative.indexOf('top.txt')).toBeLessThan(relative.indexOf('src/d0/deep/f0.ts'));
    expect(all.filter((entry) => entry.kind === 'file')).toHaveLength(601);
    expect(limited).toHaveLength(50);
    expect(ticks).toBeGreaterThan(0);
  });
});

describe('turn snapshots, rare tools and environment scrubbing', () => {
  it('restores files changed and removes files created since a checkpoint', async () => {
    const { TurnSnapshots } = await import('../src/agent/arzeno/TurnSnapshots');
    const fsx = await import('fs');
    const osx = await import('os');
    const pathx = await import('path');
    const root = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'arz-snap-proj-'));
    const data = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'arz-snap-data-'));
    fsx.writeFileSync(pathx.join(root, 'a.txt'), 'one');
    fsx.writeFileSync(pathx.join(root, 'b.txt'), 'keep');
    const snaps = new TurnSnapshots(root, data);
    const id = await snaps.checkpoint('t1');
    expect(id).toMatch(/^[0-9a-f]{40}$/);
    fsx.writeFileSync(pathx.join(root, 'a.txt'), 'two');
    fsx.writeFileSync(pathx.join(root, 'new.txt'), 'x');
    fsx.rmSync(pathx.join(root, 'b.txt'));
    const changes = await snaps.changedSince(id!);
    expect(changes?.remove).toEqual(['new.txt']);
    expect((changes?.restore || []).sort()).toEqual(['a.txt', 'b.txt']);
    expect(await snaps.restore(id!)).toBe(3);
    expect(fsx.readFileSync(pathx.join(root, 'a.txt'), 'utf8')).toBe('one');
    expect(fsx.readFileSync(pathx.join(root, 'b.txt'), 'utf8')).toBe('keep');
    expect(fsx.existsSync(pathx.join(root, 'new.txt'))).toBe(false);
    fsx.rmSync(root, { recursive: true, force: true });
    fsx.rmSync(data, { recursive: true, force: true });
  });

  it('drops secret-looking variables only', async () => {
    const { scrubEnvironment } = await import('../src/agent/arzeno/ShellEnvironment');
    const out = scrubEnvironment({ PATH: '/bin', OPENAI_API_KEY: 'x', GITHUB_TOKEN: 'y', DB_PASSWORD: 'z', SSH_AUTH_SOCK: '/s', HOME: '/h' });
    expect(Object.keys(out).sort()).toEqual(['HOME', 'PATH', 'SSH_AUTH_SOCK']);
  });
});

describe('user shell', () => {
  it('runs commands and keeps its state between them', async () => {
    const { UserShell } = await import('../src/server/UserShell');
    const fsx = await import('fs');
    const osx = await import('os');
    const pathx = await import('path');
    const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'arz-shell-'));
    let out = '';
    const exited = new Promise<void>((resolve) => {
      const shell = new UserShell(dir, (data) => { out += data; }, () => resolve());
      shell.start();
      shell.write('$env:ARZ_T = "kept"; $x = 1\n'.replace('$env:ARZ_T = "kept"; $x = 1', process.platform === 'win32' ? '$global:v = "kept"' : 'v=kept'));
      shell.write(process.platform === 'win32' ? 'Write-Output "got-$global:v"\n' : 'echo got-$v\n');
      shell.write('exit\n');
    });
    await exited;
    expect(out).toContain('got-kept');
    fsx.rmSync(dir, { recursive: true, force: true });
  }, 20000);
});
