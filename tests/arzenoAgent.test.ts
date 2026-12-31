import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import axios from 'axios';
import { ArzenoAgent, approvalScope, countEscapedLines, detectRunawayReasoning, isAnnouncementOnly, parsePartialHeredoc, parsePartialWrite, partStopLinesFor, runawayReasoningLimit } from '../src/agent/arzeno/ArzenoAgent';
import { AgentCallbacks, ToolApprovalMeta } from '../src/agent/AgentEngine';
import { AppSettings, ChatCompletionResponse, ChatRequest, resolveContextWindow, ToolDefinition } from '../src/types';
import { resolveFilePartLines, resolveOutputTokenBudget } from '../src/agent/arzeno/types';
import { estimateTokens } from '../src/utils/TokenCounter';

type Step = Partial<ChatCompletionResponse> | ((request: ChatRequest, tools: ToolDefinition[]) => Partial<ChatCompletionResponse>);

function scriptedProvider(steps: Step[]) {
  const calls: Array<{ request: ChatRequest; tools: ToolDefinition[] }> = [];
  const provider = {
    providerName: 'mock',
    modelId: 'mock-model',
    invokeAsync: vi.fn(async (request: ChatRequest, tools: ToolDefinition[] = []) => {
      calls.push({ request, tools });
      const system = String(request.messages[0]?.content || '');
      if (system.startsWith('You summarize coding-agent conversations')) return { content: 'SUMMARY: user wants alpha renamed.', tool_calls: [], stop_reason: 'stop' };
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

/** The request of a forced final answer: the tools are still sent, the last message says they are disabled. */
const toolsDisabled = (request: ChatRequest) => String(request.messages[request.messages.length - 1]?.content).includes('Tools are disabled for this response');

const baseSettings = (overrides: Partial<AppSettings> = {}): AppSettings => ({
  activeProviderId: 'p',
  providers: [{ id: 'p', name: 'p', type: 'OpenAICompatible', baseUrl: 'http://localhost', model: 'mock-model', apiKey: '' }],
  maxIterations: 30,
  maxContextK: 120,
  contextCompactionThreshold: 0.75,
  autoApplyEdits: false,
  timeoutSeconds: 30,
  streamResponses: false,
  temperature: 0.2,
  repeatPenalty: 1.1,
  reasoning: 'auto',
  autoApproveTools: false,
  mcpServers: [],
  permissionRules: [],
  ...overrides
});

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-engine-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const alpha = 1;\n');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Always use tabs in this repo.');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const callbacks = (overrides: Partial<AgentCallbacks> = {}): AgentCallbacks & { messages: string[]; logs: Array<[string, string]> } => {
  const messages: string[] = [];
  const logs: Array<[string, string]> = [];
  return {
    messages,
    logs,
    onAgentMessage: (content) => { messages.push(content); },
    onToolLog: (tool, content) => { logs.push([tool, content]); },
    ...overrides
  };
};

describe('ArzenoAgent', () => {
  it('asks about a long page inside the conversation on a local server, and on its own on a remote one', async () => {
    const get = vi.spyOn(axios, 'get').mockResolvedValue({ status: 200, headers: { 'content-type': 'text/plain' }, data: `${'unrelated text '.repeat(1500)} version 1.2.3` } as any);
    try {
      for (const local of [true, false]) {
        const { provider, calls } = scriptedProvider([
          { tool_calls: [{ id: 'r1', name: 'read_file', parameters: { file_path: 'src/a.ts' } }, { id: 'w1', name: 'web_fetch', parameters: { url: 'https://docs.example.com/x', prompt: 'Which version?' } }] },
          { content: '<think>looking</think>It says 1.2.3.' },
          { content: 'Done.' }
        ]);
        const settings = baseSettings();
        settings.providers[0].baseUrl = local ? 'http://localhost:8080/v1' : 'https://api.example.com/v1';
        const agent = new ArzenoAgent(root, settings, [], [], { provider: provider as any });
        await agent.run('which version?', callbacks({ onToolApprovalNeeded: async () => true }));
        expect(calls).toHaveLength(3);
        const sent = calls[0].request.messages;
        const question = calls[1].request.messages;
        if (local) {
          expect(question.slice(0, sent.length)).toEqual(sent);
          expect(calls[1].tools).toEqual(calls[0].tools);
          expect(question.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual(['r1', 'w1']);
        } else {
          expect(String(question[0].content)).toMatch(/^You extract information/);
        }
        expect(String(question.at(-1)!.content)).toContain('version 1.2.3');
        const last = JSON.stringify(calls[2].request.messages);
        expect(calls[2].request.messages.slice(0, sent.length)).toEqual(sent);
        expect(last).toContain('It says 1.2.3.');
        expect(last).not.toContain('unrelated text');
      }
    } finally {
      get.mockRestore();
    }
  });

  it('builds the system prompt with env, project instructions and tool policy', async () => {
    const { provider, calls } = scriptedProvider([{ content: 'Hi.' }]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('salut', callbacks());
    const system = String(calls[0].request.messages[0].content);
    expect(system).toContain('You are Arzeno');
    expect(system).toContain('<env>');
    expect(system).toContain(`Working directory: ${root}`);
    expect(system).toContain('Always use tabs in this repo.');
    expect(system).toContain('# Task management');
    const settings = baseSettings();
    const partLines = resolveFilePartLines(resolveOutputTokenBudget(resolveContextWindow(settings).tokens));
    expect(system).toContain(`in parts of at most ~${partLines} lines`);
    expect(calls[0].tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['read_file', 'edit_file', 'glob', 'grep', 'run_terminal', 'todo_write', 'task', 'ask_user']));
  });

  it('sizes the parts of a large file from the output budget', () => {
    expect(resolveFilePartLines(16384)).toBe(650);
    expect(resolveFilePartLines(8192)).toBe(350);
    expect(resolveFilePartLines(2048)).toBe(150);
    expect(resolveFilePartLines(32768)).toBe(1000);
  });

  it('runs read-only calls without prompting, records tool results, and edits after approval', async () => {
    const { provider, calls } = scriptedProvider([
      { content: 'Looking at the code.', tool_calls: [
        { id: 'r1', name: 'read_file', parameters: { file_path: 'src/a.ts' } },
        { id: 'g1', name: 'grep', parameters: { pattern: 'alpha' } }
      ] },
      { tool_calls: [{ id: 'e1', name: 'edit_file', parameters: { file_path: 'src/a.ts', old_string: 'alpha = 1', new_string: 'alpha = 2' } }] },
      { content: 'Updated alpha to 2.' }
    ]);
    const approvals: Array<[string, boolean | undefined]> = [];
    const changes: string[] = [];
    const cb = callbacks({
      onToolApprovalNeeded: async (tool, _params, meta) => { approvals.push([tool, meta?.readOnly]); return true; },
      onFileChange: (change) => { changes.push(change.filePath); }
    });
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('rename alpha value to 2', cb);
    expect(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toContain('alpha = 2');
    expect(approvals).toEqual([['read_file', true], ['grep', true], ['edit_file', false]]);
    expect(changes).toEqual(['src/a.ts']);
    const toolMessages = calls[1].request.messages.filter((message) => message.role === 'tool');
    expect(toolMessages.map((message) => message.tool_call_id)).toEqual(['r1', 'g1']);
    expect(String(toolMessages[0].content)).toContain('1\texport const alpha = 1;');
    expect(cb.messages).toContain('Updated alpha to 2.');
  });

  it('returns a denial to the model instead of executing', async () => {
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 'w1', name: 'write_file', parameters: { file_path: 'x.txt', content: 'x' } }] },
      { content: 'OK, I will not write it.' }
    ]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('write x', callbacks({ onToolApprovalNeeded: async () => false }));
    expect(fs.existsSync(path.join(root, 'x.txt'))).toBe(false);
    const toolMessage = calls[1].request.messages.find((message) => message.role === 'tool');
    expect(String(toolMessage?.content)).toMatch(/denied permission/);
  });

  it('keeps plan mode read-only', async () => {
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 't1', name: 'run_terminal', parameters: { command: 'npm install left-pad' } }] },
      { content: 'Plan: ...' }
    ]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('plan it', callbacks({ onToolApprovalNeeded: async () => true }), 'plan');
    expect(calls[0].tools.map((tool) => tool.name)).not.toContain('edit_file');
    expect(String(calls[0].request.messages[0].content)).toContain('Plan mode is active');
    expect(String(calls[1].request.messages.find((message) => message.role === 'tool')?.content)).toMatch(/not available in plan mode/);
  });

  it('does not duplicate the user prompt already stored by the UI and keeps role alternation on restore', async () => {
    const { provider, calls } = scriptedProvider([{ content: 'Answer.' }]);
    const events = [
      { type: 'message' as const, role: 'user' as const, content: 'first question' },
      { type: 'tool' as const, tool: 'read_file', content: 'FILE_PATH: src/a.ts\nSuccess: ...' },
      { type: 'message' as const, role: 'agent' as const, content: 'first answer' },
      { type: 'message' as const, role: 'user' as const, content: 'second question' }
    ];
    const engine = new ArzenoAgent(root, baseSettings(), [], events, { provider });
    await engine.run('second question\n\n--- Attached file: src/a.ts ---\nexport const alpha = 1;', callbacks());
    const roles = calls[0].request.messages.map((message) => message.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
    expect(String(calls[0].request.messages[1].content)).toContain('Tool activity from this earlier turn');
    expect(String(calls[0].request.messages[3].content)).toContain('--- Attached file');
  });

  it('stops identical repeated calls with a tool error', async () => {
    const same = { id: '', name: 'glob', parameters: { pattern: '*.ts' } };
    const steps = Array.from({ length: 10 }, (_, index) => ({ tool_calls: [{ ...same, id: String(index)}] }));
    const { provider, calls } = scriptedProvider([...steps, { content: 'done' }]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('find ts', callbacks());
    const lastTool = calls[10].request.messages.filter((message) => message.role === 'tool').pop();
    expect(String(lastTool?.content)).toMatch(/This exact glob call was already made 9 times/);
  });

  it('treats a shell command as repeated even when the model rewords its description each time', async () => {
    const shell = (id: string, description: string) => ({ id, name: 'run_terminal', parameters: { command: 'node -e "console.log(41+1)"', description } });
    const { provider, calls } = scriptedProvider([
      { tool_calls: [shell('a', 'print the answer')] },
      { tool_calls: [shell('b', 'show the number again')] },
      { tool_calls: [shell('c', 'check the output once more')] },
      { tool_calls: [shell('d', 'verify the result')] },
      { content: 'done' }
    ]);
    await new ArzenoAgent(root, baseSettings({ autoApproveTools: true }), [], [], { provider }).run('check', callbacks());
    const results = calls[4].request.messages.filter((message) => message.role === 'tool').map((message) => String(message.content));
    expect(results[3]).toMatch(/This exact run_terminal call was already made 3 times/);
  });

  it('stops a shell command repeated with nothing changed in between, but not one rerun after a change', async () => {
    const shell = (id: string) => ({ id, name: 'run_terminal', parameters: { command: 'node -e "console.log(41+1)"', description: 'print' } });
    const { provider, calls } = scriptedProvider([
      { tool_calls: [shell('a')] },
      { tool_calls: [shell('b')] },
      { tool_calls: [shell('c')] },
      { tool_calls: [shell('d')] },
      { content: 'done' }
    ]);
    await new ArzenoAgent(root, baseSettings({ autoApproveTools: true }), [], [], { provider }).run('check', callbacks());
    const results = calls[4].request.messages.filter((message) => message.role === 'tool').map((message) => String(message.content));
    expect(results.slice(0, 3).every((text) => text.includes('42'))).toBe(true);
    expect(results[3]).toMatch(/This exact run_terminal call was already made 3 times/);

    const edited = scriptedProvider([
      { tool_calls: [shell('a')] },
      { tool_calls: [shell('b')] },
      { tool_calls: [shell('c')] },
      { tool_calls: [{ id: 'w', name: 'write_file', parameters: { file_path: 'note.txt', content: 'x\n' } }] },
      { tool_calls: [shell('d')] },
      { content: 'done' }
    ]);
    await new ArzenoAgent(root, baseSettings({ autoApproveTools: true, autoApplyEdits: true }), [], [], { provider: edited.provider }).run('check', callbacks());
    const after = edited.calls[5].request.messages.filter((message) => message.role === 'tool').map((message) => String(message.content));
    expect(after.some((text) => text.includes('This exact'))).toBe(false);
  }, 30000);

  it('lets a call run again when its earlier result was removed from context (no guard deadlock)', async () => {
    fs.mkdirSync(path.join(root, 'many'));
    for (let index = 0; index < 200; index++) fs.writeFileSync(path.join(root, 'many', `generated_file_with_a_long_name_${index}.cs`), '');
    for (let index = 0; index < 9; index++) fs.writeFileSync(path.join(root, `small${index}.txt`), `${'y'.repeat(100)}\n`.repeat(30));
    const globCall = (id: string) => ({ id, name: 'glob', parameters: { pattern: '**/*.cs', path: 'many' } });
    const { provider, calls } = scriptedProvider([
      { tool_calls: [globCall('g1')] },
      { tool_calls: [globCall('g2')] },
      { tool_calls: Array.from({ length: 9 }, (_, index) => ({ id: `r${index}`, name: 'read_file', parameters: { file_path: `small${index}.txt` } })) },
      { tool_calls: [globCall('g3')] },
      { content: 'done' }
    ]);
    const cb = callbacks();
    const engine = new ArzenoAgent(root, baseSettings({ maxContextK: 16, capToolRound: false }), [], [], { provider });
    await engine.run('list cs files', cb);
    const globResults = cb.logs.filter(([tool, content]) => tool === 'glob' && content !== 'Executing...').map(([, content]) => content);
    expect(globResults).toHaveLength(3);
    expect(globResults[2]).toContain('generated_file_with_a_long_name_');
    expect(globResults[2]).not.toMatch(/Repeated call/);
    expect(calls.some((call) => String(call.request.messages[0].content).startsWith('You summarize'))).toBe(true);
  });

  it('repeats the earlier result instead of a bare error when an identical call is still visible', async () => {
    const globCall = (id: string) => ({ id, name: 'glob', parameters: { pattern: '*.ts' } });
    const many = Array.from({ length: 10 }, (_, index) => ({ tool_calls: [globCall(String(index))] }));
    const { provider, calls } = scriptedProvider([...many, { content: 'done' }]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('find ts', callbacks());
    const c = calls[10].request.messages.find((message) => message.tool_call_id === '9');
    expect(String(c?.content)).toMatch(/already made 9 times/);
    expect(String(c?.content)).toContain('src/a.ts');
  });

  it('compacts the conversation with a structured summary when the context is full', async () => {
    const big = `${'x'.repeat(100)}\n`.repeat(400);
    fs.writeFileSync(path.join(root, 'big.txt'), big);
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 'b1', name: 'read_file', parameters: { file_path: 'big.txt' } }] },
      { content: 'Finished after compaction.' }
    ]);
    const engine = new ArzenoAgent(root, baseSettings({ maxContextK: 16, capToolRound: false }), [], [], { provider });
    const thinking: string[] = [];
    const cb = callbacks({ onThinking: (content) => { thinking.push(content); } });
    await engine.run('read big file', cb);
    expect(cb.logs.some(([tool, content]) => tool === 'read_file' && content.includes('xxxx'))).toBe(true);
    expect(String(calls[1].request.messages[0].content)).toMatch(/^You summarize/);
    const summaryCall = calls.find((call) => String(call.request.messages[0].content).startsWith('You summarize'));
    expect(summaryCall).toBeTruthy();
    const finalRequest = calls[calls.length - 1].request.messages;
    expect(String(finalRequest[1].content)).toContain('This session is being continued from a previous conversation');
    expect(String(finalRequest[1].content)).toContain('SUMMARY: user wants alpha renamed.');
    expect(thinking.some((text) => text.startsWith('Conversation compacted'))).toBe(true);
  });

  it('does not accept a summary that was cut off or is only a few words; asks again without reasoning', async () => {
    fs.writeFileSync(path.join(root, 'big.txt'), `${'x'.repeat(100)}\n`.repeat(400));
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 'b1', name: 'read_file', parameters: { file_path: 'big.txt' } }] },
      { content: 'Finished after compaction.' }
    ]);
    const original = provider.invokeAsync;
    const good = `SUMMARY: the user wants big.txt read. ${'Detail line with exact values. '.repeat(30)}`;
    const summaries: ChatRequest[] = [];
    provider.invokeAsync = vi.fn(async (request: ChatRequest, tools: ToolDefinition[] = [], signal?: AbortSignal) => {
      if (String(request.messages[0]?.content).startsWith('You summarize')) {
        summaries.push(request);
        return summaries.length === 1
          ? { content: 'Utilizator (RO):', tool_calls: [], stop_reason: 'length' }
          : { content: good, tool_calls: [], stop_reason: 'stop' };
      }
      return original(request, tools, signal);
    }) as any;
    const engine = new ArzenoAgent(root, baseSettings({ maxContextK: 16, capToolRound: false }), [], [], { provider });
    await engine.run('read big file', callbacks());
    expect(summaries).toHaveLength(2);
    expect(summaries.every((request) => request.reasoning === 'off')).toBe(true);
    expect((summaries[1].max_tokens || 0)).toBeGreaterThan(summaries[0].max_tokens || 0);
    // The prompt tells the model how long to aim for, computed from the limit (well under it).
    const words = summaries.map((request) => Number(/aim for about (\d+) words/.exec(String(request.messages[1].content))?.[1]));
    expect(words[0]).toBeGreaterThan(0);
    expect(words[1]).toBeGreaterThan(words[0]);
    expect(words[0]).toBeLessThan((summaries[0].max_tokens || 0) * 0.5);
    const finalRequest = calls[calls.length - 1].request.messages;
    expect(String(finalRequest[1].content)).toContain('Detail line with exact values.');
    expect(String(finalRequest[1].content)).not.toContain('Utilizator (RO):');
  });

  it('defers the results of one round that do not fit the window, keeping the others whole', async () => {
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(root, `r${i}.txt`), `${'y'.repeat(100)}\n`.repeat(120));
    const reads = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, name: 'read_file', parameters: { file_path: `r${i}.txt` } }));
    const { provider, calls } = scriptedProvider([{ tool_calls: reads }, { content: 'done' }]);
    await new ArzenoAgent(root, baseSettings({ maxContextK: 24 }), [], [], { provider }).run('read all', callbacks());
    // The round is compacted right after it (it filled the window), so look at what the summarizer was given.
    const seen = calls.map((call) => call.request.messages.map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content))).join('\n')).join('\n');
    expect(seen).toContain('Not shown: the results of the calls before this one');
    expect(seen).toContain('120\t');
  });

  it('stops with a report instead of compacting and re-reading forever', async () => {
    for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(root, `big${i}.txt`), `${'x'.repeat(100)}\n`.repeat(400));
    let n = 0;
    const steps: Step[] = Array.from({ length: 60 }, () => (request: ChatRequest, tools: ToolDefinition[]) => {
      if (String(request.messages[0].content).startsWith('You summarize')) return { content: 'SUMMARY: reading big files.' };
      if (toolsDisabled(request)) return { content: 'Report: read some files, ran out of context; narrow the request.' };
      return { tool_calls: [{ id: `r${n}`, name: 'read_file', parameters: { file_path: `big${n++ % 12}.txt` } }] };
    });
    const { provider, calls } = scriptedProvider(steps);
    const cb = callbacks();
    await new ArzenoAgent(root, baseSettings({ maxContextK: 16, capToolRound: false }), [], [], { provider }).run('read everything', cb);
    expect(cb.messages.join('\n')).toContain('Report: read some files');
    expect(calls.filter((call) => String(call.request.messages[0].content).startsWith('You summarize')).length).toBeLessThanOrEqual(3);
    expect(calls.length).toBeLessThan(40);
    // Each further compaction is given 25% more room for its summary.
    const limits = calls.filter((call) => String(call.request.messages[0].content).startsWith('You summarize')).map((call) => call.request.max_tokens || 0);
    expect(limits.length).toBeGreaterThanOrEqual(2);
    expect(limits[1]).toBeGreaterThan(limits[0]);
  });

  it('keeps every user message verbatim through compaction, including the original task and mid-run guidance', async () => {
    fs.writeFileSync(path.join(root, 'big.txt'), `${'x'.repeat(100)}\n`.repeat(400));
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 'b1', name: 'read_file', parameters: { file_path: 'big.txt' } }] },
      { content: 'Continuing with the rename.' }
    ]);
    const events = [
      { type: 'message' as const, role: 'user' as const, content: 'Redenumeste alpha in omega in src/a.ts si pastreaza tab-urile.' },
      { type: 'message' as const, role: 'agent' as const, content: 'Am inceput.' },
      { type: 'message' as const, role: 'user' as const, content: 'continua' }
    ];
    const engine = new ArzenoAgent(root, baseSettings({ maxContextK: 16, capToolRound: false }), [], events, { provider });
    let guided = false;
    await engine.run('continua', callbacks({
      onToolLog: (tool) => { if (tool === 'read_file' && !guided) { guided = true; engine.addGuidance('nu uita de teste'); } }
    }));
    const continuation = String(calls[calls.length - 1].request.messages[1].content);
    expect(continuation).toContain('This session is being continued');
    expect(continuation).toContain('[1. original request]\nRedenumeste alpha in omega in src/a.ts si pastreaza tab-urile.');
    expect(continuation).toContain('[3. message the user sent while you were working]\nnu uita de teste');
    expect(continuation).toContain('[2. CURRENT REQUEST]\ncontinua');
  });

  it('turns an endless repeat loop into a final answer without tools instead of failing', async () => {
    const steps: Step[] = Array.from({ length: 40 }, () => (request: ChatRequest) => toolsDisabled(request)
      ? { content: 'Proiectul este un magazin online (analiza finala).' }
      : { tool_calls: [{ id: '', name: 'read_file', parameters: { file_path: 'missing/NAMES.md' } }] });
    const { provider, calls } = scriptedProvider(steps);
    const cb = callbacks();
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('analizeaza proiectul', cb);
    expect(cb.messages).toContain('Proiectul este un magazin online (analiza finala).');
    expect(toolsDisabled(calls[calls.length - 1].request)).toBe(true);
    expect(calls[calls.length - 1].tools).toEqual(calls[0].tools);
    expect(calls.length).toBeLessThan(15);
    const firstError = calls[1].request.messages.find((message) => message.role === 'tool');
    expect(String(firstError?.content)).toContain('The folder ./ contains:');
  });

  it('answers with a fallback message when the forced final answer is empty', async () => {
    const steps: Step[] = Array.from({ length: 40 }, () => (request: ChatRequest) => toolsDisabled(request)
      ? { content: '' }
      : { tool_calls: [{ id: '', name: 'read_file', parameters: { file_path: 'nope.md' } }] });
    const { provider } = scriptedProvider(steps);
    const cb = callbacks();
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('x', cb);
    expect(cb.messages.some((message) => message.includes('the model got stuck'))).toBe(true);
  });

  it('counts the context in real tokens, as measured from the usage the server reports', async () => {
    fs.writeFileSync(path.join(root, 'big.txt'), `${'word '.repeat(20)}\n`.repeat(200));
    const run = async (scale?: number) => {
      const { provider } = scriptedProvider([
        { tool_calls: [{ id: 'r', name: 'read_file', parameters: { file_path: 'big.txt' } }] },
        (request, tools) => ({
          content: 'done',
          ...(scale ? { metrics: { tokens: 1, durationMs: 1, tokensPerSecond: 1, promptTokens: Math.round((estimateTokens(request.messages) + JSON.stringify(tools).length / 4) * scale) } } : {})
        })
      ]);
      const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
      await engine.run('read it', callbacks());
      const stats = engine.getContextStats();
      return stats.messagesTokens + stats.toolTokens + stats.systemTokens;
    };
    const estimated = await run();
    expect((await run(1.4)) / estimated).toBeCloseTo(1.4, 1);
    // An implausible report is capped.
    expect((await run(5)) / estimated).toBeCloseTo(2, 1);
  });

  it('never rewrites tool results, so the model prefix cache stays valid', async () => {
    fs.writeFileSync(path.join(root, 'one.txt'), `${'1'.repeat(100)}\n`.repeat(60));
    fs.writeFileSync(path.join(root, 'two.txt'), `${'2'.repeat(100)}\n`.repeat(60));
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 'o', name: 'read_file', parameters: { file_path: 'one.txt' } }] },
      { content: 'first done' },
      { tool_calls: [{ id: 't', name: 'read_file', parameters: { file_path: 'two.txt' } }] },
      { content: 'second done' }
    ]);
    const engine = new ArzenoAgent(root, baseSettings({ maxContextK: 14 }), [], [], { provider });
    const thinking: string[] = [];
    await engine.run('read one', callbacks());
    await engine.run('read two', callbacks({ onThinking: (content) => { thinking.push(content); } }));
    const finalMessages = calls[calls.length - 1].request.messages;
    // Rewriting an already-sent tool result invalidates the model's prefix cache, so nothing is ever cleared.
    expect(String(finalMessages.find((message) => message.tool_call_id === 'o')?.content)).not.toContain('[Cleared to save context]');
    expect(String(finalMessages.find((message) => message.tool_call_id === 'o')?.content)).not.toContain('It began:');
    expect(String(finalMessages.find((message) => message.tool_call_id === 't')?.content)).not.toContain('It began:');
    expect(thinking).not.toContain('Cleared tool results from earlier requests to free context.');
  });

  it('stops a re-read loop by asking for an answer with what was gathered', async () => {
    fs.writeFileSync(path.join(root, 'svc.cs'), Array.from({ length: 50 }, (_, index) => `line ${index}`).join('\n'));
    let offset = 1;
    const steps: Step[] = Array.from({ length: 40 }, () => (request: ChatRequest) => toolsDisabled(request)
      ? { content: 'Analiza finala pe baza fisierelor citite.' }
      : { content: 'Am inteles arhitectura completa. Voi verifica rapid restul.', tool_calls: [{ id: '', name: 'read_file', parameters: { file_path: 'svc.cs', offset: offset++, limit: 5 } }] });
    const { provider, calls } = scriptedProvider(steps);
    const cb = callbacks();
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('analizeaza', cb);
    expect(cb.messages).toContain('Analiza finala pe baza fisierelor citite.');
    expect(calls.length).toBeLessThan(15);
  });

  it('does not take reading a big file in separate sections for a re-read loop', async () => {
    fs.writeFileSync(path.join(root, 'game.html'), Array.from({ length: 600 }, (_, index) => `line ${index}`).join('\n'));
    let section = 0;
    const steps: Step[] = [
      ...Array.from({ length: 14 }, () => (request: ChatRequest) => toolsDisabled(request)
        ? { content: 'FORCED' }
        : { tool_calls: [{ id: `s${section}`, name: 'read_file', parameters: { file_path: 'game.html', offset: 1 + 40 * section++, limit: 40 } }] }),
      () => ({ content: 'Read it all.' })
    ];
    const { provider, calls } = scriptedProvider(steps);
    const cb = callbacks();
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('read the whole file', cb);
    expect(cb.messages).toContain('Read it all.');
    expect(cb.messages).not.toContain('FORCED');
    expect(calls.some((call) => toolsDisabled(call.request))).toBe(false);
  });

  it('keeps the forced-answer reminder after a compaction, caps tool calls per response, and retries a non-answer once', async () => {
    fs.writeFileSync(path.join(root, 'big.txt'), `${'b'.repeat(100)}\n`.repeat(400));
    let finalRequests = 0;
    const steps: Step[] = Array.from({ length: 10 }, () => (request: ChatRequest) => {
      if (toolsDisabled(request)) {
        finalRequests++;
        // First forced answer: the model tries to keep exploring (text tool call) and only announces more work.
        return finalRequests === 1
          ? { content: 'Continui analiza. Verific restul.', tool_calls: [{ id: 'x', name: 'read_file', parameters: { file_path: 'a.cs' } }] }
          : { content: 'Analiza finala: proiect .NET + Angular.' };
      }
      return { tool_calls: [
        { id: 'big', name: 'read_file', parameters: { file_path: 'big.txt' } },
        ...Array.from({ length: 19 }, (_, index) => ({ id: `m${index}`, name: 'read_file', parameters: { file_path: `src/Guessed${index}.cs` } }))
      ] };
    });
    const { provider, calls } = scriptedProvider(steps);
    const cb = callbacks();
    const engine = new ArzenoAgent(root, baseSettings({ maxContextK: 16, capToolRound: false }), [], [], { provider });
    await engine.run('analizeaza proiectul', cb);
    const forced = calls.filter((call) => toolsDisabled(call.request) && !String(call.request.messages[0].content).startsWith('You summarize'));
    expect(forced.length).toBe(2);
    for (const call of forced) {
      expect(String(call.request.messages[call.request.messages.length - 1].content)).toContain('Tools are disabled for this response');
    }
    expect(String(forced[0].request.messages[1].content)).toContain('This session is being continued');
    expect(String(forced[0].request.messages[1].content)).toContain('Files already read in this session');
    expect(cb.messages).toContain('Analiza finala: proiect .NET + Angular.');
    // The tool results only reach the model through the compaction transcript here.
    const summarySource = String(calls.find((call) => String(call.request.messages[0].content).startsWith('You summarize'))!.request.messages[1].content);
    expect(summarySource.match(/\[tool result \(read_file\)\]/g)).toHaveLength(20);
    expect(summarySource.match(/Not executed: at most 16 tool calls/g)).toHaveLength(4);
    expect(summarySource.match(/The folder src\/ contains:/g)).toHaveLength(1);
  });

  it('asks for next-prompt suggestions as a continuation of the same prompt, outside the history', async () => {
    const { provider, calls } = scriptedProvider([{ content: 'Renamed alpha.' }, { content: '1. run the tests\n2. commit the change' }, { content: 'Tests pass.' }]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('rename alpha', callbacks());
    expect(await engine.suggestNextPrompts()).toEqual(['run the tests', 'commit the change']);
    const [run, suggestion] = calls;
    expect(suggestion.tools).toEqual(run.tools);
    expect(suggestion.request.messages.slice(0, run.request.messages.length)).toEqual(run.request.messages);
    await engine.run('run the tests', callbacks());
    expect(JSON.stringify(calls[2].request.messages)).not.toContain('commit the change');
  });

  it('suggests nothing after a stopped run', async () => {
    let engine: ArzenoAgent;
    const { provider, calls } = scriptedProvider([() => { engine.stop(); return { content: 'partial' }; }]);
    engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('x', callbacks());
    expect(await engine.suggestNextPrompts()).toEqual([]);
    expect(calls.length).toBe(1);
  });

  it('delegates to an explore sub-agent and returns its report', async () => {
    const { provider } = scriptedProvider([
      { tool_calls: [{ id: 's1', name: 'task', parameters: { description: 'find alpha', prompt: 'Where is alpha defined?', subagent_type: 'explore' } }] },
      (request, tools) => {
        expect(String(request.messages[0].content)).toContain('read-only codebase search sub-agent');
        expect(tools.map((tool) => tool.name)).not.toContain('edit_file');
        return { content: 'alpha is defined in src/a.ts:1' };
      },
      (request) => {
        const toolMessage = request.messages.find((message) => message.role === 'tool');
        expect(String(toolMessage?.content)).toBe('alpha is defined in src/a.ts:1');
        return { content: 'It is in src/a.ts:1.' };
      }
    ]);
    const cb = callbacks();
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('where is alpha?', cb);
    expect(cb.messages).toContain('It is in src/a.ts:1.');
  });

  it('stops relaunching an identical sub-agent task whose report differs each time', async () => {
    const task = { description: 'Check tooling', prompt: 'Run dotnet --info and report.', subagent_type: 'explore' };
    let launches = 0;
    const launch: Step = { tool_calls: [{ id: '', name: 'task', parameters: task }] };
    const report: Step = (request) => {
      expect(String(request.messages[0].content)).toContain('read-only codebase search sub-agent');
      launches++;
      return { content: `I cannot run commands (attempt ${launches}).` };
    };
    const pairs = Array.from({ length: 9 }, () => [launch, report]).flat();
    const finalAnswer = (request: ChatRequest) => toolsDisabled(request)
      ? { content: 'I cannot run commands in this mode.' }
      : { tool_calls: [{ id: '', name: 'task', parameters: task }] };
    const { provider, calls } = scriptedProvider([...pairs, launch, finalAnswer, finalAnswer]);
    const cb = callbacks();
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('verify the environment', cb);
    expect(launches).toBe(9);
    expect(cb.messages).toContain('I cannot run commands in this mode.');
    const blocked = calls.flatMap((call) => call.request.messages).filter((message) => message.role === 'tool' && String(message.content).startsWith('Error: This exact task call'));
    expect(blocked.length).toBeGreaterThan(0);
  });

  it('offers only a read-only task tool in plan mode and no shell hints', async () => {
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 's1', name: 'task', parameters: { description: 'check env', prompt: 'Run dotnet --info.', subagent_type: 'general-purpose' } }] },
      (request, tools) => {
        expect(tools.map((tool) => tool.name)).toEqual(['read_file', 'glob', 'grep', 'list_directory']);
        expect(String(request.messages[0].content)).toContain('You have no shell');
        expect(String(request.messages[0].content)).not.toContain('# Skills');
        return { content: 'I cannot run commands.' };
      },
      { content: 'Plan: ...' }
    ]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('implementeaza tot', callbacks({ onToolApprovalNeeded: async () => true }), 'plan');
    const system = String(calls[0].request.messages[0].content);
    expect(system).toContain('run_terminal is not available');
    expect(system).not.toContain('Shell used by run_terminal');
    const taskTool = calls[0].tools.find((tool) => tool.name === 'task')!;
    expect(taskTool.description).toContain('CANNOT run commands');
    expect(taskTool.parameters.properties.subagent_type).toBeUndefined();
  });

  it('asks the user through onAskUser and tracks todos', async () => {
    const { provider, calls } = scriptedProvider([
      { tool_calls: [
        { id: 'td', name: 'todo_write', parameters: { todos: [{ content: 'Pick a name', activeForm: 'Picking a name', status: 'in_progress' }] } },
        { id: 'q', name: 'ask_user', parameters: { question: 'Which name?', options: [{ label: 'beta (Recommended)' }, { label: 'gamma' }] } }
      ] },
      { content: 'Using gamma.' }
    ]);
    const onAskUser = vi.fn(async () => 'gamma');
    const cb = callbacks({ onAskUser });
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('rename', cb);
    expect(onAskUser).toHaveBeenCalledWith('Which name?', [{ label: 'beta (Recommended)', description: undefined }, { label: 'gamma', description: undefined }], false);
    expect(String(calls[1].request.messages.filter((message) => message.role === 'tool')[1].content)).toContain('gamma');
    expect(engine.getTodos()).toEqual([{ content: 'Pick a name', activeForm: 'Picking a name', status: 'in_progress' }]);
    expect(cb.logs.some(([tool, content]) => tool === 'todo_write' && content.includes('[~] Picking a name'))).toBe(true);
  });

  it('retries transient provider errors with backoff', async () => {
    vi.useFakeTimers();
    try {
      const { provider } = scriptedProvider([{ content: 'Recovered.' }]);
      const original = provider.invokeAsync.getMockImplementation()!;
      provider.invokeAsync.mockImplementationOnce(async () => { throw new Error('HTTP 503 overloaded'); });
      provider.invokeAsync.mockImplementation(original);
      const cb = callbacks();
      const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
      const done = engine.run('hello', cb);
      await vi.runAllTimersAsync();
      await done;
      expect(cb.messages).toContain('Recovered.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('can continue the same conversation with its full transcript', async () => {
    const { provider } = scriptedProvider([{ content: 'one' }]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider, conversationId: 'c1' });
    expect(engine.canContinue('c1', 1)).toBe(false);
    await engine.run('hello', callbacks());
    engine.markConversationLength(2);
    expect(engine.canContinue('c1', 3)).toBe(true);
    expect(engine.canContinue('c1', 4)).toBe(false);
    expect(engine.canContinue('c2', 3)).toBe(false);
  });

  describe('interaction: approvals, plans, sub-agents', () => {
    it('shows the proposed diff and a session scope before an edit is approved, without touching the file', async () => {
      const { provider } = scriptedProvider([
        { tool_calls: [{ id: 'r1', name: 'read_file', parameters: { file_path: 'src/a.ts' } }] },
        { tool_calls: [{ id: 'e1', name: 'edit_file', parameters: { file_path: 'src/a.ts', old_string: 'alpha = 1', new_string: 'alpha = 2' } }] },
        { content: 'Done.' }
      ]);
      let seen: ToolApprovalMeta | undefined;
      let contentDuringApproval = '';
      const cb = callbacks({
        onToolApprovalNeeded: async (tool, _params, meta) => {
          if (tool === 'edit_file') {
            seen = meta;
            contentDuringApproval = fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8');
          }
          return true;
        }
      });
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('set alpha to 2', cb);
      expect(contentDuringApproval).toBe('export const alpha = 1;\n');
      expect(seen?.preview).toEqual({ filePath: 'src/a.ts', oldContent: 'export const alpha = 1;\n', newContent: 'export const alpha = 2;\n', created: false });
      expect(seen?.scopeKey).toBe('edits');
    });

    it('forwards the user\'s instructions when a tool call is denied with feedback', async () => {
      const { provider, calls } = scriptedProvider([
        { tool_calls: [{ id: 'w1', name: 'write_file', parameters: { file_path: 'src/b.ts', content: 'x' } }] },
        { content: 'OK, using src/c.ts instead.' }
      ]);
      const cb = callbacks({
        onToolApprovalNeeded: async (_tool, _params, meta) => { if (meta) meta.feedback = 'Put it in src/c.ts instead'; return false; }
      });
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('create b', cb);
      const toolMessage = calls[1].request.messages.find((message) => message.role === 'tool');
      expect(String(toolMessage?.content)).toContain('Put it in src/c.ts instead');
      expect(String(toolMessage?.content)).toContain('nothing was changed');
      expect(fs.existsSync(path.join(root, 'src', 'b.ts'))).toBe(false);
    });

    it('scopes "allow for this session" by command prefix and never for compound commands or deletions', () => {
      const call = (name: string, parameters: Record<string, unknown>) => ({ id: 'x', name, parameters });
      expect(approvalScope(call('run_terminal', { command: 'npm test -- --watch=false' }))).toEqual({ scopeKey: 'run:npm test', scopeLabel: '`npm test` commands' });
      expect(approvalScope(call('run_terminal', { command: 'npm run build' })).scopeKey).toBe('run:npm run build');
      expect(approvalScope(call('run_terminal', { command: 'dotnet.exe build -c Release' })).scopeKey).toBe('run:dotnet build');
      expect(approvalScope(call('run_terminal', { command: 'npm test && rm -rf dist' }))).toEqual({});
      expect(approvalScope(call('run_terminal', { command: 'node script.js > out.txt' }))).toEqual({});
      expect(approvalScope(call('delete_file', { file_path: 'a.ts' }))).toEqual({});
      expect(approvalScope(call('web_fetch', { url: 'https://docs.example.com/a' })).scopeKey).toBe('fetch:docs.example.com');
    });

    it('offers exit_plan_mode in plan mode and switches to agent mode when the plan is approved', async () => {
      const plan = '1. Change alpha to 2 in src/a.ts';
      const { provider, calls } = scriptedProvider([
        (_request, tools) => {
          expect(tools.map((tool) => tool.name)).toContain('exit_plan_mode');
          expect(tools.map((tool) => tool.name)).not.toContain('edit_file');
          return { tool_calls: [{ id: 'p1', name: 'exit_plan_mode', parameters: { plan } }] };
        },
        (_request, tools) => {
          expect(tools.map((tool) => tool.name)).toContain('edit_file');
          expect(tools.map((tool) => tool.name)).not.toContain('exit_plan_mode');
          return { tool_calls: [{ id: 'r1', name: 'read_file', parameters: { file_path: 'src/a.ts' } }] };
        },
        { tool_calls: [{ id: 'e1', name: 'edit_file', parameters: { file_path: 'src/a.ts', old_string: 'alpha = 1', new_string: 'alpha = 2' } }] },
        { content: 'Implemented.' }
      ]);
      const plans: string[] = [];
      const modes: string[] = [];
      const cb = callbacks({
        onPlanApproval: async (value) => { plans.push(value); return { approved: true }; },
        onModeChange: (mode) => { modes.push(mode); },
        onToolApprovalNeeded: async () => true
      });
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('plan then do it', cb, 'plan');
      expect(plans).toEqual([plan]);
      expect(modes).toEqual(['agent']);
      expect(String(calls[0].request.messages[0].content)).toContain('call exit_plan_mode');
      expect(String(calls[1].request.messages[0].content)).not.toContain('# Plan mode');
      expect(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toContain('alpha = 2');
    });

    it('ends the turn when the plan is rejected without feedback, and revises it when feedback is given', async () => {
      const exit = { tool_calls: [{ id: '', name: 'exit_plan_mode', parameters: { plan: 'Plan A' } }] };
      const first = scriptedProvider([exit, { content: 'should not be requested' }]);
      await new ArzenoAgent(root, baseSettings(), [], [], { provider: first.provider })
        .run('plan', callbacks({ onPlanApproval: async () => ({ approved: false }) }), 'plan');
      expect(first.calls.length).toBe(1);

      const second = scriptedProvider([exit, { content: 'Revised: Plan B.' }]);
      await new ArzenoAgent(root, baseSettings(), [], [], { provider: second.provider })
        .run('plan', callbacks({ onPlanApproval: async () => ({ approved: false, feedback: 'Use plan B' }) }), 'plan');
      const toolMessage = second.calls[1].request.messages.find((message) => message.role === 'tool');
      expect(String(toolMessage?.content)).toContain('Use plan B');
      expect(second.calls[1].tools.map((tool) => tool.name)).toContain('exit_plan_mode');
    });

    it('does not offer exit_plan_mode when the host cannot show a plan approval', async () => {
      const { provider, calls } = scriptedProvider([{ content: 'Plan: ...' }]);
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('plan', callbacks(), 'plan');
      expect(calls[0].tools.map((tool) => tool.name)).not.toContain('exit_plan_mode');
    });

    it('runs independent explore sub-agents in parallel and labels their logs for grouping', async () => {
      let active = 0;
      let peak = 0;
      const subagentStep = async (label: string) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 30));
        active--;
        return { content: `Report ${label}`, tool_calls: [], stop_reason: 'stop' } as ChatCompletionResponse;
      };
      const parentSteps: Array<Partial<ChatCompletionResponse>> = [
        { tool_calls: [
          { id: 't1', name: 'task', parameters: { description: 'find alpha', prompt: 'Where is alpha?', subagent_type: 'explore' } },
          { id: 't2', name: 'task', parameters: { description: 'find beta', prompt: 'Where is beta?', subagent_type: 'explore' } }
        ] },
        { content: 'Both found.' }
      ];
      const provider = {
        providerName: 'mock',
        modelId: 'mock-model',
        invokeAsync: vi.fn(async (request: ChatRequest) => {
          const system = String(request.messages[0]?.content || '');
          if (system.includes('read-only codebase search sub-agent')) return subagentStep(String(request.messages[1]?.content || ''));
          return { content: '', tool_calls: [], stop_reason: 'stop', ...(parentSteps.shift() || { content: 'Done.' }) } as ChatCompletionResponse;
        }),
        testConnectionAsync: vi.fn(async () => true),
        listModelsAsync: vi.fn(async () => [])
      };
      const cb = callbacks();
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('find both', cb);
      expect(peak).toBe(2);
      expect(cb.logs).toEqual(expect.arrayContaining([
        ['task', '[sub-agent: find alpha] Started (explore)'],
        ['task', '[sub-agent: find beta] Started (explore)'],
        ['task', 'find alpha\n\nReport Where is alpha?'],
        ['task', 'find beta\n\nReport Where is beta?']
      ]));
      expect(cb.messages).toContain('Both found.');
    });

    it('runs explore sub-agents one at a time when the server has a single slot (llama.cpp -np 1)', async () => {
      let active = 0;
      let peak = 0;
      const parentSteps: Array<Partial<ChatCompletionResponse>> = [
        { tool_calls: [
          { id: 't1', name: 'task', parameters: { description: 'find alpha', prompt: 'Where is alpha?', subagent_type: 'explore' } },
          { id: 't2', name: 'task', parameters: { description: 'find beta', prompt: 'Where is beta?', subagent_type: 'explore' } }
        ] },
        { content: 'Both found.' }
      ];
      const provider = {
        providerName: 'mock',
        modelId: 'mock-model',
        parallelSlots: vi.fn(async () => 1),
        invokeAsync: vi.fn(async (request: ChatRequest) => {
          const system = String(request.messages[0]?.content || '');
          if (!system.includes('read-only codebase search sub-agent')) return { content: '', tool_calls: [], stop_reason: 'stop', ...(parentSteps.shift() || { content: 'Done.' }) } as ChatCompletionResponse;
          active++;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 30));
          active--;
          return { content: 'Report', tool_calls: [], stop_reason: 'stop' } as ChatCompletionResponse;
        }),
        testConnectionAsync: vi.fn(async () => true),
        listModelsAsync: vi.fn(async () => [])
      };
      const cb = callbacks();
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('find both', cb);
      expect(peak).toBe(1);
      expect(cb.messages).toContain('Both found.');
    });

    it('makes an explore sub-agent report when its context fills up instead of compacting and reading again', async () => {
      fs.writeFileSync(path.join(root, 'big.ts'), `${'export const filler = "0123456789";\n'.repeat(1400)}`);
      const subagentRequests: ChatRequest[] = [];
      let parentStep = 0;
      const provider = {
        providerName: 'mock',
        modelId: 'mock-model',
        invokeAsync: vi.fn(async (request: ChatRequest, tools: ToolDefinition[] = []) => {
          const system = String(request.messages[0]?.content || '');
          if (system.startsWith('You summarize coding-agent conversations')) throw new Error('an explore sub-agent must not be compacted');
          if (!system.includes('read-only codebase search sub-agent')) {
            parentStep++;
            return (parentStep === 1
              ? { content: '', tool_calls: [{ id: 't1', name: 'task', parameters: { description: 'read big', prompt: 'Read big.ts', subagent_type: 'explore' } }], stop_reason: 'stop' }
              : { content: 'Done.', tool_calls: [], stop_reason: 'stop' }) as ChatCompletionResponse;
          }
          subagentRequests.push(request);
          if (toolsDisabled(request)) return { content: 'Report from what I read.', tool_calls: [], stop_reason: 'stop' } as ChatCompletionResponse;
          const read = subagentRequests.length;
          return { content: '', tool_calls: [{ id: `r${read}`, name: 'read_file', parameters: { file_path: 'big.ts', offset: read * 300, limit: 300 } }], stop_reason: 'stop' } as ChatCompletionResponse;
        }),
        testConnectionAsync: vi.fn(async () => true),
        listModelsAsync: vi.fn(async () => [])
      };
      const cb = callbacks();
      await new ArzenoAgent(root, baseSettings({ maxContextK: 16, capToolRound: false }), [], [], { provider }).run('read it', cb);
      const last = subagentRequests[subagentRequests.length - 1];
      expect(JSON.stringify(last.messages)).toContain('Your context window is nearly full.');
      expect(subagentRequests.length).toBeLessThan(30);
      expect(cb.logs.some(([tool, content]) => tool === 'task' && content.includes('Report from what I read.'))).toBe(true);
    });
  });

  describe('mode and transcript guards', () => {
    it('refuses tools that are not offered in the current mode, even read-only ones', async () => {
      const { provider, calls } = scriptedProvider([
        { tool_calls: [{ id: 'x1', name: 'run_terminal', parameters: { command: 'git status' } }] },
        { content: 'Here is the plan.' }
      ]);
      const approvals: string[] = [];
      const cb = callbacks({ onToolApprovalNeeded: async (tool) => { approvals.push(tool); return true; } });
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('plan it', cb, 'plan');
      const toolMessage = calls[1].request.messages.find((message) => message.role === 'tool');
      expect(String(toolMessage?.content)).toContain('not available in plan mode');
      expect(approvals).toEqual([]);
    });

    it('never sends two user messages in a row after an empty response', async () => {
      const { provider, calls } = scriptedProvider([{ content: '' }, { content: 'Answer.' }]);
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('question', callbacks());
      const roles = calls[1].request.messages.map((message) => message.role);
      expect(roles).toEqual(['system', 'user']);
      expect(String(calls[1].request.messages[1].content)).toContain('Your last response was empty');
    });
  });

  describe('history restore and context panel', () => {
    const userEvent = (content: string) => ({ type: 'message' as const, role: 'user' as const, content });
    const sentRoles = (calls: Array<{ request: ChatRequest }>) => calls[0].request.messages.map((message) => `${message.role}:${String(message.content).split('\n')[0]}`);

    it('sends a retried prompt once, even when an earlier attempt got no answer', async () => {
      const { provider, calls } = scriptedProvider([{ content: 'Done.' }]);
      // The earlier attempt was saved twice (old behaviour); the new run sends the same prompt again.
      const engine = new ArzenoAgent(root, baseSettings(), [], [userEvent('find anomalies'), userEvent('find anomalies')], { provider });
      await engine.run('find anomalies', callbacks());
      expect(sentRoles(calls).map((line) => line.split(':')[0])).toEqual(['system', 'user']);
      expect(sentRoles(calls)[1]).toBe('user:find anomalies');
    });

    it('keeps an earlier unanswered request and marks that it got no answer', async () => {
      const { provider, calls } = scriptedProvider([{ content: 'Done.' }]);
      const engine = new ArzenoAgent(root, baseSettings(), [], [userEvent('first question')], { provider });
      await engine.run('second question', callbacks());
      expect(sentRoles(calls).slice(1)).toEqual(['user:first question', 'assistant:(The previous request ended before an answer was given.)', 'user:second question']);
    });

    it('counts the system prompt and tool definitions and shows them in the snapshot before the first request', () => {
      const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider: scriptedProvider([]).provider });
      const stats = engine.getContextStats();
      expect(stats.systemTokens).toBeGreaterThan(1000);
      const snapshot = engine.getContextSnapshot();
      expect(snapshot.startsWith('===== SYSTEM PROMPT (~')).toBe(true);
      expect(snapshot).toMatch(/===== TOOLS \(\d+ definitions, ~\d+ tokens\) =====\nread_file, write_file/);
    });

    it('shows the reply being generated while the model is still answering', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const provider = {
        providerName: 'mock',
        modelId: 'mock-model',
        invokeAsync: vi.fn(async () => ({ content: 'unused', tool_calls: [], stop_reason: 'stop' })),
        invokeStreamAsync: vi.fn(async (_request: ChatRequest, _tools: ToolDefinition[], onChunk: (content: string) => void) => {
          onChunk('Partial answer so far');
          await gate;
          return { content: 'Partial answer so far, finished.', tool_calls: [], stop_reason: 'stop' } as ChatCompletionResponse;
        }),
        testConnectionAsync: vi.fn(async () => true),
        listModelsAsync: vi.fn(async () => [])
      };
      const engine = new ArzenoAgent(root, baseSettings({ streamResponses: true }), [], [], { provider });
      const running = engine.run('explain', callbacks());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(engine.getContextSnapshot()).toMatch(/===== ASSISTANT \(generating, \d+s\) =====\nPartial answer so far$/);
      release();
      await running;
      expect(engine.getContextSnapshot()).not.toContain('(generating');
    });
  });

  describe('replies that only announce the next step', () => {
    it('recognises announcements in Romanian and English, but not answers or questions', () => {
      for (const text of [
        'Voi explora structura proiectului pentru a înțelege ce conține.',
        'O să verific mai întâi fișierul de configurare.',
        'Let me look at the structure.',
        "I'll run the tests now.",
        'Found the service. Next, I will read its tests.'
      ]) expect(isAnnouncementOnly(text), text).toBe(true);
      for (const text of [
        'Am adăugat filtrul și testele trec.',
        'Done.',
        'Vrei să continui cu varianta A?',
        'Let me know if you want me to continue?',
        '## Anomalii găsite\n1. a\n2. b\n3. c\n4. d\n5. e\n6. f\n7. g'
      ]) expect(isAnnouncementOnly(text), text).toBe(false);
    });

    it('reminds the model to call the tool it announced, then continues normally', async () => {
      const { provider, calls } = scriptedProvider([
        { content: 'Voi explora structura proiectului pentru a înțelege ce conține.' },
        { tool_calls: [{ id: 'l1', name: 'list_directory', parameters: { path: '.' } }] },
        { content: 'Proiectul conține src/a.ts.' }
      ]);
      const cb = callbacks();
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('analizează proiectul', cb);
      expect(calls.length).toBe(3);
      expect(String(calls[1].request.messages[calls[1].request.messages.length - 1].content)).toContain('did not call any tool');
      expect(cb.logs.some(([tool]) => tool === 'list_directory')).toBe(true);
      expect(cb.messages[cb.messages.length - 1]).toBe('Proiectul conține src/a.ts.');
    });

    it('stops with an explanation when the model keeps announcing without calling tools', async () => {
      const announce = { content: 'Let me look at the structure.' };
      const { provider, calls } = scriptedProvider([announce, announce, announce, { content: 'unused' }]);
      const cb = callbacks();
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('analyze', cb);
      expect(calls.length).toBe(3);
      expect(cb.messages[cb.messages.length - 1]).toContain('did not call any tool, even after 2 reminders');
      expect(cb.messages[cb.messages.length - 1]).toContain('may not support tool calling');
    });

    it('says when the server reports a prompt smaller than the tool definitions', async () => {
      const metrics = { tokens: 20, durationMs: 100, tokensPerSecond: 200, promptTokens: 1400 };
      const announce = { content: 'Let me look at the structure.', metrics };
      const { provider } = scriptedProvider([announce, announce, announce]);
      const thoughts: string[] = [];
      const cb = callbacks({ onThinking: (text) => { thoughts.push(text); } });
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('analyze', cb);
      expect(thoughts.filter((text) => text.includes('probably not passing the tools')).length).toBe(1);
      expect(cb.messages[cb.messages.length - 1]).toContain('most likely not passing the tools');
    });

    it('does not suspect the server when the prompt size was only estimated', async () => {
      const metrics = { tokens: 20, durationMs: 100, tokensPerSecond: 200, promptTokens: 1400, promptTokensEstimated: true };
      const { provider } = scriptedProvider([{ content: 'Gata.', metrics }]);
      const thoughts: string[] = [];
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('salut', callbacks({ onThinking: (text) => { thoughts.push(text); } }));
      expect(thoughts.some((text) => text.includes('not passing the tools'))).toBe(false);
    });
  });

  describe('ask mode and prompt consistency', () => {
    it('gives ask mode the read-only tools and a prompt that never mentions tools it lacks', async () => {
      const { provider, calls } = scriptedProvider([{ content: 'Răspuns.' }]);
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('ce face proiectul?', callbacks(), 'ask');
      expect(calls[0].tools.map((tool) => tool.name).sort()).toEqual(['glob', 'grep', 'list_directory', 'read_file']);
      const system = String(calls[0].request.messages[0].content);
      expect(system).toContain('# Ask mode');
      for (const missing of ['edit_file', 'write_file', 'todo_write', 'run_terminal', '# Git safety']) expect(system, missing).not.toContain(missing);
      expect(system).toContain('never write a tool call as text');
    });

    it('refuses edits in ask mode even if the model tries them', async () => {
      const { provider, calls } = scriptedProvider([
        { tool_calls: [{ id: 'w1', name: 'write_file', parameters: { file_path: 'src/new.ts', content: 'x' } }] },
        { content: 'Nu pot modifica în modul Ask.' }
      ]);
      await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('scrie un fișier', callbacks({ onToolApprovalNeeded: async () => true }), 'ask');
      const toolMessage = calls[1].request.messages.find((message) => message.role === 'tool');
      expect(String(toolMessage?.content)).toContain('not available in ask mode');
      expect(fs.existsSync(path.join(root, 'src', 'new.ts'))).toBe(false);
    });
  });
});

describe('other open projects', () => {
  let other: string;
  beforeEach(() => {
    other = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-other-'));
    fs.writeFileSync(path.join(other, 'shared.ts'), 'export const SHARED_SECRET_NAME = 42;\n');
  });
  afterEach(() => fs.rmSync(other, { recursive: true, force: true }));

  const otherProjects = () => [{ name: 'shared-lib', path: other }];

  it('reads another project only after the user approves it, and lists it in the prompt', async () => {
    const target = path.join(other, 'shared.ts');
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 'r1', name: 'read_file', parameters: { file_path: target } }] },
      { content: 'Read it.' }
    ]);
    const approvals: Array<ToolApprovalMeta | undefined> = [];
    const engine = new ArzenoAgent(root, baseSettings({ autoApproveTools: true }), [], [], { provider, otherProjects });
    await engine.run('look at the shared lib', callbacks({ onToolApprovalNeeded: async (_tool, _parameters, meta) => { approvals.push(meta); return true; } }));
    expect(String(calls[0].request.messages[0].content)).toContain(`Other open projects`);
    expect(approvals[0]).toMatchObject({ crossProject: true, scopeKey: `project:${other}` });
    const toolMessage = calls[1].request.messages.find((message) => message.role === 'tool');
    expect(String(toolMessage?.content)).toContain('SHARED_SECRET_NAME');
  });

  it('does not read it when the user refuses, and never writes there', async () => {
    const target = path.join(other, 'shared.ts');
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 'r1', name: 'read_file', parameters: { file_path: target } }] },
      { tool_calls: [{ id: 'w1', name: 'write_file', parameters: { file_path: path.join(other, 'new.ts'), content: 'x' } }] },
      { content: 'Stopped.' }
    ]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider, otherProjects });
    await engine.run('change the shared lib', callbacks({ onToolApprovalNeeded: async (_tool, _parameters, meta) => !meta?.crossProject }));
    const results = calls[2].request.messages.filter((message) => message.role === 'tool').map((message) => String(message.content));
    expect(results[0]).toContain('did not allow reading project shared-lib');
    expect(results[0]).not.toContain('SHARED_SECRET_NAME');
    expect(results[1]).toContain('did not allow this change outside the project');
    expect(fs.existsSync(path.join(other, 'new.ts'))).toBe(false);
  });
});

describe('paths outside the workspace', () => {
  let outside: string;
  beforeEach(() => {
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-outside-'));
    fs.mkdirSync(path.join(outside, 'docs'));
    fs.writeFileSync(path.join(outside, 'docs', 'notes.md'), 'OUTSIDE_NOTES\n');
    fs.writeFileSync(path.join(outside, 'docs', 'more.md'), 'MORE_NOTES\n');
  });
  afterEach(() => fs.rmSync(outside, { recursive: true, force: true }));

  it('reads a folder outside the project once the user allows it, then without asking again', async () => {
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 'r1', name: 'read_file', parameters: { file_path: path.join(outside, 'docs', 'notes.md') } }] },
      { tool_calls: [{ id: 'r2', name: 'read_file', parameters: { file_path: path.join(outside, 'docs', 'more.md') } }] },
      { content: 'Read both.' }
    ]);
    const asked: Array<ToolApprovalMeta | undefined> = [];
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('read my notes outside the project', callbacks({ onToolApprovalNeeded: async (_tool, _parameters, meta) => { asked.push(meta); return true; } }));
    const results = calls[2].request.messages.filter((message) => message.role === 'tool').map((message) => String(message.content));
    expect(results[0]).toContain('OUTSIDE_NOTES');
    expect(results[1]).toContain('MORE_NOTES');
    const outsideAsks = asked.filter((meta) => meta?.crossProject);
    expect(outsideAsks).toHaveLength(1);
    expect(outsideAsks[0]?.description).toContain(path.join(outside, 'docs'));
  });

  it('does not read outside the project when the user says no', async () => {
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 'r1', name: 'read_file', parameters: { file_path: path.join(outside, 'docs', 'notes.md') } }] },
      { content: 'Ok.' }
    ]);
    const engine = new ArzenoAgent(root, baseSettings({ autoApproveTools: true }), [], [], { provider });
    await engine.run('read it', callbacks({ onToolApprovalNeeded: async (_tool, _parameters, meta) => !meta?.crossProject }));
    const result = String(calls[1].request.messages.find((message) => message.role === 'tool')?.content);
    expect(result).toContain('did not allow reading outside the project');
    expect(result).not.toContain('OUTSIDE_NOTES');
  });

  it('asks before every change outside the project, with the diff, and writes only when allowed', async () => {
    const target = path.join(outside, 'docs', 'new.md');
    const { provider } = scriptedProvider([
      { tool_calls: [{ id: 'w1', name: 'write_file', parameters: { file_path: target, content: 'first' } }] },
      { tool_calls: [{ id: 'w2', name: 'write_file', parameters: { file_path: path.join(outside, 'docs', 'second.md'), content: 'second' } }] },
      { content: 'Done.' }
    ]);
    const asked: Array<ToolApprovalMeta | undefined> = [];
    let answer = true;
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('write notes outside', callbacks({ onToolApprovalNeeded: async (_tool, _parameters, meta) => {
      asked.push(meta);
      const result = answer;
      answer = false;
      return result;
    } }));
    expect(asked.filter((meta) => meta?.crossProject)).toHaveLength(2);
    expect(asked[0]?.preview).toMatchObject({ newContent: 'first', created: true });
    expect(fs.readFileSync(target, 'utf8')).toBe('first');
    expect(fs.existsSync(path.join(outside, 'docs', 'second.md'))).toBe(false);
  });
});

describe('the browser tool and the repeated-call guard', () => {
  it('runs the same screenshot again every time: the page changes, the description does not', async () => {
    const browserCalls: number[] = [];
    const shot = { id: 'x', name: 'browser', parameters: { action: 'screenshot' } };
    const { provider } = scriptedProvider([
      { tool_calls: [{ ...shot, id: 'b1' }] }, { tool_calls: [{ ...shot, id: 'b2' }] }, { tool_calls: [{ ...shot, id: 'b3' }] }, { tool_calls: [{ ...shot, id: 'b4' }] },
      { content: 'Pagina e verificată.' }
    ]);
    const engine = new ArzenoAgent(root, baseSettings({ autoApproveTools: true }), [], [], { provider });
    // browser is a built-in tool: stand in for the real one, which would need Chrome.
    (engine as any).executor.execute = async () => { browserCalls.push(Date.now()); return { success: true, output: 'Screenshot of the visible page — Same title (1280×800 px)' }; };
    const cb = callbacks();
    await engine.run('verifică pagina în browser', cb);
    expect(browserCalls.length).toBe(4);
    expect(cb.logs.some(([, content]) => content.includes('Repeated call'))).toBe(false);
  });
});

describe('the Stop button', () => {
  it('shows nothing of a reply that arrives after Stop (the server was still reading the context)', async () => {
    const provider = {
      providerName: 'mock',
      modelId: 'mock-model',
      // Ignores the abort signal and answers late, like a server that finishes reading a long context first.
      invokeAsync: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { content: 'late answer', tool_calls: [{ id: 'w1', name: 'write_file', parameters: { file_path: 'late.txt', content: 'x' } }], stop_reason: 'stop' };
      }),
      testConnectionAsync: vi.fn(async () => true),
      listModelsAsync: vi.fn(async () => [])
    };
    const cb = callbacks();
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider: provider as any, conversationId: 'c1' });
    const running = engine.run('citește tot', cb);
    await new Promise((resolve) => setTimeout(resolve, 50));
    engine.stopEverything();
    await running;
    expect(cb.messages).toEqual(['Stopped by user.']);
    expect(cb.logs.some(([tool]) => tool === 'write_file')).toBe(false);
    expect(fs.existsSync(path.join(root, 'late.txt'))).toBe(false);
  });

  it('does not wait for a sub-agent stuck in a long step', async () => {
    let calls = 0;
    const provider = {
      providerName: 'mock',
      modelId: 'mock-model',
      invokeAsync: vi.fn(async () => {
        calls++;
        // The parent launches a sub-agent; the sub-agent's model call takes far longer than the test.
        if (calls === 1) return { content: '', tool_calls: [{ id: 's1', name: 'task', parameters: { description: 'slow', prompt: 'Take your time.', subagent_type: 'explore' } }], stop_reason: 'stop' };
        await new Promise((resolve) => setTimeout(resolve, 4000));
        return { content: 'late report', tool_calls: [], stop_reason: 'stop' };
      }),
      testConnectionAsync: vi.fn(async () => true),
      listModelsAsync: vi.fn(async () => [])
    };
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider: provider as any, conversationId: 'c1' });
    const running = engine.run('look around', callbacks());
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    engine.stopEverything();
    await running;
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('replies cut off at the output limit', () => {
  const lastText = (request: ChatRequest) => {
    const last = request.messages[request.messages.length - 1];
    return Array.isArray(last.content) ? last.content.map((part) => part.text || '').join('\n') : String(last.content);
  };

  it('does not run a tool call whose arguments were cut off, and asks for the file in parts', async () => {
    const { provider, calls } = scriptedProvider([
      { stop_reason: 'length', tool_calls: [{ id: 'w1', name: 'write_file', parameters: {}, invalidArguments: true }] },
      { content: 'Am scris fișierul pe bucăți.' }
    ]);
    const cb = callbacks();
    await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('scrie index.html', cb);
    expect(calls.length).toBe(2);
    expect(cb.logs.some(([tool]) => tool === 'write_file')).toBe(false);
    const note = lastText(calls[1].request);
    expect(note).toContain('cut off at the output limit');
    expect(note).toContain('NOT executed');
    expect(note).toContain('append: true');
    expect(cb.messages[cb.messages.length - 1]).toBe('Am scris fișierul pe bucăți.');
  });

  it('asks again without reasoning when the whole limit went to thinking', async () => {
    const { provider, calls } = scriptedProvider([
      { stop_reason: 'length', content: '', reasoning: 'x'.repeat(40000) },
      { content: 'Gata.' }
    ]);
    const cb = callbacks();
    await new ArzenoAgent(root, baseSettings({ reasoning: 'medium' }), [], [], { provider }).run('fă jocul', cb);
    expect(calls[0].request.reasoning).toBe('medium');
    expect(calls[1].request.reasoning).toBe('off');
    expect(lastText(calls[1].request)).toContain('spent it all on reasoning');
    expect(cb.messages[cb.messages.length - 1]).toBe('Gata.');
  });

  it('runs the complete calls of a cut-off reply and still sends the note', async () => {
    const { provider, calls } = scriptedProvider([
      { stop_reason: 'length', tool_calls: [
        { id: 'r1', name: 'read_file', parameters: { file_path: 'src/a.ts' } },
        { id: 'w1', name: 'write_file', parameters: {}, invalidArguments: true }
      ] },
      { content: 'Done.' }
    ]);
    const cb = callbacks();
    await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('read and write', cb);
    expect(cb.logs.some(([tool]) => tool === 'read_file')).toBe(true);
    expect(cb.logs.some(([tool]) => tool === 'write_file')).toBe(false);
    const all = calls[1].request.messages.map((message) => typeof message.content === 'string' ? message.content : '').join('\n');
    expect(all).toContain('The write_file call you were writing was incomplete');
  });

  it('stops with an explanation after repeated cut-offs instead of ending silently', async () => {
    const cut = { stop_reason: 'length', content: '' };
    const { provider, calls } = scriptedProvider([cut, cut, cut, cut, { content: 'unused' }]);
    const cb = callbacks();
    await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('fă jocul', cb);
    expect(calls.length).toBe(4);
    expect(cb.messages[cb.messages.length - 1]).toContain('cut off at the output limit');
    expect(cb.messages[cb.messages.length - 1]).toContain('Reasoning');
  });

  it('says so when the model returns two empty replies', async () => {
    const { provider } = scriptedProvider([{ content: '' }, { content: '' }]);
    const cb = callbacks();
    await new ArzenoAgent(root, baseSettings(), [], [], { provider }).run('fă ceva', cb);
    expect(cb.messages[cb.messages.length - 1]).toContain('empty reply twice');
  });
});

describe('runaway reasoning', () => {
  it('detects long reasoning and code drafted in the thinking, not ordinary planning', () => {
    expect(detectRunawayReasoning('word '.repeat(2000), 4000)).toBeUndefined();
    expect(detectRunawayReasoning('x'.repeat(16004), 4000)).toBe('length');
    const code = Array.from({ length: 250 }, (_, i) => `  const value${i} = compute(${i});`).join('\n');
    expect(detectRunawayReasoning(`Plan first.\n${code}`, 12000)).toBe('code');
    const prose = Array.from({ length: 200 }, (_, i) => `Step ${i}: think about the tower placement and enemy waves`).join('\n');
    expect(detectRunawayReasoning(prose, 12000)).toBeUndefined();
  });

  it('scales the limit with the reasoning level', () => {
    expect(runawayReasoningLimit(16000, 'low')).toBe(4800);
    expect(runawayReasoningLimit(16000)).toBe(8000);
    expect(runawayReasoningLimit(16000, 'high')).toBe(12000);
    expect(runawayReasoningLimit(2048)).toBe(3000);
  });

  it('stops a streamed reply that drafts code in its thinking and retries with reasoning off', async () => {
    const requests: ChatRequest[] = [];
    const code = Array.from({ length: 150 }, (_, i) => `class Tower${i} { fire() { return ${i}; } }`).join('\n');
    const provider = {
      providerName: 'mock',
      modelId: 'mock-model',
      invokeAsync: vi.fn(async () => ({ content: 'unused', tool_calls: [], stop_reason: 'stop' })),
      invokeStreamAsync: vi.fn(async (request: ChatRequest, _tools: ToolDefinition[], onContent: (content: string, metrics?: any, reasoning?: string) => void, signal?: AbortSignal) => {
        requests.push({ ...request, messages: [...request.messages] });
        if (requests.length === 1) {
          // Streams the reasoning in chunks; the guard aborts the request part way.
          let reasoning = '';
          for (const line of code.split('\n')) {
            if (signal?.aborted) throw new Error('Request aborted.');
            reasoning += `${line}\n`;
            onContent('', undefined, reasoning);
            await Promise.resolve();
          }
          return { content: 'should not get here', tool_calls: [], stop_reason: 'stop' };
        }
        onContent('Gata.');
        return { content: 'Gata.', tool_calls: [], stop_reason: 'stop' };
      }),
      testConnectionAsync: vi.fn(async () => true),
      listModelsAsync: vi.fn(async () => [])
    };
    const thoughts: string[] = [];
    const updates: Array<{ text: string; streaming?: boolean }> = [];
    const cb = callbacks({ onThinking: (text, streaming) => { thoughts.push(text); updates.push({ text, streaming }); } });
    await new ArzenoAgent(root, baseSettings({ streamResponses: true }), [], [], { provider: provider as any }).run('fă jocul', cb);
    // The stopped reasoning is closed (a final update with its text) before the note, so it is kept and shown.
    const stopNote = updates.findIndex((update) => update.text.startsWith("Stopped the model's reasoning"));
    const lastStreamed = updates.filter((update) => update.streaming).pop();
    expect(lastStreamed?.text).toContain('class Tower');
    expect(updates[stopNote - 1]).toEqual({ text: lastStreamed!.text, streaming: false });
    expect(requests.length).toBe(2);
    expect(requests[0].reasoning).toBe('auto');
    expect(requests[1].reasoning).toBe('off');
    const note = String(requests[1].messages[requests[1].messages.length - 1].content);
    expect(note).toContain('writing code in its thinking');
    expect(thoughts.some((text) => text.startsWith('Stopped the model’s reasoning') || text.startsWith("Stopped the model's reasoning"))).toBe(true);
    expect(cb.messages[cb.messages.length - 1]).toBe('Gata.');
  });

  it('cuts a reply that keeps repeating itself and asks the model to act', async () => {
    const requests: ChatRequest[] = [];
    const looping = '0xB0000 is not 0x90F0, checking again.\n'.repeat(40);
    const provider = {
      providerName: 'mock',
      modelId: 'mock-model',
      invokeAsync: vi.fn(async () => ({ content: 'unused', tool_calls: [], stop_reason: 'stop' })),
      invokeStreamAsync: vi.fn(async (request: ChatRequest, _tools: ToolDefinition[], onContent: (content: string) => void) => {
        requests.push({ ...request, messages: [...request.messages] });
        const content = requests.length === 1 ? looping : 'Gata.';
        onContent(content);
        return { content, tool_calls: [], stop_reason: 'stop' };
      }),
      testConnectionAsync: vi.fn(async () => true),
      listModelsAsync: vi.fn(async () => [])
    };
    const cb = callbacks();
    await new ArzenoAgent(root, baseSettings({ streamResponses: true }), [], [], { provider: provider as any }).run('go', cb);
    expect(requests.length).toBe(2);
    expect(String(requests[1].messages[requests[1].messages.length - 1].content)).toContain('same text');
    expect(JSON.stringify(requests[1].messages).match(/checking again/g)).toHaveLength(1);
    expect(cb.messages[cb.messages.length - 1]).toBe('Gata.');
  });
});

describe('tool call progress', () => {
  it('forwards what the model is writing, throttled, and clears it when the reply ends', async () => {
    const seen: Array<{ name: string; target?: string; tokens: number } | undefined> = [];
    const provider = {
      providerName: 'mock',
      modelId: 'mock-model',
      invokeAsync: vi.fn(async () => ({ content: 'unused', tool_calls: [], stop_reason: 'stop' })),
      invokeStreamAsync: vi.fn(async (_request: ChatRequest, _tools: ToolDefinition[], onContent: (content: string, metrics?: any, reasoning?: string, progress?: any) => void) => {
        for (let tokens = 10; tokens <= 1000; tokens += 10) onContent('', undefined, '', { name: 'write_file', target: 'index.html', tokens });
        onContent('Gata.');
        return { content: 'Gata.', tool_calls: [], stop_reason: 'stop' };
      }),
      testConnectionAsync: vi.fn(async () => true),
      listModelsAsync: vi.fn(async () => [])
    };
    await new ArzenoAgent(root, baseSettings({ streamResponses: true }), [], [], { provider: provider as any }).run('scrie', callbacks({ onToolProgress: (progress) => { seen.push(progress); } }));
    expect(seen[0]).toEqual({ name: 'write_file', target: 'index.html', tokens: 10 });
    expect(seen.length).toBeLessThan(60); // every 20 tokens, so the text under the status moves
    expect(seen[seen.length - 1]).toBeUndefined();
  });
});

describe('salvaging a write_file cut off at the output limit', () => {
  it('reads the path, the append flag and the complete lines of cut-off arguments', () => {
    expect(parsePartialWrite('{"file_path":"index.html","content":"<html>\\n<body>\\n<canv')).toEqual({ filePath: 'index.html', append: false, content: '<html>\n<body>\n' });
    expect(parsePartialWrite('{"file_path":"a.js","append":true,"content":"const s = \\"x\\";\\n\\u00e9t\\u00e9\\nlet y')).toEqual({ filePath: 'a.js', append: true, content: 'const s = "x";\nété\n' });
    // Cut inside an escape: what came before it is kept up to the last full line.
    expect(parsePartialWrite('{"file_path":"a.js","content":"one\\ntwo\\')).toEqual({ filePath: 'a.js', append: false, content: 'one\n' });
    // Content before file_path (arguments in alphabetical order): the lines are read, with no path yet.
    expect(parsePartialWrite('{"content":"a\\nb\\n')).toEqual({ filePath: undefined, append: false, content: 'a\nb\n' });
    // No complete line or no content yet: nothing to save.
    expect(parsePartialWrite('{"file_path":"a.js","content":"half a line')).toBeUndefined();
    expect(parsePartialWrite('{"file_path":"a.js"')).toBeUndefined();
  });

  it('keeps the lines of a write cut off before its file_path and writes them in front of the next part', async () => {
    const cut1 = '{"content":"<!DOCTYPE html>\\n<html>\\n<script>\\nclass Game {\\n  constructor() {\\n    this.go';
    const cut2 = '{"content":"    this.gold = 200;\\n  }\\n  update() {\\n    this.ti';
    const { provider, calls } = scriptedProvider([
      { stop_reason: 'length', tool_calls: [{ id: 'w1', name: 'write_file', parameters: {}, invalidArguments: true, rawArguments: cut1 }] },
      // Cut again before the path: these lines continue the kept ones.
      { stop_reason: 'length', tool_calls: [{ id: 'w2', name: 'write_file', parameters: {}, invalidArguments: true, rawArguments: cut2 }] },
      { tool_calls: [{ id: 'w3', name: 'write_file', parameters: { content: '    this.tick++;\n  }\n}\n</script>\n</html>\n', file_path: 'game.html' } }] },
      { content: 'Gata.' }
    ]);
    const thoughts: string[] = [];
    const cb = callbacks({ onThinking: (text) => { thoughts.push(text); } });
    await new ArzenoAgent(root, baseSettings({ autoApplyEdits: true, autoApproveTools: true }), [], [], { provider }).run('scrie jocul', cb);
    expect(fs.readFileSync(path.join(root, 'game.html'), 'utf8')).toBe('<!DOCTYPE html>\n<html>\n<script>\nclass Game {\n  constructor() {\n    this.gold = 200;\n  }\n  update() {\n    this.tick++;\n  }\n}\n</script>\n</html>\n');
    expect(thoughts.some((text) => text.includes('keeping the 5 complete lines'))).toBe(true);
    expect(thoughts.some((text) => text.includes('keeping the 8 complete lines'))).toBe(true);
    expect(lastMessageText(calls[1].request)).toContain('Arzeno KEPT the 5 complete lines');
    expect(lastMessageText(calls[2].request)).toContain('only the NEXT part');
    expect(cb.messages[cb.messages.length - 1]).toBe('Gata.');
  });

  it('drops the kept lines when the next write is the whole file again', async () => {
    const cut = '{"content":"<!DOCTYPE html>\\n<html>\\n<body>\\n<canv';
    const whole = '<!DOCTYPE html>\n<html>\n<body>\n<canvas></canvas>\n</body>\n</html>\n';
    const { provider } = scriptedProvider([
      { stop_reason: 'length', tool_calls: [{ id: 'w1', name: 'write_file', parameters: {}, invalidArguments: true, rawArguments: cut }] },
      { tool_calls: [{ id: 'w2', name: 'write_file', parameters: { content: whole, file_path: 'page.html' } }] },
      { content: 'Gata.' }
    ]);
    await new ArzenoAgent(root, baseSettings({ autoApplyEdits: true, autoApproveTools: true }), [], [], { provider }).run('scrie pagina', callbacks());
    expect(fs.readFileSync(path.join(root, 'page.html'), 'utf8')).toBe(whole);
  });

  it('saves the complete lines, asks the model to append the rest, and appends the next part', async () => {
    const raw = '{"file_path":"game.html","content":"<!DOCTYPE html>\\n<html>\\n<script>\\nclass Game {\\n  constructor() {\\n    this.gold = 2';
    const { provider, calls } = scriptedProvider([
      { stop_reason: 'length', tool_calls: [{ id: 'w1', name: 'write_file', parameters: {}, invalidArguments: true, rawArguments: raw }] },
      { tool_calls: [{ id: 'w2', name: 'write_file', parameters: { file_path: 'game.html', append: true, content: '    this.gold = 200;\n  }\n}\n</script>\n</html>\n' } }] },
      { content: 'Gata.' }
    ]);
    const thoughts: string[] = [];
    const cb = callbacks({ onThinking: (text) => { thoughts.push(text); } });
    await new ArzenoAgent(root, baseSettings({ autoApplyEdits: true, autoApproveTools: true }), [], [], { provider }).run('scrie jocul', cb);
    const file = fs.readFileSync(path.join(root, 'game.html'), 'utf8');
    expect(file).toBe('<!DOCTYPE html>\n<html>\n<script>\nclass Game {\n  constructor() {\n    this.gold = 200;\n  }\n}\n</script>\n</html>\n');
    expect(thoughts.some((text) => text.includes('saving the 5 complete lines'))).toBe(true);
    const all = calls[1].request.messages.map((message) => typeof message.content === 'string' ? message.content : '').join('\n');
    expect(all).toContain('the file is INCOMPLETE');
    expect(all).toContain('append: true');
    expect(all).toContain('  constructor() {');
    expect(cb.messages[cb.messages.length - 1]).toBe('Gata.');
  });

  it('does not replace a salvaged file with a cut-off continuation written without append', async () => {
    const first = '{"file_path":"g.js","content":"part one\\nline two\\nline thr';
    const second = '{"file_path":"g.js","content":"continuation\\nmore\\nand mo';
    const { provider, calls } = scriptedProvider([
      { stop_reason: 'length', tool_calls: [{ id: 'w1', name: 'write_file', parameters: {}, invalidArguments: true, rawArguments: first }] },
      { stop_reason: 'length', tool_calls: [{ id: 'w2', name: 'write_file', parameters: {}, invalidArguments: true, rawArguments: second }] },
      { content: 'Stop.' }
    ]);
    await new ArzenoAgent(root, baseSettings({ autoApplyEdits: true, autoApproveTools: true }), [], [], { provider }).run('scrie', callbacks());
    expect(fs.readFileSync(path.join(root, 'g.js'), 'utf8')).toBe('part one\nline two\n');
    expect(lastMessageText(calls[2].request)).toContain('NOT executed');
  });
});

describe('a write_file part far past the part size', () => {
  it('counts the lines of escaped arguments and stops at half again the part size', () => {
    expect(countEscapedLines('{"content":"a\\nb\\nc')).toBe(2);
    // An escaped backslash followed by n is not a newline.
    expect(countEscapedLines('{"content":"C:\\\\new\\nx')).toBe(1);
    expect(partStopLinesFor(16384)).toBe(Math.round(resolveFilePartLines(16384) * 1.5));
  });

  it('stops the stream, saves the complete lines and asks for the rest in parts', async () => {
    const requests: ChatRequest[] = [];
    let stopAt = 0;
    const provider = {
      providerName: 'mock',
      modelId: 'mock-model',
      invokeAsync: vi.fn(async () => ({ content: 'unused', tool_calls: [], stop_reason: 'stop' })),
      invokeStreamAsync: vi.fn(async (request: ChatRequest, _tools: ToolDefinition[], onContent: (content: string, metrics?: any, reasoning?: string, progress?: any) => void, signal?: AbortSignal) => {
        requests.push({ ...request, messages: [...request.messages] });
        if (requests.length === 1) {
          stopAt = partStopLinesFor(request.max_tokens || 4000);
          // The model writes the whole file in one call (content first, no path yet), far past the part size.
          let args = '{"content":"<!DOCTYPE html>\\n';
          for (let line = 1; line < stopAt * 3; line++) {
            if (signal?.aborted) throw new Error('Request aborted.');
            args += `<p>line ${line} of a long page with some text</p>\\n`;
            onContent('', undefined, '', { id: 'w1', name: 'write_file', tokens: Math.ceil(args.length / 4), arguments: args });
            if (line % 20 === 0) await Promise.resolve();
          }
          return { content: 'should not get here', tool_calls: [], stop_reason: 'stop' };
        }
        if (requests.length === 2) {
          return { content: '', tool_calls: [{ id: 'w2', name: 'write_file', parameters: { content: '<p>the end</p>\n</html>\n', file_path: 'page.html' } }], stop_reason: 'tool_calls' };
        }
        return { content: 'Gata.', tool_calls: [], stop_reason: 'stop' };
      }),
      testConnectionAsync: vi.fn(async () => true),
      listModelsAsync: vi.fn(async () => [])
    };
    const thoughts: string[] = [];
    const cb = callbacks({ onThinking: (text) => { thoughts.push(text); } });
    await new ArzenoAgent(root, baseSettings({ streamResponses: true, autoApplyEdits: true, autoApproveTools: true }), [], [], { provider: provider as any }).run('scrie pagina', cb);
    const file = fs.readFileSync(path.join(root, 'page.html'), 'utf8').split('\n');
    expect(file[0]).toBe('<!DOCTYPE html>');
    // Stopped soon after the part size, not at the end of the call or the output limit.
    expect(file.length).toBeGreaterThan(stopAt);
    expect(file.length).toBeLessThan(stopAt + 120);
    expect(file.slice(-3)).toEqual(['<p>the end</p>', '</html>', '']);
    expect(thoughts.some((text) => text.startsWith('Stopped the reply after') && text.includes('keeping the'))).toBe(true);
    expect(lastMessageText(requests[1])).toContain('was stopped after');
    expect(lastMessageText(requests[1])).toContain('Arzeno KEPT the');
    expect(cb.messages[cb.messages.length - 1]).toBe('Gata.');
  });
});

describe('a file written through run_terminal with a heredoc, cut off', () => {
  it('reads the file, the append flag and the complete lines of the heredoc', () => {
    expect(parsePartialHeredoc(`{"command":"cat >> index.html << 'EOF'\\n  { name: \\"color\\" },\\n  { name: \\"marg`)).toEqual({ filePath: 'index.html', append: true, content: '  { name: "color" },\n' });
    expect(parsePartialHeredoc('{"command":"cat << EOF > src/a.js\\nconst a = 1;\\nconst b')).toEqual({ filePath: 'src/a.js', append: false, content: 'const a = 1;\n' });
    // Up to the delimiter when it was reached.
    expect(parsePartialHeredoc(`{"command":"cat > a.txt <<'END'\\none\\nEND\\nnpm te`)).toEqual({ filePath: 'a.txt', append: false, content: 'one\n' });
    expect(parsePartialHeredoc('{"command":"npm test -- --run && echo do')).toBeUndefined();
    expect(parsePartialHeredoc(`{"command":"cat >> a.txt << 'EOF'\\nhalf a li`)).toBeUndefined();
  });

  it('saves the complete lines with write_file and asks for the rest with write_file', async () => {
    const raw = `{"command":"cat >> index.html << 'EOF'\\n  { name: \\"color\\" },\\n  { name: \\"margin\\" },\\n  { name: \\"padd`;
    const { provider, calls } = scriptedProvider([
      { tool_calls: [{ id: 'w1', name: 'write_file', parameters: { file_path: 'index.html', content: '<!DOCTYPE html>\n<script>\nconst PROPS = [\n' } }] },
      { stop_reason: 'length', tool_calls: [{ id: 't1', name: 'run_terminal', parameters: {}, invalidArguments: true, rawArguments: raw }] },
      { tool_calls: [{ id: 'w2', name: 'write_file', parameters: { file_path: 'index.html', append: true, content: '  { name: "padding" },\n];\n</script>\n' } }] },
      { content: 'Gata.' }
    ]);
    const thoughts: string[] = [];
    const cb = callbacks({ onThinking: (text) => { thoughts.push(text); } });
    await new ArzenoAgent(root, baseSettings({ autoApplyEdits: true, autoApproveTools: true }), [], [], { provider }).run('scrie datele', cb);
    expect(fs.readFileSync(path.join(root, 'index.html'), 'utf8')).toBe('<!DOCTYPE html>\n<script>\nconst PROPS = [\n  { name: "color" },\n  { name: "margin" },\n  { name: "padding" },\n];\n</script>\n');
    expect(thoughts.some((text) => text.includes('saving the 2 complete lines'))).toBe(true);
    expect(lastMessageText(calls[2].request)).toContain('Do not write files through run_terminal');
    expect(lastMessageText(calls[2].request)).toContain('append: true');
    expect(cb.messages[cb.messages.length - 1]).toBe('Gata.');
  });
});

describe('code drafted in the reasoning', () => {
  it('is caught after 40 code lines', () => {
    const code = (lines: number) => 'Plan.\n' + Array.from({ length: lines }, (_, i) => `  const value${i} = compute(${i}, 'some argument');`).join('\n');
    const prose = '\nThen check the towers, the waves and the score before writing anything.'.repeat(40);
    expect(detectRunawayReasoning(code(39) + prose, 12000)).toBeUndefined();
    expect(detectRunawayReasoning(code(41) + prose, 12000)).toBe('code');
  });
});

function lastMessageText(request: ChatRequest): string {
  return request.messages.map((message) => typeof message.content === 'string' ? message.content : '').join('\n');
}

describe('messages sent while the agent works', () => {
  const streamingProvider = (script: (request: ChatRequest, index: number, onContent: (content: string, metrics?: any, reasoning?: string) => void, signal?: AbortSignal) => Promise<ChatCompletionResponse>) => {
    const requests: ChatRequest[] = [];
    const provider = {
      providerName: 'mock',
      modelId: 'mock-model',
      invokeAsync: vi.fn(async () => ({ content: 'unused', tool_calls: [], stop_reason: 'stop' })),
      invokeStreamAsync: vi.fn(async (request: ChatRequest, _tools: ToolDefinition[], onContent: (content: string, metrics?: any, reasoning?: string) => void, signal?: AbortSignal) => {
        requests.push({ ...request, messages: [...request.messages] });
        return script(request, requests.length, onContent, signal);
      }),
      testConnectionAsync: vi.fn(async () => true),
      listModelsAsync: vi.fn(async () => [])
    };
    return { provider, requests };
  };

  it('stops a request that is only reasoning and asks again with the message', async () => {
    let agent: ArzenoAgent;
    const { provider, requests } = streamingProvider(async (_request, index, onContent, signal) => {
      if (index === 1) {
        let reasoning = '';
        for (let i = 0; i < 50; i++) {
          if (signal?.aborted) throw new Error('Request aborted.');
          reasoning += `thinking ${i} `;
          onContent('', undefined, reasoning);
          if (i === 3) agent.addGuidance('Use the word PINEAPPLE.');
          await Promise.resolve();
        }
        return { content: 'too late', tool_calls: [], stop_reason: 'stop' };
      }
      onContent('PINEAPPLE');
      return { content: 'PINEAPPLE', tool_calls: [], stop_reason: 'stop' };
    });
    agent = new ArzenoAgent(root, baseSettings({ streamResponses: true, reasoning: 'off' }), [], [], { provider: provider as any });
    const cb = callbacks();
    await agent.run('say a fruit', cb);
    expect(requests.length).toBe(2);
    expect(JSON.stringify(requests[1].messages)).toContain('Use the word PINEAPPLE.');
    expect(cb.messages[cb.messages.length - 1]).toBe('PINEAPPLE');
  });

  it('answers a message that arrived while the final answer was being written', async () => {
    let agent: ArzenoAgent;
    const { provider, requests } = streamingProvider(async (_request, index, onContent) => {
      if (index === 1) {
        agent.addGuidance('Also say PINEAPPLE.');
        // The reply is already complete when the message lands: it is not stopped, but it is answered next.
        return { content: 'First answer.', tool_calls: [], stop_reason: 'stop' };
      }
      onContent('Second answer.');
      return { content: 'Second answer.', tool_calls: [], stop_reason: 'stop' };
    });
    agent = new ArzenoAgent(root, baseSettings({ streamResponses: true }), [], [], { provider: provider as any });
    const cb = callbacks();
    await agent.run('hello', cb);
    expect(requests.length).toBe(2);
    expect(JSON.stringify(requests[1].messages)).toContain('Also say PINEAPPLE.');
    expect(cb.messages[cb.messages.length - 1]).toBe('Second answer.');
  });
});

describe('compaction and unreadable replies', () => {
  it('summarizes on top of the last request while the conversation still fits', async () => {
    const summary = 'what was done '.repeat(60);
    const { provider, calls } = scriptedProvider([{ content: 'a long answer '.repeat(600) }, { content: summary }]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    await engine.run('explain', callbacks());
    expect(await engine.compressContext()).toBe(true);
    const [first, second] = calls;
    expect(second.request.messages.slice(0, first.request.messages.length)).toEqual(first.request.messages);
    expect(second.tools).toEqual(first.tools);
  });

  it('asks for smaller steps after a reply the server cannot read', async () => {
    const refused = () => { throw new Error('The model produced output that does not match the expected peg-native format'); };
    const { provider, calls } = scriptedProvider([refused, refused, { content: 'Written in parts.' }]);
    const engine = new ArzenoAgent(root, baseSettings(), [], [], { provider });
    const cb = callbacks();
    await engine.run('write it', cb);
    expect(calls).toHaveLength(3);
    expect(String(calls[2].request.messages[calls[2].request.messages.length - 1].content)).toContain('in parts of at most 150 lines');
    expect(cb.messages).toContain('Written in parts.');
  });
});
