import * as fs from 'fs';
import * as path from 'path';
import { SkillStore } from '../SkillStore';
import { AgentCallbacks, ArzenoAgentOptions, resolveFilePartLines, resolveOutputTokenBudget, ToolApprovalMeta, ToolResult } from './types';
import { IModelProvider } from '../../providers/IModelProvider';
import { ProviderFactory } from '../../providers/ProviderFactory';
import { AppSettings, ChatCompletionResponse, ChatMessage, ChatMode, ChatRequest, ToolCallProgress, ConversationEvent, ConversationMessage, FileChange, GenerationMetrics, PromptAttachment, ToolCall, ToolDefinition, resolveContextWindow, resolveModelVision } from '../../types';
import { prepareImagesForModel, toolImagesMessage } from './ImageContext';
import { browserActionHost, browserActionKind, describeBrowserCall } from '../browser/BrowserTool';
import { estimateTokens } from '../../utils/TokenCounter';
import { ModelTranscriptLogger, log } from '../../utils/Logger';
import { appendText, ArzenoToolExecutor, startsLikeWholeFile, TodoItem } from './ArzenoToolExecutor';
import { ARZENO_CONCURRENCY_SAFE_TOOLS, ARZENO_READ_ONLY_TOOLS, ARZENO_TOOL_SCHEMAS, EXIT_PLAN_MODE_SCHEMA, EXPLORE_TOOL_NAMES, RARE_BUILTIN_TOOLS, READ_ONLY_TASK_SCHEMA, TOOL_SEARCH_SCHEMA } from './ArzenoTools';
import { buildSystemPrompt, loadProjectInstructions } from './ArzenoSystemPrompt';
import { BackgroundShellManager, describeShell, hasShellMetacharacters } from './ShellRunner';
import { spillLargeOutput } from './ToolOutputSpill';
import { compactToolOutput } from './OutputCompactor';
import { RedactingProvider, withRedaction } from './Redactor';
import { hooksFor, runHooks } from './HookRunner';
import { configureSandbox } from './Sandbox';
import { setShellEnvironmentScrub } from './ShellEnvironment';
import { TelemetryLog } from '../TelemetryLog';

export type SubagentType = 'explore' | 'general-purpose';

const READ_ONLY_MODE_TOOLS = ['read_file', 'glob', 'grep', 'list_directory', 'list_skills', 'load_skill', 'search_skills', 'todo_write', 'ask_user', 'task', 'web_fetch', 'web_search', 'lsp', 'browser'];
/** Ask mode: reading and searching only. */
const ASK_MODE_TOOLS = ['read_file', 'glob', 'grep', 'list_directory'];
const MAX_IDENTICAL_CALLS = 10;
/**
 * A shell command may rightly run again after a change (npm test after an edit), so it counts as a repeat only
 * when nothing changed since and it printed the same; the fourth such run is answered with the earlier output.
 */
const MAX_IDENTICAL_SHELL_CALLS = 4;
/** Tools that change nothing: running them between two identical shell commands does not make the second one new. */
const STATE_PRESERVING_TOOLS = new Set(['read_file', 'glob', 'grep', 'list_directory', 'list_skills', 'load_skill', 'search_skills', 'todo_write', 'web_fetch', 'web_search', 'lsp', 'shell_output']);
const FAILURE_REMINDER_THRESHOLD = 5;
const MAX_CONSECUTIVE_FAILURES = 10;
const MAX_REPEAT_STRIKES = 2;
/** More calls than this in one response are not executed (models sometimes emit dozens of guessed reads at once). */
const MAX_TOOL_CALLS_PER_RESPONSE = 16;
const TODO_REMINDER_INTERVAL = 10;
const MAX_PROVIDER_RETRIES = 4;
/** How many times an active goal sends the agent back to work within one request. */
const MAX_GOAL_ROUNDS = 6;
const SUBAGENT_MAX_STEPS = 60;
/** Tool name of a sub-agent's own text in the log (not a real tool; the UI renders it as a message in the card). */
export const SUBAGENT_MESSAGE_TOOL = 'subagent_message';
/** Explore sub-agents report back sooner: on a local model every step can take minutes. */
const EXPLORE_MAX_STEPS = 30;
/** Reminders sent when the model only announces its next step instead of calling a tool. */
const MAX_ANNOUNCEMENT_NUDGES = 2;
/** Replies cut off at the output limit (finish_reason "length") that are retried before the run stops with an explanation. */
const MAX_LENGTH_RECOVERIES = 3;
const CLEARED_MARKER = '[Cleared to save context]';
const CLEARED_TOOL_RESULT = `${CLEARED_MARKER} This older tool result is no longer needed: it belongs to an earlier, finished request or was superseded by a newer identical call.`;
/** How much of a cleared result from an earlier request stays as a hint of what it contained. */
const CLEARED_GIST_CHARS = 120;
const MAX_REPEATED_READS = 8;
const MAX_REPEATED_RESULT_CHARS = 6000;
const REPEATED_CALL_PREFIX = 'This exact ';
const REMINDER_SUFFIX = /\n\n<system-reminder>[\s\S]*<\/system-reminder>$/;

/** One background-shell registry per extension host, so shell ids survive engine re-creation between turns. */
const sharedBackgroundShells = new BackgroundShellManager();

/** Stops every background command (dev servers, watchers) started by the agent; called when the extension deactivates. */
export function killAllBackgroundShells(): void {
  sharedBackgroundShells.killAll();
}

/** Background commands for the UI's Background tasks panel. */
export function listBackgroundShells(): ReturnType<BackgroundShellManager['list']> {
  return sharedBackgroundShells.list();
}

export function killBackgroundShell(id: string): string {
  return sharedBackgroundShells.kill(id);
}

interface ToolRun {
  call: ToolCall;
  result: ToolResult;
}

/**
 * Arzeno, the coding agent behind Arzeno:
 * - a system prompt with tone, task-management, tool-usage and safety rules plus an <env> block and AGENTS.md;
 * - read-before-edit file tools, glob/grep search, a real shell, todo list, ask_user, web_fetch and sub-agents;
 * - parallel execution of independent read-only calls;
 * - permission prompts only for state-changing actions;
 * - loop guards that answer the model through tool errors and <system-reminder> blocks instead of fake user turns;
 * - automatic compaction with a structured summary when the context fills up.
 */
export class ArzenoAgent {
  readonly conversationId?: string;
  private readonly projectRoot: string;
  private settings: AppSettings;
  private readonly provider: IModelProvider;
  private readonly onSensitiveNotice?: (message: string) => void;
  private readonly executor: ArzenoToolExecutor;
  private readonly additionalTools: ToolDefinition[];
  /** Deferred MCP tools the model has found with tool_search in this run. */
  private readonly foundDeferredTools = new Set<string>();
  private deferredToolsFound = false;
  private runStartedAt = Date.now();
  private readonly additionalToolExecutor?: ArzenoAgentOptions['additionalToolExecutor'];
  private readonly hostName?: string;
  private readonly otherProjects?: () => Array<{ name: string; path: string }>;
  /** The conversation's tag on background commands (sub-agents share it). */
  private readonly shellOwner: string;
  private readonly reservedPorts: number[];
  /** Resolved by stop(): a parent waiting for its sub-agents stops waiting at once. */
  private readonly stopWaiters = new Set<() => void>();
  private readonly subagentType?: SubagentType;
  private readonly transcript: ModelTranscriptLogger;
  private history: ChatMessage[] = [];
  private guidanceQueue: string[] = [];
  private running = false;
  private stopRequested = false;
  private abortController?: AbortController;
  /** Running sub-agents (explore sub-agents run in parallel). */
  private readonly activeChildren = new Set<ArzenoAgent>();
  /** Sub-agents of this conversation by their card label (latest wins), so their context can be viewed. */
  private readonly subagentsByLabel = new Map<string, ArzenoAgent>();
  /** Set by exit_plan_mode when the user approves the plan: the run continues in this mode. */
  private pendingModeSwitch?: ChatMode;
  /** Set when the user rejects a plan without feedback: the turn ends and waits for the user. */
  private endTurnRequested = false;
  /** exit_plan_mode is only offered when the UI can show a plan approval. */
  private canApprovePlans = false;
  /** System prompt and tool definitions sent with every request (fixed context cost), shown in the context panel. */
  /** The mode the context estimate is made for before a run (the chat's selected mode). */
  private previewMode: ChatMode = 'agent';
  private fixedContext?: { systemPrompt: string; toolNames: string[]; systemTokens: number; toolTokens: number };
  /** Set when the server's reported prompt size shows that the tool definitions never reached the model. */
  private toolsIgnoredByServer = false;
  /** The model request in flight: when it started, and the reply and reasoning streamed so far. */
  private liveRequest?: { startedAt: number; reply: string; reasoning: string; status: string };
  /** Names of the tools offered for the current mode; anything else the model calls (e.g. from older history) is refused. */
  private allowedToolNames = new Set<string>();
  private stopHookRuns = 0;
  private goalRounds = 0;
  private modeLabel = 'agent';
  private stepsSinceTodoWrite = 0;
  /** Identical-call tracking: how often a call returned the same result, and which tool message holds it. */
  private readonly callCounts = new Map<string, { count: number; lastResult: string; toolCallId: string; generation: number }>();
  /** Goes up after every call that may change something (an edit, a new command…), so shell repeats can be told apart. */
  private stateGeneration = 0;
  private consecutiveFailures = 0;
  /** Files saved from a write_file cut off at the output limit: incomplete until the model appends the rest. */
  private readonly salvagedFiles = new Set<string>();
  /**
   * The complete lines of a write_file cut off before its file_path (models that write the arguments in
   * alphabetical order give content first): kept until the next write_file, which says where they go.
   */
  private pendingPart?: PendingPart;
  private completedTurns = 0;
  private lastKnownConversationLength = -1;
  private lastMetrics?: GenerationMetrics;
  /** USD spent on model requests in this run so far (cost guard); reset at the start of every run. */
  private sessionCostUsd = 0;
  /**
   * Real prompt tokens per estimated one (characters / 4), measured from the usage the server reported for the
   * last request: 1 until it reports one. Romanian, JSON and code take more tokens than 4 characters each (up to
   * 1.4x seen with llama.cpp), so the raw estimate showed the context emptier than it was and compacted at a
   * different real fill in every conversation.
   */
  private tokenScale = 1;
  /**
   * Verbatim journal of everything the user wrote in this session (requests and mid-run guidance).
   * Compaction can summarize tool output and assistant text, but these are always carried over word for word.
   */
  private userJournal: Array<{ kind: 'request' | 'guidance'; text: string }> = [];
  /** Index in `history` of the user message that started the current request. */
  private turnStartIndex = 0;
  /** Per-run count of reads of each file since it was last edited, to catch re-read loops. */
  /** Line ranges of each file read since its last edit: a read only counts as a re-read when it overlaps one of them. */
  private readsSinceEdit = new Map<string, Array<[number, number]>>();
  private repeatedReads = 0;
  private pendingForcedAnswer = '';
  /** Append-only JSONL record of tool and model runs; defaults to ~/.arzeno/metrics/ (see TelemetryLog). */
  private readonly telemetry: TelemetryLog;

  constructor(projectRoot: string, settings: AppSettings, conversation: ConversationMessage[] = [], events: ConversationEvent[] = [], options: ArzenoAgentOptions = {}) {
    this.projectRoot = path.resolve(projectRoot);
    this.settings = settings;
    this.conversationId = options.conversationId;
    this.hostName = options.hostName;
    this.otherProjects = options.otherProjects;
    this.shellOwner = options.shellOwner || options.conversationId || `agent-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.subagentType = options.subagentType;
    this.reservedPorts = options.reservedPorts || [];
    this.onSensitiveNotice = options.onSensitiveNotice;
    this.telemetry = options.telemetry || new TelemetryLog();
    setShellEnvironmentScrub(settings.scrubShellEnvironment === true);
    this.provider = withRedaction(options.provider || ProviderFactory.createProvider(settings), settings.redaction, ProviderFactory.baseUrlOf(settings), this.projectRoot, options.onSensitiveNotice || (() => undefined));
    const builtInNames = new Set(ARZENO_TOOL_SCHEMAS.map((tool) => tool.name));
    this.additionalTools = (options.additionalTools || []).filter((tool) => !builtInNames.has(tool.name));
    this.additionalToolExecutor = options.additionalToolExecutor;
    this.transcript = new ModelTranscriptLogger(options.conversationId || `arzeno-${Date.now()}`);
    this.executor = new ArzenoToolExecutor(this.projectRoot, settings, {
      backgroundShells: sharedBackgroundShells,
      summarize: (content, prompt, signal) => this.summarizeWebContent(content, prompt, signal),
      otherProjects: options.otherProjects,
      shellOwner: this.shellOwner,
      reservedPorts: this.reservedPorts
    });
    this.history = this.restoreHistory(conversation, events);
    this.userJournal = this.history
      .filter((message) => message.role === 'user')
      .map((message) => ({ kind: 'request' as const, text: messageText(message).replace(REMINDER_SUFFIX, '') }));
  }

  // ===== Conversation restore =====

  /** Rebuilds a valid alternating transcript from persisted UI events; tool activity is attached to the preceding user turn as context. */
  private restoreHistory(conversation: ConversationMessage[], events: ConversationEvent[]): ChatMessage[] {
    const source: ConversationEvent[] = events.length > 0
      ? events
      : conversation.map((message) => ({ type: 'message' as const, role: message.role, content: message.content }));
    const restored: ChatMessage[] = [];
    let pendingActivity: string[] = [];
    const flushActivity = () => {
      if (pendingActivity.length === 0) return;
      const note = `<system-reminder>Tool activity from this earlier turn (summarized; results may be stale):\n${pendingActivity.join('\n')}</system-reminder>`;
      const lastUser = [...restored].reverse().find((message) => message.role === 'user');
      if (lastUser) lastUser.content = `${String(lastUser.content)}\n\n${note}`;
      pendingActivity = [];
    };
    for (const event of source) {
      if (event.type === 'tool') {
        if (event.content === 'Executing...' || event.tool.startsWith('dvcr_')) continue;
        pendingActivity.push(`- ${event.tool}: ${event.content.replace(/^FILE_PATH: [^\n]*\n/, '').replace(/\s+/g, ' ').slice(0, 300)}`);
        continue;
      }
      if (event.type === 'file-change') {
        pendingActivity.push(`- changed file ${event.change.filePath}${event.change.created ? ' (created)' : ''}`);
        continue;
      }
      if (event.role === 'thinking' || !event.content?.trim()) continue;
      const role: ChatMessage['role'] = event.role === 'user' ? 'user' : 'assistant';
      if (role === 'assistant') flushActivity();
      const last = restored[restored.length - 1];
      if (last && last.role === role) {
        // The same prompt sent again after an attempt that got no answer is a retry, not a second request.
        if (role === 'user' && String(last.content).replace(REMINDER_SUFFIX, '').endsWith(String(event.content).trim())) continue;
        last.content = role === 'assistant' ? String(event.content) : `${String(last.content)}\n\n${event.content}`;
      } else {
        restored.push({ role, content: event.content });
      }
    }
    flushActivity();
    return restored;
  }

  /** True when this engine can continue the given conversation with its full in-memory transcript (tool calls included). */
  canContinue(conversationId: string | undefined, conversationLength: number): boolean {
    return !this.running && !!conversationId && conversationId === this.conversationId && this.completedTurns > 0 && conversationLength === this.lastKnownConversationLength + 1;
  }

  /** Records the UI conversation length after a turn, so the next turn can verify nothing was edited in between. */
  markConversationLength(length: number): void {
    this.lastKnownConversationLength = length;
  }

  // ===== Main loop =====

  async run(userPrompt: string, callbacks: AgentCallbacks, mode: ChatMode = 'agent', attachments: PromptAttachment[] = [], specialistInstructions = ''): Promise<void> {
    if (this.running) {
      callbacks.onError?.('Agent is already running.');
      return;
    }
    this.running = true;
    this.runStartedAt = Date.now();
    this.stopRequested = false;
    this.abortController = new AbortController();
    this.callCounts.clear();
    this.consecutiveFailures = 0;
    this.readsSinceEdit.clear();
    this.repeatedReads = 0;
    this.pendingForcedAnswer = '';
    this.pendingModeSwitch = undefined;
    this.endTurnRequested = false;
    this.canApprovePlans = !!callbacks.onPlanApproval && !this.subagentType;
    this.executor.beginTurn();
    configureSandbox(this.settings.sandbox, this.projectRoot);
    this.stopHookRuns = 0;
    this.goalRounds = 0;
    let finishedNormally = false;

    try {
      this.pushUserPrompt(userPrompt, attachments);
      if (!this.subagentType && hooksFor(this.settings.hooks, 'UserPromptSubmit').length > 0) {
        const hook = await runHooks(this.settings.hooks, 'UserPromptSubmit', { prompt: userPrompt }, this.projectRoot);
        hook.warnings.forEach((warning) => callbacks.onThinking?.(warning));
        if (hook.blocked) {
          callbacks.onAgentMessage?.(`A UserPromptSubmit hook stopped this request: ${hook.blocked}`);
          callbacks.onStatus?.('idle');
          this.history.push({ role: 'assistant', content: `(The request was stopped by a hook: ${hook.blocked})` });
          finishedNormally = true;
          return;
        }
        if (hook.output) this.pushUserNote(`<system-reminder>Output of a UserPromptSubmit hook:
${hook.output}</system-reminder>`);
      }
      const prepare = (activeMode: ChatMode) => {
        const modeTools = this.toolsForMode(activeMode);
        const names = modeTools.map((tool) => tool.name);
        const prompt = buildSystemPrompt({
          projectRoot: this.projectRoot,
          model: this.provider.modelId,
          shell: describeShell(),
          mode: activeMode,
          toolNames: names,
          skillsCatalog: names.includes('load_skill') ? new SkillStore(this.projectRoot).catalog().replace(/^No workspace or user skills are currently installed\.$/, '') : '',
          projectInstructions: loadProjectInstructions(this.projectRoot),
          specialistInstructions,
          subagentType: this.subagentType,
          hostName: this.hostName,
          otherProjects: this.otherProjects?.(),
          filePartLines: resolveFilePartLines(resolveOutputTokenBudget(this.resolveContextBudget())),
          reservedPorts: this.reservedPorts
        });
        return { tools: modeTools, toolNames: names, systemPrompt: prompt };
      };
      let { tools, toolNames, systemPrompt } = prepare(mode);
      this.rememberFixedContext(systemPrompt, tools);
      this.allowedToolNames = new Set(toolNames);
      this.modeLabel = this.subagentType ? `${this.subagentType} sub-agent` : mode.replace(/^builtin:/, '');
      const maxSteps = this.subagentType === 'explore' ? EXPLORE_MAX_STEPS : this.subagentType ? SUBAGENT_MAX_STEPS : Math.max(1, this.settings.maxIterations || 160);
      let emptyResponseNudges = 0;
      let announcementNudges = 0;
      let lengthRecoveries = 0;
      // Set after a reply was lost to long reasoning: the next request asks the model not to think.
      let nextReasoning: ChatRequest['reasoning'];
      // Set when the run is stuck (step limit, repeated identical calls, or a streak of failures): the next
      // request is sent without tools so the model must answer with what it already gathered, instead of the
      // run ending with nothing but an error.
      let forcedAnswerReason = '';
      this.sessionCostUsd = 0;
      let repeatStrikes = 0;
      let finalAttempts = 0;
      // Compaction thrash: the context fills, is summarized, the files are read again, and it fills again.
      let compactionsInRun = 0;
      let stepOfLastCompaction = 0;

      for (let step = 1; !this.stopRequested; step++) {
        this.drainGuidance();
        if (!forcedAnswerReason && step > maxSteps) forcedAnswerReason = `The step limit for this request (${maxSteps}) has been reached.`;
        // Cost guard: the run spent its USD budget on model requests, so it ends with a final answer instead of more steps.
        const costLimit = this.settings.maxCostUsd || 0;
        if (!forcedAnswerReason && costLimit > 0 && this.sessionCostUsd >= costLimit) {
          forcedAnswerReason = `This request reached its cost budget ($${costLimit.toFixed(2)} of model usage).`;
        }
        // An explore sub-agent whose context is full reports what it has: compacting would make it forget the files
        // it read and read them all again (seen with a 27B local model: two compactions, the same files three times).
        if (!forcedAnswerReason && this.subagentType === 'explore' && this.contextOverBudget(systemPrompt, tools)) {
          forcedAnswerReason = 'Your context window is nearly full.';
        }
        // The context filled up again soon after a compaction (or for the third time): another summary would only
        // lead to the same files being read again, so the run ends with a report of what is done and what remains.
        if (!forcedAnswerReason && compactionsInRun > 0 && this.contextOverBudget(systemPrompt, tools)
          && (compactionsInRun >= 3 || step - stepOfLastCompaction <= 8)) {
          forcedAnswerReason = `Your context window filled up again ${compactionsInRun >= 3 ? 'for the third time' : 'right after it was compacted'}, so more reading would only repeat itself. Do not start over: tell the user what is done, what is left, and which files or steps to take in a new, narrower request`;
        }
        const finalStep = !!forcedAnswerReason;
        // Compact first: a compaction replaces the transcript and would drop a reminder pushed before it.
        const compactionsBefore = this.compactionCount;
        await this.manageContext(systemPrompt, finalStep ? [] : tools, callbacks, finalStep && this.subagentType === 'explore');
        if (this.compactionCount > compactionsBefore) { compactionsInRun++; stepOfLastCompaction = step; }
        if (finalStep) {
          this.pushUserNote(`<system-reminder>${forcedAnswerReason} Tools are disabled for this response${finalAttempts > 0 ? ' and any tool call you write will be ignored' : ''}. Do not announce further investigation. Using only what you have already gathered, write your complete answer to the user now, in the user's language: what you found or completed, what is verified, and exactly what remains or could not be determined.</system-reminder>`);
        }

        callbacks.onStatus?.('thinking');
        const response = await this.requestModel(systemPrompt, finalStep ? [] : tools, callbacks, nextReasoning);
        nextReasoning = undefined;
        if (!response) {
          if (!this.stopRequested) return;
          break;
        }
        // Stop was pressed while the server was still reading the context: the reply that arrives now is discarded, not shown.
        if (this.stopRequested) break;
        this.checkToolsReachedModel(response, finalStep ? [] : tools, callbacks);

        let toolCalls = finalStep ? [] : this.normalizeToolCalls(response, toolNames);
        // The reply hit the output limit (max_tokens): a tool call it was writing is cut off and must not run with
        // half its arguments, and a reply that spent the whole limit thinking has nothing to show. Without this the
        // run either ran write_file with empty parameters or ended silently after minutes of thinking.
        let lengthNote = '';
        let lengthGiveUp = '';
        let salvage: SalvagedWrite | undefined;
        if (response.stop_reason === 'length' && !finalStep) {
          const maxTokens = resolveOutputTokenBudget(this.resolveContextBudget());
          const cut = toolCalls.filter((call) => call.invalidArguments);
          toolCalls = toolCalls.filter((call) => !call.invalidArguments);
          // A write_file cut off part way still holds minutes of good content: save the complete lines and have
          // the model append the rest, instead of throwing it all away and asking for the whole file again.
          const partCut = response.partCutAtLines;
          salvage = this.salvageCutWrite(cut, maxTokens, partCut);
          if (salvage) toolCalls.push(salvage.call);
          const kept = salvage ? undefined : this.keepPathlessPart(cut, maxTokens, partCut);
          const answered = !!(response.content || '').trim() || toolCalls.length > 0;
          const stopped = partCut
            ? `Stopped the reply after ${partCut} lines of one write_file part (asked for at most ~${resolveFilePartLines(maxTokens)} per call)`
            : `The reply hit the output limit (${maxTokens} tokens)`;
          if (kept) {
            lengthRecoveries = 0;
            lengthNote = describeKeptPart(kept);
            callbacks.onThinking?.(`${stopped} while writing a file, before the model gave its path; keeping the ${kept.lines} complete lines written so far and asking the model to continue that file.`);
          } else if (salvage) {
            // Real progress, so it does not count towards giving up.
            lengthRecoveries = 0;
            callbacks.onThinking?.(`${stopped} while writing ${salvage.filePath}; saving the ${salvage.lines} complete lines written so far and asking the model to continue the file from there.`);
          } else if (lengthRecoveries >= MAX_LENGTH_RECOVERIES) {
            lengthGiveUp = `The model's reply was cut off at the output limit (${maxTokens} tokens) ${lengthRecoveries + 1} times in a row, so the run stopped. Lower the reasoning level in Settings (Reasoning: low or off), give the model a larger context window (the output limit is a quarter of it), or ask for the work in smaller steps.`;
            toolCalls = [];
          } else {
            lengthRecoveries++;
            lengthNote = describeLengthCut(maxTokens, cut, answered, (response.reasoning || '').length, partCut);
            callbacks.onThinking?.(cut.length > 0
              ? `${stopped} while writing ${[...new Set(cut.map((call) => call.name))].join(', ')}; the cut-off call was not run. Asking the model to write it in smaller parts.`
              : answered
                ? `The reply hit the output limit (${maxTokens} tokens); asking the model to continue.`
                : `The reply hit the output limit (${maxTokens} tokens) while thinking, before any answer or tool call; asking again with reasoning turned off.`);
            // The whole limit went to thinking: the next request asks the model not to think.
            if (!answered && cut.length === 0) nextReasoning = 'off';
          }
        } else if (toolCalls.length > 0) {
          lengthRecoveries = 0;
        }
        const content = (response.content || '').trim();
        if (content || toolCalls.length > 0) {
          this.history.push({
            role: 'assistant',
            content: response.content || '',
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls.map((call) => ({ id: call.id, type: 'function' as const, function: { name: call.name, arguments: JSON.stringify(call.parameters) } })) } : {})
          });
        }
        const streamed = this.settings.streamResponses && !!this.provider.invokeStreamAsync && !this.subagentType;
        if (content) callbacks.onAgentMessage?.(response.content, streamed ? false : undefined, response.metrics);

        if (lengthGiveUp) {
          const last = this.history[this.history.length - 1];
          if (content && last?.role === 'assistant') last.content = `${String(last.content)}\n\n${lengthGiveUp}`;
          else this.history.push({ role: 'assistant', content: lengthGiveUp });
          callbacks.onAgentMessage?.(lengthGiveUp);
          finishedNormally = true;
          break;
        }
        if (lengthNote && toolCalls.length === 0) {
          this.pushUserNote(`<system-reminder>${lengthNote}</system-reminder>`);
          continue;
        }

        if (toolCalls.length === 0) {
          if (!content && emptyResponseNudges < 1 && !finalStep) {
            emptyResponseNudges++;
            this.pushUserNote('<system-reminder>Your last response was empty. Either call the next tool or reply to the user with the result.</system-reminder>');
            continue;
          }
          // The model described its next step ("Let me look at...", "Voi explora...") but called no tool, so nothing
          // happened. Smaller and local models do this often; without a nudge the run would end right there.
          if (!finalStep && content && tools.length > 0 && isAnnouncementOnly(content)) {
            if (announcementNudges < MAX_ANNOUNCEMENT_NUDGES) {
              announcementNudges++;
              callbacks.onThinking?.('The model announced its next step without calling a tool; reminding it to call the tool.');
              this.pushUserNote('<system-reminder>You described your next step but did not call any tool, so nothing was done. If more work is needed, call the tool(s) now, in this response. If the task is complete, give your final answer instead.</system-reminder>');
              continue;
            }
            const diagnosis = this.toolsIgnoredByServer
              ? 'The server reported fewer prompt tokens than the tool definitions alone, so it is most likely not passing the tools to the model.'
              : 'The model may not support tool calling on this server.';
            callbacks.onAgentMessage?.(`The model said what it would do next but did not call any tool, even after ${announcementNudges} reminders, so the run stopped. ${diagnosis} Check that the model supports tools (Ollama: a model tagged "tools"; llama.cpp: start the server with --jinja; LM Studio: a model with tool use), or try another model.`);
            finishedNormally = true;
            break;
          }
          const triedTools = finalStep && (response.tool_calls?.length || 0) > 0;
          if (finalStep && (!content || triedTools) && finalAttempts < 1) {
            // The model tried to keep exploring (or said nothing) although tools are off: ask once more.
            finalAttempts++;
            continue;
          }
          if (!content && finalStep) {
            const fallback = `The run was ended because the model got stuck (${forcedAnswerReason.replace(/\.$/, '')}) and it did not produce a final answer. See the tool results above; you can ask it to continue.`;
            this.history.push({ role: 'assistant', content: fallback });
            callbacks.onAgentMessage?.(fallback);
          } else if (!content) {
            // Ending without a word looked like "done" to the user although nothing was done.
            const fallback = 'The model returned an empty reply twice (no text and no tool call), so the run stopped. Nothing more was done; you can ask it to continue.';
            this.history.push({ role: 'assistant', content: fallback });
            callbacks.onAgentMessage?.(fallback);
          }
          if (!finalStep && !this.stopRequested) {
            const continuation = await this.continuationAfterAnswer(callbacks);
            if (continuation) {
              this.pushUserNote(`<system-reminder>${continuation}</system-reminder>`);
              continue;
            }
          }
          // A message the user sent while the answer was being written has not been seen yet: answer it too.
          if (!finalStep && !this.stopRequested && this.guidanceQueue.length > 0) continue;
          finishedNormally = true;
          break;
        }

        callbacks.onStatus?.('tool');
        if (this.pendingPart) toolCalls = toolCalls.map((call) => this.mergePendingPart(call, callbacks));
        const runs = await this.executeToolCalls(toolCalls, callbacks, mode);
        if (this.stopRequested) break;
        if (this.endTurnRequested) {
          // The user rejected the plan without saying what to change: wait for them instead of guessing.
          finishedNormally = true;
          break;
        }
        if (this.deferredToolsFound) {
          // tool_search made more tools callable: offer them from the next request on.
          this.deferredToolsFound = false;
          ({ tools, toolNames, systemPrompt } = prepare(mode));
          this.rememberFixedContext(systemPrompt, tools);
          this.allowedToolNames = new Set(toolNames);
        }
        if (this.pendingModeSwitch && this.pendingModeSwitch !== mode) {
          mode = this.pendingModeSwitch;
          this.pendingModeSwitch = undefined;
          ({ tools, toolNames, systemPrompt } = prepare(mode));
          this.rememberFixedContext(systemPrompt, tools);
          this.allowedToolNames = new Set(toolNames);
          this.modeLabel = mode.replace(/^builtin:/, '');
          callbacks.onModeChange?.(mode);
        }
        this.appendReminders(runs);
        if (salvage) {
          const saved = runs.find((run) => run.call.id === salvage!.call.id);
          const note = saved?.result.success
            ? describeSalvagedWrite(salvage)
            : describeLengthCut(salvage.maxTokens, [salvage.call], true, 0, salvage.partCut);
          if (saved?.result.success) this.salvagedFiles.add(salvage.filePath);
          this.pushUserNote(`<system-reminder>${note}</system-reminder>`);
        } else if (lengthNote) this.pushUserNote(`<system-reminder>${lengthNote}</system-reminder>`);
        if (this.pendingForcedAnswer && !forcedAnswerReason) {
          forcedAnswerReason = this.pendingForcedAnswer;
          callbacks.onThinking?.('The model keeps re-reading files it already read; asking it to answer with what it has gathered.');
        }
        const onlyRepeats = runs.length > 0 && runs.every((run) => !run.result.success && (run.result.error || '').startsWith(REPEATED_CALL_PREFIX));
        repeatStrikes = onlyRepeats ? repeatStrikes + 1 : 0;
        if (forcedAnswerReason) {
          // Already decided above.
        } else if (repeatStrikes >= MAX_REPEAT_STRIKES) {
          forcedAnswerReason = 'You kept repeating tool calls whose results you already have.';
          callbacks.onThinking?.('The model keeps repeating identical tool calls; asking it to answer with what it has already gathered.');
        } else if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          forcedAnswerReason = `${this.consecutiveFailures} tool calls in a row have failed.`;
          callbacks.onThinking?.(`${this.consecutiveFailures} tool calls in a row failed; asking the model to answer with what it has already gathered.`);
        }
      }

      if (this.stopRequested && !finishedNormally) {
        this.history.push({ role: 'user', content: '<system-reminder>The user interrupted the previous request. Wait for further instructions.</system-reminder>' });
        callbacks.onAgentMessage?.('Stopped by user.');
      }
      callbacks.onStatus?.('idle');
    } catch (error: any) {
      if (this.stopRequested) {
        callbacks.onStatus?.('idle');
      } else {
        this.transcript.append('ENGINE ERROR', error instanceof Error ? { message: error.message, stack: error.stack } : error);
        callbacks.onError?.(error?.message || String(error));
        callbacks.onStatus?.('error');
      }
    } finally {
      this.completedTurns++;
      this.running = false;
      this.liveRequest = undefined;
      this.abortController = undefined;
      this.activeChildren.clear();
    }
  }

  /** The UI already stored the raw prompt as the last user message; replace it with the enriched prompt instead of duplicating it. */
  private pushUserPrompt(userPrompt: string, attachments: PromptAttachment[]): void {
    const pastedText = attachments.filter((attachment) => attachment.kind === 'pasted-text' && attachment.content)
      .map((attachment) => `\n\n${attachment.path}\n${attachment.content}`)
      .join('');
    const text = userPrompt + pastedText;
    const images = attachments.filter((attachment) => attachment.kind === 'image' && attachment.content);
    const content: ChatMessage['content'] = images.length > 0
      ? [{ type: 'text', text }, ...images.map((image) => ({ type: 'image_url' as const, image_url: { url: image.content! } }))]
      : text;
    const last = this.history[this.history.length - 1];
    if (last?.role === 'user' && typeof last.content === 'string') {
      const previous = last.content.replace(/\n\n<system-reminder>[\s\S]*<\/system-reminder>$/, '');
      if (previous && text.startsWith(previous)) {
        this.history[this.history.length - 1] = { role: 'user', content };
        this.turnStartIndex = this.history.length - 1;
        const lastEntry = this.userJournal[this.userJournal.length - 1];
        if (lastEntry?.kind === 'request' && lastEntry.text === previous) lastEntry.text = text;
        else this.userJournal.push({ kind: 'request', text });
        return;
      }
    }
    if (last?.role === 'user') {
      // The previous request ended without an answer (stopped or failed). Keep strict user/assistant
      // alternation for chat templates that require it, and say what happened instead of a bare placeholder.
      this.history.push({ role: 'assistant', content: '(The previous request ended before an answer was given.)' });
    }
    this.history.push({ role: 'user', content });
    this.turnStartIndex = this.history.length - 1;
    this.userJournal.push({ kind: 'request', text });
  }

  /**
   * Adds an extension note as a user turn. When the last message is already a user turn it is appended to it,
   * because chat templates such as Mistral's or Gemma's reject two user messages in a row.
   */
  private pushUserNote(text: string): void {
    const last = this.history[this.history.length - 1];
    if (last?.role === 'user' && typeof last.content === 'string') last.content = `${last.content}

${text}`;
    else if (last?.role === 'user' && Array.isArray(last.content)) last.content = [...last.content, { type: 'text', text }];
    else this.history.push({ role: 'user', content: text });
  }

  private drainGuidance(): void {
    if (this.guidanceQueue.length === 0) return;
    const guidance = this.guidanceQueue.splice(0).join('\n');
    this.userJournal.push({ kind: 'guidance', text: guidance });
    // A user turn (never appended to a tool result), so microcompaction can never clear it.
    this.pushUserNote(`<system-reminder>The user sent the following message while you were working:\n${guidance}\nTake it into account in your next step.</system-reminder>`);
  }

  private toolsForMode(mode: ChatMode): ToolDefinition[] {
    if (this.subagentType === 'explore') return ARZENO_TOOL_SCHEMAS.filter((tool) => EXPLORE_TOOL_NAMES.includes(tool.name));
    if (this.subagentType === 'general-purpose') {
      return [...ARZENO_TOOL_SCHEMAS.filter((tool) => !['task', 'todo_write', 'ask_user', 'install_skill', 'search_skills', 'goal', 'schedule'].includes(tool.name)), ...this.offeredAdditionalTools()];
    }
    // Ask: answer questions about the code. The model may read and search the workspace, never change it.
    // (Without any tool it kept "announcing" reads it could not do, and some servers then buffered its output.)
    if (mode === 'ask') return ARZENO_TOOL_SCHEMAS.filter((tool) => ASK_MODE_TOOLS.includes(tool.name));
    if (mode === 'plan' || mode === 'builtin:explore' || mode === 'builtin:review') {
      const readOnly = ARZENO_TOOL_SCHEMAS.filter((tool) => READ_ONLY_MODE_TOOLS.includes(tool.name)).map((tool) => tool.name === 'task' ? READ_ONLY_TASK_SCHEMA : tool);
      return mode === 'plan' && this.canApprovePlans ? [...readOnly, EXIT_PLAN_MODE_SCHEMA] : readOnly;
    }
    if (mode === 'builtin:test' || mode === 'builtin:webtest') {
      // Verification and web testing run commands (tests, the dev server) and use the browser, but edit nothing.
      return ARZENO_TOOL_SCHEMAS.filter((tool) => [...READ_ONLY_MODE_TOOLS, 'run_terminal', 'shell_output', 'kill_shell'].includes(tool.name));
    }
    if (mode === 'builtin:lite') {
      // Lite: a shell, the browser and page fetching (plus apply_patch where shell quoting makes edits fragile); nothing else.
      const names = ['run_terminal', 'shell_output', 'kill_shell', 'browser', 'web_fetch', ...(process.platform === 'win32' ? ['apply_patch'] : [])];
      return ARZENO_TOOL_SCHEMAS.filter((tool) => names.includes(tool.name));
    }
    return [...ARZENO_TOOL_SCHEMAS.filter((tool) => !this.isHiddenBuiltin(tool.name)), ...this.offeredAdditionalTools()];
  }

  private isHiddenBuiltin(name: string): boolean {
    return this.settings.deferRareTools !== false && RARE_BUILTIN_TOOLS.includes(name) && !this.foundDeferredTools.has(name);
  }

  /** MCP tools shown to the model: the direct ones, the deferred ones it has found, and tool_search while some remain hidden. */
  private offeredAdditionalTools(): ToolDefinition[] {
    const hidden = this.additionalTools.filter((tool) => tool.deferred && !this.foundDeferredTools.has(tool.name));
    const shown = this.additionalTools.filter((tool) => !tool.deferred || this.foundDeferredTools.has(tool.name));
    const hiddenBuiltins = ARZENO_TOOL_SCHEMAS.filter((tool) => this.isHiddenBuiltin(tool.name)).map((tool) => tool.name);
    if (!hidden.length && !hiddenBuiltins.length) return shown;
    const hint = hiddenBuiltins.length ? ` Not listed yet: ${hiddenBuiltins.join(', ')}${hidden.length ? ' and MCP tools' : ''}.` : '';
    return [...shown, { ...TOOL_SEARCH_SCHEMA, description: TOOL_SEARCH_SCHEMA.description + hint }];
  }

  private searchDeferredTools(query: string): ToolResult {
    const words = String(query || '').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1);
    const hidden: ToolDefinition[] = [
      ...ARZENO_TOOL_SCHEMAS.filter((tool) => this.isHiddenBuiltin(tool.name)),
      ...this.additionalTools.filter((tool) => tool.deferred && !this.foundDeferredTools.has(tool.name))
    ];
    const scored = hidden
      .map((tool) => {
        const text = `${tool.name} ${tool.description}`.toLowerCase();
        return { tool, score: words.reduce((sum, word) => sum + (text.includes(word) ? (tool.name.toLowerCase().includes(word) ? 2 : 1) : 0), 0) };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
    if (!scored.length) return { success: true, output: `No hidden tool matches "${query}". ${hidden.length} hidden tools remain; try other keywords.` };
    for (const { tool } of scored) this.foundDeferredTools.add(tool.name);
    this.deferredToolsFound = true;
    const lines = scored.map(({ tool }) => `- ${tool.name}: ${tool.description.split('\n')[0].slice(0, 200)}`);
    return { success: true, output: `Now available to call:\n${lines.join('\n')}` };
  }

  // ===== Model calls =====

  private async requestModel(systemPrompt: string, tools: ToolDefinition[], callbacks: AgentCallbacks, reasoningOverride?: ChatRequest['reasoning']): Promise<ChatCompletionResponse | undefined> {
    const contextBudget = this.resolveContextBudget();
    const request: ChatRequest & { messages: ChatMessage[] } = {
      messages: [{ role: 'system' as const, content: systemPrompt }, ...prepareImagesForModel(this.history, resolveModelVision(this.settings))] as ChatMessage[],
      temperature: this.settings.temperature,
      repeat_penalty: this.settings.repeatPenalty,
      max_tokens: resolveOutputTokenBudget(contextBudget),
      reasoning: reasoningOverride || this.settings.reasoning || 'auto'
    };
    let contextRetryDone = false;
    // Runaway-reasoning guard (streaming only, where the reasoning is seen as it grows): a model that thinks for
    // thousands of tokens, or drafts whole files in its thinking, is stopped and asked again without reasoning,
    // instead of spending minutes until the output limit cuts it off with nothing to show.
    let guardTokens = tools.length > 0 && request.reasoning !== 'off' ? runawayReasoningLimit(request.max_tokens || 4000, request.reasoning) : 0;
    // Part-size guard: a write_file part that runs well past the lines asked for per call is stopped and its
    // complete lines saved, as at the output limit but minutes sooner (models ignore the part size and write the
    // whole file until the limit cuts it off).
    const partStopLines = tools.some((tool) => tool.name === 'write_file') ? partStopLinesFor(request.max_tokens || 4000) : 0;
    for (let attempt = 0; ; attempt++) {
      if (this.stopRequested) return undefined;
      const startedAt = Date.now();
      this.liveRequest = { startedAt, reply: '', reasoning: '', status: attempt > 0 ? `retry ${attempt + 1}` : '' };
      const requestAbort = new AbortController();
      const forwardAbort = () => requestAbort.abort();
      this.abortController?.signal.addEventListener('abort', forwardAbort, { once: true });
      let runaway: RunawayReasoning | undefined;
      // The user sent a message while the model was reasoning or writing a reply: the request is stopped and sent again with it.
      let interrupted = false;
      let checkedAt = 0;
      let lastProgress: ToolCallProgress | undefined;
      let partCheckedAt = 0;
      let oversized: { id?: string; raw: string; lines: number; content: string; reasoning: string } | undefined;
      // The reasoning streamed so far: closed with a final update once the request ends, however it ends,
      // so the next request's reasoning starts a new thinking entry instead of overwriting this one.
      let streamedReasoning = '';
      const endThinking = () => {
        if (streamedReasoning) callbacks.onThinking?.(streamedReasoning, false);
        streamedReasoning = '';
      };
      try {
        this.transcript.append('MODEL REQUEST', { request, tools: tools.map((tool) => tool.name) });
        const stream = this.settings.streamResponses && !!this.provider.invokeStreamAsync && !this.subagentType;
        const response = stream
          ? await this.provider.invokeStreamAsync!(request, tools, (content, metrics, reasoning, toolProgress) => {
            // After Stop, text still arriving from the server is not shown.
            if (this.stopRequested) return;
            if (metrics) callbacks.onMetrics?.(metrics);
            // Reported about every 100 tokens, or when the tool or its file changes.
            if (toolProgress && (toolProgress.name !== lastProgress?.name || toolProgress.target !== lastProgress?.target || toolProgress.tokens - (lastProgress?.tokens ?? 0) >= 100)) {
              lastProgress = toolProgress;
              // The raw arguments stay here: they can be tens of KB and the UI shows only the name, file and size.
              callbacks.onToolProgress?.({ name: toolProgress.name, ...(toolProgress.target ? { target: toolProgress.target } : {}), tokens: toolProgress.tokens });
            }
            const raw = toolProgress?.name === 'write_file' ? toolProgress.arguments : undefined;
            if (partStopLines && raw && !oversized) {
              if (raw.length < partCheckedAt) partCheckedAt = 0; // a new call
              if (raw.length - partCheckedAt >= 2000) {
                partCheckedAt = raw.length;
                const lines = countEscapedLines(raw);
                if (lines > partStopLines) {
                  oversized = { id: toolProgress!.id, raw, lines, content, reasoning: reasoning || '' };
                  requestAbort.abort();
                }
              }
            }
            if (this.liveRequest) {
              if (reasoning) this.liveRequest.reasoning = reasoning;
              if (content) this.liveRequest.reply = content;
            }
            if (reasoning) {
              streamedReasoning = reasoning;
              callbacks.onThinking?.(reasoning, true);
            }
            if (content) callbacks.onAgentMessage?.(content, true);
            // A message from the user waits for the next request, which can be minutes away for a model that reasons
            // at length: stop this one now and ask again with the message. Never while a tool call is being written.
            if (!interrupted && this.guidanceQueue.length > 0 && !toolProgress && !lastProgress && (reasoning || content)) {
              interrupted = true;
              requestAbort.abort();
            }
            // Checked every ~2000 characters, not on every token: the reasoning can grow to hundreds of KB.
            if (guardTokens && !runaway && reasoning && !content && reasoning.length - checkedAt >= 2000) {
              checkedAt = reasoning.length;
              runaway = detectRunawayReasoning(reasoning, guardTokens);
              if (runaway) requestAbort.abort();
            }
          }, requestAbort.signal)
          : await this.provider.invokeAsync(request, tools, requestAbort.signal);
        this.liveRequest = undefined;
        endThinking();
        this.transcript.append('MODEL RESPONSE', response);
        response.metrics ??= this.estimateMetrics(request.messages, response.content || '', Date.now() - startedAt);
        this.lastMetrics = response.metrics;
        this.calibrate(request.messages, tools, response.metrics);
        this.sessionCostUsd += response.metrics.costUsd || 0;
        // Telemetry: one JSONL line per model request (tokens, cost), best-effort like the audit log.
        this.telemetry.recordModel({
          host: this.hostName || 'arzeno',
          project: path.basename(this.projectRoot),
          conversationId: this.conversationId || '',
          provider: this.provider.providerName,
          model: this.provider.modelId,
          durationMs: Date.now() - startedAt,
          promptTokens: response.metrics.promptTokens,
          completionTokens: response.metrics.completionTokens,
          costUsd: response.metrics.costUsd,
          sessionCostUsd: this.sessionCostUsd
        });
        callbacks.onMetrics?.(response.metrics);
        if (response.reasoning && !stream) callbacks.onThinking?.(response.reasoning, false);
        return response;
      } catch (error: any) {
        this.liveRequest = undefined;
        const stoppedReasoning = streamedReasoning;
        endThinking();
        if (interrupted && !this.stopRequested && !this.abortController?.signal.aborted) {
          this.transcript.append('GUIDANCE INTERRUPT', { reasoningChars: stoppedReasoning.length });
          callbacks.onThinking?.('A message from you arrived: starting this step again with it.');
          this.drainGuidance();
          request.messages = [{ role: 'system', content: systemPrompt }, ...prepareImagesForModel(this.history, resolveModelVision(this.settings))] as ChatMessage[];
          continue;
        }
        if (oversized && !this.stopRequested && !this.abortController?.signal.aborted) {
          // Handled like a reply cut off at the output limit: the run saves the complete lines and asks for the rest.
          const response: ChatCompletionResponse = {
            content: oversized.content,
            tool_calls: [{ id: oversized.id || `call_${Date.now().toString(36)}`, name: 'write_file', parameters: {}, invalidArguments: true, rawArguments: oversized.raw }],
            stop_reason: 'length',
            ...(oversized.reasoning ? { reasoning: oversized.reasoning } : {}),
            partCutAtLines: oversized.lines
          };
          response.metrics = this.estimateMetrics(request.messages, oversized.content + oversized.reasoning + oversized.raw, Date.now() - startedAt);
          this.transcript.append('PART TOO LONG', { lines: oversized.lines, stopAt: partStopLines });
          this.transcript.append('MODEL RESPONSE', response);
          this.lastMetrics = response.metrics;
          this.sessionCostUsd += response.metrics.costUsd || 0;
          callbacks.onMetrics?.(response.metrics);
          return response;
        }
        if (runaway && !this.stopRequested && !this.abortController?.signal.aborted) {
          const reason = runaway === 'code'
            ? 'it was writing code in its thinking instead of in a tool call'
            : `it thought for more than ~${guardTokens} tokens without answering or calling a tool`;
          this.transcript.append('RUNAWAY REASONING', { reason: runaway, reasoningChars: checkedAt, reasoning: stoppedReasoning.slice(-20000) });
          callbacks.onThinking?.(`Stopped the model's reasoning: ${reason}. Asking again with reasoning turned off.`);
          this.pushUserNote(`<system-reminder>Your previous reply was stopped because ${reason}; that reasoning was discarded and nothing was done. Think only briefly. Do not draft code or file contents in your reasoning: write them directly as the arguments of the tool call (write_file, edit_file). For a large file, write the first part with write_file, then each next part with write_file and append: true, one part per call.</system-reminder>`);
          request.messages = [{ role: 'system', content: systemPrompt }, ...prepareImagesForModel(this.history, resolveModelVision(this.settings))] as ChatMessage[];
          request.reasoning = 'off';
          guardTokens = 0;
          continue;
        }
        this.transcript.append('MODEL ERROR', error instanceof Error ? { message: error.message } : error);
        if (this.stopRequested || this.abortController?.signal.aborted) return undefined;
        const message = error?.message || String(error);
        const isContextError = /context (?:length|window|size)|maximum context|too long|maximum.*tokens|token limit|prompt is too long|exceeds.*(?:context|tokens|limit)/i.test(message);
        if (isContextError) {
          if (!contextRetryDone) {
            contextRetryDone = true;
            callbacks.onThinking?.('The request exceeded the model context. Compacting the conversation and retrying...');
            await this.compact(callbacks, true);
            request.messages = [{ role: 'system', content: systemPrompt }, ...this.history];
            continue;
          }
          // Compaction already ran but the context is still too large (e.g. a very large pasted file):
          // retrying would just fail again, so report a clear error instead of looping.
          callbacks.onError?.(`The conversation is still larger than the model's context window (${message}). Start a new conversation, or increase the context window in Settings, then retry.`);
          callbacks.onStatus?.('error');
          return undefined;
        }
        // A chat template that does not accept the reasoning level (llama.cpp: "Unknown reasoning_effort: none"):
        // retry once with the server's default instead of failing the run.
        if (request.reasoning && request.reasoning !== 'auto' && /reasoning_effort|enable_thinking|chat_template_kwargs|\breasoning\b/i.test(message)) {
          callbacks.onThinking?.(`The server did not accept the reasoning level "${request.reasoning}" (${message.slice(0, 160)}); retrying with the server's default.`);
          request.reasoning = 'auto';
          continue;
        }
        const isRateLimit = /\b429\b|rate limit|too many requests|overloaded|\b529\b|\b503\b/i.test(message);
        if (attempt >= MAX_PROVIDER_RETRIES) {
          callbacks.onError?.(`Provider error after ${attempt + 1} attempts: ${message}`);
          callbacks.onStatus?.('error');
          return undefined;
        }
        const delay = Math.min(30000, (isRateLimit ? 4000 : 1000) * 2 ** attempt);
        callbacks.onThinking?.(`Provider error (${message.slice(0, 200)}). Retrying in ${Math.round(delay / 1000)}s (attempt ${attempt + 2}/${MAX_PROVIDER_RETRIES + 1})...`);
        await this.sleep(delay);
      } finally {
        this.abortController?.signal.removeEventListener('abort', forwardAbort);
        if (lastProgress) callbacks.onToolProgress?.(undefined);
      }
    }
  }

  private estimateMetrics(messages: ChatMessage[], content: string, durationMs: number): GenerationMetrics {
    const promptTokens = estimateTokens(messages);
    const completionTokens = estimateTokens([{ role: 'assistant', content }]);
    return { tokens: completionTokens, durationMs, tokensPerSecond: completionTokens / Math.max(durationMs / 1000, 0.001), promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, promptTokensEstimated: true };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.abortController?.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }

  /**
   * The write_file call among `cut` whose complete lines can be saved, as a call to run in its place. A cut-off
   * rewrite (no append) of a file already saved this way is not salvaged: it is most likely the continuation
   * written without append: true, and saving it would replace the first part.
   */
  private salvageCutWrite(cut: ToolCall[], maxTokens: number, partCut?: number): SalvagedWrite | undefined {
    for (const call of cut) {
      // A file written through the shell (cat > file << 'EOF') is saved the same way, as a write_file.
      const viaTerminal = call.name === 'run_terminal';
      if ((call.name !== 'write_file' && !viaTerminal) || !call.rawArguments) continue;
      const partial = viaTerminal ? parsePartialHeredoc(call.rawArguments) : parsePartialWrite(call.rawArguments);
      if (!partial?.filePath) continue;
      // Lines kept from an earlier pathless cut belong in front of these, in the same file.
      if (!viaTerminal && this.pendingPart && !partial.append && continuesPart(partial.content, this.pendingPart.content, partial.filePath)) {
        partial.content = appendText(this.pendingPart.content, partial.content);
        this.pendingPart = undefined;
      }
      if (!partial.append && this.salvagedFiles.has(partial.filePath)) continue;
      return {
        call: { id: call.id, name: 'write_file', parameters: { file_path: partial.filePath, ...(partial.append ? { append: true } : {}), content: partial.content } },
        filePath: partial.filePath,
        append: partial.append,
        lines: partial.content.replace(/\r?\n$/, '').split(/\r?\n/).length,
        tail: partial.content,
        maxTokens,
        ...(partCut ? { partCut } : {}),
        ...(viaTerminal ? { viaTerminal } : {})
      };
    }
    return undefined;
  }

  /**
   * Keeps the complete lines of a write_file cut off before its file_path, adding them to lines kept from an
   * earlier cut when this one continues them. Undefined when there is no such call or no complete line.
   */
  private keepPathlessPart(cut: ToolCall[], maxTokens: number, partCut?: number): PendingPart | undefined {
    for (const call of cut) {
      if (call.name !== 'write_file' || !call.rawArguments) continue;
      const partial = parsePartialWrite(call.rawArguments);
      if (!partial || partial.filePath) continue;
      const earlier = this.pendingPart;
      const content = earlier && continuesPart(partial.content, earlier.content)
        ? appendText(earlier.content, partial.content)
        : partial.content;
      this.pendingPart = { content, append: partial.append || !!earlier?.append, lines: lineCount(content), maxTokens, ...(partCut ? { partCut } : {}) };
      return this.pendingPart;
    }
    return undefined;
  }

  /**
   * Puts the kept lines in front of the next write_file's content. A write that starts like the kept lines, or
   * like a whole file, is the whole file written again, so they are dropped; any other call is left as it is.
   */
  private mergePendingPart(call: ToolCall, callbacks: AgentCallbacks): ToolCall {
    const kept = this.pendingPart;
    if (!kept || call.name !== 'write_file' || typeof call.parameters?.content !== 'string') return call;
    this.pendingPart = undefined;
    const filePath = typeof call.parameters.file_path === 'string' ? call.parameters.file_path : '';
    if (!continuesPart(call.parameters.content, kept.content, filePath)) return call;
    callbacks.onThinking?.(`Writing the ${kept.lines} lines kept from the cut-off reply to ${call.parameters.file_path}, followed by the new part.`);
    return {
      ...call,
      parameters: { ...call.parameters, ...(kept.append ? { append: true } : {}), content: appendText(kept.content, call.parameters.content) }
    };
  }

  private normalizeToolCalls(response: ChatCompletionResponse, allowedNames: string[]): ToolCall[] {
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

  // ===== Tool execution =====

  private async executeToolCalls(allCalls: ToolCall[], callbacks: AgentCallbacks, mode: ChatMode): Promise<ToolRun[]> {
    const runs: ToolRun[] = [];
    const calls = allCalls.slice(0, MAX_TOOL_CALLS_PER_RESPONSE);
    const skipped = allCalls.slice(MAX_TOOL_CALLS_PER_RESPONSE);
    if (skipped.length > 0) {
      callbacks.onThinking?.(`The model requested ${allCalls.length} tool calls at once; running the first ${MAX_TOOL_CALLS_PER_RESPONSE}.`);
      for (const call of skipped) {
        runs.push({ call, result: { success: false, output: '', error: `Not executed: at most ${MAX_TOOL_CALLS_PER_RESPONSE} tool calls are run per response. Review the results above first, then request only what you still need, using glob or list_directory to find real file names instead of guessing.` } });
      }
    }
    // Read-only explore sub-agents need no approvals and touch nothing, so several of them run at the same time,
    // unless the server runs one request at a time (llama.cpp -np 1): then they would only evict each other's cache.
    const parallelModel = calls.filter((call) => call.name === 'task').length > 1 ? ((await this.provider.parallelSlots?.()) ?? 2) > 1 : true;
    const concurrent = (call: ToolCall) => ARZENO_CONCURRENCY_SAFE_TOOLS.has(call.name)
      || (parallelModel && call.name === 'task' && !this.subagentType && this.resolveSubagentType(call, mode) === 'explore');
    let index = 0;
    while (index < calls.length && !this.stopRequested) {
      if (concurrent(calls[index])) {
        const batch: ToolCall[] = [];
        while (index < calls.length && concurrent(calls[index])) batch.push(calls[index++]);
        const results = await Promise.all(batch.map((call) => this.runOneTool(call, callbacks, mode)));
        batch.forEach((call, position) => runs.push({ call, result: results[position] }));
      } else {
        const call = calls[index++];
        runs.push({ call, result: await this.runOneTool(call, callbacks, mode) });
      }
    }
    // Every tool call in the assistant message needs a matching tool result, even when the run was interrupted.
    const listedFolders = new Set<string>();
    const canSeeImages = resolveModelVision(this.settings) === true;
    const roundContents = new Map<string, string>();
    for (const call of allCalls) {
      const run = runs.find((item) => item.call.id === call.id);
      if (run) roundContents.set(call.id, run.result.success ? run.result.output : run.result.error || '');
    }
    const safeIds = new Set(allCalls.filter((call) => ARZENO_CONCURRENCY_SAFE_TOOLS.has(call.name)).map((call) => call.id));
    const deferredResults = this.deferredResults(roundContents, safeIds);
    for (const call of allCalls) {
      const run = runs.find((item) => item.call.id === call.id);
      let content = run
        ? (run.result.success ? run.result.output : `Error: ${run.result.error || 'Tool failed.'}`)
        : 'Error: Tool call was not executed because the user interrupted the request.';
      if (run?.result.images?.length && !canSeeImages) {
        content += '\n(The image was not shown to you: the current model does not accept images, or it is not known to. Read pages with the browser snapshot action instead.)';
      }
      // Several guessed paths in the same folder: show that folder's listing only once.
      content = content.replace(/\nThe folder (\S+) contains: [^\n]*/, (listing, folder: string) => {
        if (listedFolders.has(folder)) return `\n(See the listing of ${folder} above.)`;
        listedFolders.add(folder);
        return listing;
      });
      if (deferredResults.has(call.id)) {
        content = "Not shown: the results of the calls before this one already fill the context window. Nothing is lost: call this again (alone or with fewer other calls) to get it.";
      }
      this.history.push({ role: 'tool', content: content || '(no output)', tool_call_id: call.id, name: call.name });
    }
    // Lite mode: the model manages its own work, so it sees a meter after each round (context use and time).
    if (this.modeLabel === 'lite' && runs.length > 0) {
      const used = Math.round(estimateTokens(this.history) / 1000);
      const window = Math.round(this.getContextWindow() / 1000);
      const last = this.history[this.history.length - 1];
      if (last && last.role === 'tool') last.content += `\n[meter: context ~${used}K${window ? ` of ${window}K` : ''} tokens, ${Math.round((Date.now() - this.runStartedAt) / 1000)}s elapsed]`;
    }
    const images = runs.flatMap((run) => (run.result.images || []).map((image) => ({ tool: run.call.name, ...image })));
    const imageMessage = canSeeImages ? toolImagesMessage(images) : undefined;
    if (imageMessage) {
      this.history.push(imageMessage);
      // Older screenshots leave the history itself (not only the request), so they do not pile up in memory.
      this.history = prepareImagesForModel(this.history, true);
    }
    return runs;
  }

  private async runOneTool(call: ToolCall, callbacks: AgentCallbacks, mode: ChatMode): Promise<ToolResult> {
    const filePath = typeof call.parameters.file_path === 'string' ? call.parameters.file_path : undefined;
    const validationError = this.validate(call);
    if (validationError) {
      this.consecutiveFailures++;
      callbacks.onToolLog?.(call.name, `Error: ${validationError}`, filePath);
      return { success: false, output: '', error: validationError };
    }

    // A shell command is the same command whatever the model writes in its description (it rewords it each time when it loops).
    const identity = call.name === 'run_terminal' ? { ...call.parameters, description: undefined } : call.parameters;
    const signature = `${call.name}:${JSON.stringify(identity)}`;
    // The browser shows a page that changes between two identical calls (a screenshot returns the same text whatever the image): never a repeat.
    const previous = this.callCounts.get(signature);
    const shell = call.name === 'run_terminal';
    const repeatLimit = shell ? MAX_IDENTICAL_SHELL_CALLS : MAX_IDENTICAL_CALLS;
    if (previous && previous.count >= repeatLimit - 1 && call.name !== 'shell_output' && call.name !== 'browser' && (!shell || previous.generation === this.stateGeneration)) {
      if (!this.isResultVisible(previous.toolCallId)) {
        // The earlier result was cleared by compaction, so the model cannot "use the earlier result": let it run again.
        this.callCounts.delete(signature);
      } else {
        // Never answer with a bare error: repeat the earlier result so a looping model always has the data it asked for.
        const repeated = previous.lastResult.length > MAX_REPEATED_RESULT_CHARS
          ? `${previous.lastResult.slice(0, MAX_REPEATED_RESULT_CHARS)}\n...[truncated]`
          : previous.lastResult;
        const message = `This exact ${call.name} call was already made ${previous.count} times in this request with the same result, shown again below. Do not call it again: use this result and move on to the next step (read a specific file, search for something else, or answer the user).\n\n${repeated}`;
        this.consecutiveFailures++;
        if (previous.count >= 3 && previous.count % 3 === 0) {
          callbacks.onThinking?.(`You have made this same ${call.name} call ${previous.count} times with an unchanged result. Stop repeating it: use the result above and take a different step.`);
        }
        callbacks.onToolLog?.(call.name, `Repeated call: returned the earlier result again (${previous.count}x).`, filePath);
        return { success: false, output: '', error: message };
      }
    }

    const denial = await this.checkPermission(call, callbacks, mode);
    if (denial) {
      callbacks.onToolLog?.(call.name, `Error: ${denial}`, filePath);
      return { success: false, output: '', error: denial };
    }

    if (hooksFor(this.settings.hooks, 'PreToolUse', call.name).length > 0) {
      const hook = await runHooks(this.settings.hooks, 'PreToolUse', { tool_name: call.name, tool_input: call.parameters }, this.projectRoot, call.name);
      hook.warnings.forEach((warning) => callbacks.onThinking?.(warning));
      if (hook.blocked) {
        const message = `A PreToolUse hook blocked this ${call.name} call: ${hook.blocked}`;
        callbacks.onToolLog?.(call.name, `Error: ${message}`, filePath);
        return { success: false, output: '', error: message };
      }
    }

    callbacks.onToolLog?.(call.name, 'Executing...', filePath);
    log(`arzeno tool: ${call.name}`);
    const toolStartedAt = Date.now();
    let result: ToolResult;
    try {
      if (call.name === 'ask_user') result = await this.askUser(call, callbacks);
      else if (call.name === 'exit_plan_mode') result = await this.exitPlanMode(call, callbacks, mode);
      else if (call.name === 'task') result = await this.runSubagent(call, callbacks, mode);
      else if (call.name === 'tool_search') result = this.searchDeferredTools(String(call.parameters?.query || ''));
      else result = await this.withToolTimeout(call, (signal) => {
        if (this.additionalTools.some((tool) => tool.name === call.name) && this.additionalToolExecutor) {
          return this.additionalToolExecutor(call).then((value) => value || { success: false, output: '', error: `No executor available for ${call.name}.` });
        }
        return this.executor.execute(call, signal);
      });
    } catch (error: any) {
      result = { success: false, output: '', error: error?.message || String(error) };
    }
    // Telemetry: one JSONL line per tool run (latency, success), best-effort like the audit log.
    this.telemetry.recordTool({
      host: this.hostName || 'arzeno',
      project: path.basename(this.projectRoot),
      conversationId: this.conversationId || '',
      tool: call.name,
      durationMs: Date.now() - toolStartedAt,
      success: result.success,
      outcome: result.error?.includes('did not finish within') ? 'timeout' : result.success ? 'ok' : 'error'
    });

    // Terminal noise (colour codes, progress redraws, repeated lines) is removed first, so less is spilled and kept.
    if (this.settings.compactToolOutput !== false) {
      if (result.success) result = { ...result, output: compactToolOutput(call.name, result.output) };
      else if (result.error) result = { ...result, error: compactToolOutput(call.name, result.error) };
    }

    // A very long result is saved to a file and replaced by its start and end, with the path to read the rest from.
    const spilled = spillLargeOutput(call.name, result.success ? result.output : (result.error || ''), this.settings.spillThresholdChars);
    if (spilled.file) result = result.success ? { ...result, output: spilled.text } : { ...result, error: spilled.text };

    if (hooksFor(this.settings.hooks, 'PostToolUse', call.name).length > 0) {
      const hook = await runHooks(this.settings.hooks, 'PostToolUse', { tool_name: call.name, tool_input: call.parameters, tool_response: { success: result.success, output: result.success ? result.output.slice(0, 4000) : result.error }, file_path: result.filePath }, this.projectRoot, call.name);
      hook.warnings.forEach((warning) => callbacks.onThinking?.(warning));
      const extra = hook.blocked || hook.output;
      if (extra) {
        const note = `

[Hook output after ${call.name}]
${extra}`;
        result = result.success ? { ...result, output: result.output + note } : { ...result, error: (result.error || '') + note };
      }
    }

    const resultText = result.success ? result.output : `Error: ${result.error || 'Tool failed.'}`;
    const record = this.callCounts.get(signature);
    // A sub-agent report is different text every time, so for task an identical prompt counts as a repeat by itself
    // (otherwise a model that cannot get what it wants relaunches the same sub-agent until the step limit).
    const sameOutcome = !!record && (record.lastResult === resultText || call.name === 'task');
    // A shell command that printed the same as last time with nothing changed since changed nothing itself either.
    const unchanged = STATE_PRESERVING_TOOLS.has(call.name) || (shell && sameOutcome && record!.generation === this.stateGeneration);
    if (!unchanged) this.stateGeneration++;
    this.callCounts.set(signature, {
      count: sameOutcome && (!shell || unchanged) ? record!.count + 1 : 1,
      lastResult: resultText,
      toolCallId: call.id,
      generation: this.stateGeneration
    });
    this.consecutiveFailures = result.success ? 0 : this.consecutiveFailures + 1;
    this.stepsSinceTodoWrite = call.name === 'todo_write' ? 0 : this.stepsSinceTodoWrite + 1;

    this.trackRereads(call, result);
    const display = call.name === 'todo_write' && result.success
      ? formatTodos(this.executor.getTodos())
      : call.name === 'task'
        ? `${subagentLabel(call)}\n\n${resultText}`
      : call.name === 'exit_plan_mode'
        ? `${result.success ? 'Plan approved' : 'Plan not approved'}\n\n${String(call.parameters.plan || '')}`
      : call.name === 'run_terminal' && typeof call.parameters.command === 'string'
        ? `$ ${call.parameters.command.replace(/\r?\n/g, '\n$ ')}\n${resultText}`
        : call.name === 'grep' && typeof call.parameters.pattern === 'string' && result.success
          ? `${resultText.split('\n')[0]} · /${call.parameters.pattern}/\n${resultText.split('\n').slice(1).join('\n')}`
          : resultText;
    callbacks.onToolLog?.(call.name, display, result.filePath || filePath);
    if (result.success && result.changes) result.changes.forEach((change) => callbacks.onFileChange?.(change));
    else if (result.success && result.change) callbacks.onFileChange?.(result.change);
    return result;
  }

  /**
   * Stops a tool call that does not end by itself after toolTimeoutSeconds (a hung MCP server, a page that never
   * loads), so the run gets an error to react to instead of waiting forever. Shell commands keep their own timeout.
   */
  private async withToolTimeout(call: ToolCall, run: (signal: AbortSignal | undefined) => Promise<ToolResult>): Promise<ToolResult> {
    const seconds = this.settings.toolTimeoutSeconds ?? 600;
    const parent = this.abortController?.signal;
    if (seconds <= 0 || call.name === 'run_terminal' || call.name === 'terminal') return run(parent);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    parent?.addEventListener('abort', onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<ToolResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ success: false, output: '', error: `${call.name} did not finish within ${seconds} seconds and was stopped. Try a smaller request or another approach.` });
        }, seconds * 1000);
      });
      return await Promise.race([run(controller.signal), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
      parent?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * What happens when the model gives a final answer: a Stop hook may send it back to work (exit code 2), and an
   * active goal keeps it going until the goal is complete, blocked or paused. Returns the instruction to continue
   * with, or undefined when the run may end.
   */
  private async continuationAfterAnswer(callbacks: AgentCallbacks): Promise<string | undefined> {
    if (this.subagentType) return undefined;
    if (hooksFor(this.settings.hooks, 'Stop').length > 0 && this.stopHookRuns < 2) {
      const hook = await runHooks(this.settings.hooks, 'Stop', { stop_hook_active: this.stopHookRuns > 0 }, this.projectRoot);
      hook.warnings.forEach((warning) => callbacks.onThinking?.(warning));
      if (hook.blocked) {
        this.stopHookRuns++;
        callbacks.onThinking?.('A Stop hook asked the agent to continue.');
        return `A Stop hook says you are not done yet:
${hook.blocked}
Fix this, then give your final answer.`;
      }
    }
    const goal = this.executor.activeGoal();
    if (goal && this.goalRounds < MAX_GOAL_ROUNDS) {
      this.goalRounds++;
      callbacks.onThinking?.(`The goal is not complete yet; continuing (${this.goalRounds}/${MAX_GOAL_ROUNDS}).`);
      return `The goal is still active: ${goal}
Continue working toward it with the tools. When it is met and verified, call goal with action "complete"; if you need something only the user can give, call goal with action "blocked" and say what you need.`;
    }
    return undefined;
  }

  private trackRereads(call: ToolCall, result: ToolResult): void {
    if (!result.success || typeof call.parameters.file_path !== 'string') return;
    let key: string;
    try {
      key = this.executor.resolve(call.parameters.file_path).toLowerCase();
    } catch {
      return;
    }
    if (call.name === 'read_file') {
      // A big file read in sections is not a loop: only a read of lines already read counts.
      const start = Math.max(1, Number(call.parameters.offset) || 1);
      const end = start + (Number(call.parameters.limit) > 0 ? Number(call.parameters.limit) : 2000) - 1;
      const earlier = this.readsSinceEdit.get(key) || [];
      if (earlier.some(([from, to]) => start <= to && end >= from)) this.repeatedReads++;
      earlier.push([start, end]);
      this.readsSinceEdit.set(key, earlier);
      if (this.repeatedReads > MAX_REPEATED_READS) {
        this.pendingForcedAnswer = 'You keep re-reading files you already read in this request.';
      }
    } else if (['edit_file', 'write_file', 'multi_replace_string_in_file', 'delete_file'].includes(call.name)) {
      this.readsSinceEdit.delete(key);
    }
  }

  private validate(call: ToolCall): string | undefined {
    if (call.parameters.__invalid_json !== undefined) return `InputValidationError: the arguments for ${call.name} were not valid JSON. Send a JSON object matching the tool schema.`;
    const schema = [...ARZENO_TOOL_SCHEMAS, EXIT_PLAN_MODE_SCHEMA, TOOL_SEARCH_SCHEMA, ...this.additionalTools].find((tool) => tool.name === call.name);
    if (!schema) return `Unknown tool: ${call.name}. Use only the tools in your tool definitions.`;
    if (this.allowedToolNames.size > 0 && !this.allowedToolNames.has(call.name)) {
      return `${call.name} is not available in ${this.modeLabel} mode. Use only the tools in your current tool definitions${this.modeLabel === 'plan' ? ', and present your plan instead of making changes' : ''}.`;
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

  /** Returns an error message when the call must not run, or undefined when it may proceed. */
  private async checkPermission(call: ToolCall, callbacks: AgentCallbacks, mode: ChatMode): Promise<string | undefined> {
    const readOnlyMode = mode === 'plan' || mode === 'ask' || mode === 'builtin:explore' || mode === 'builtin:review' || this.subagentType === 'explore';
    let readOnly = ARZENO_READ_ONLY_TOOLS.has(call.name);
    if (call.name === 'run_terminal') {
      const assessment = this.executor.assessCommand(String(call.parameters.command || ''));
      if (assessment.decision === 'deny') return `Command refused for safety: ${assessment.reason}`;
      readOnly = assessment.decision === 'readonly' && call.parameters.run_in_background !== true;
    }
    if (call.name === 'terminal') {
      readOnly = ['read', 'list'].includes(String(call.parameters.action));
      if (call.parameters.action === 'send') {
        const assessment = this.executor.assessCommand(String(call.parameters.input || ''));
        if (assessment.decision === 'deny') return `Command refused for safety: ${assessment.reason}`;
      }
    }
    if (call.name === 'worktree') readOnly = call.parameters.action === 'list';
    if (call.name === 'schedule') readOnly = call.parameters.action === 'list';
    const browserKind = call.name === 'browser' ? browserActionKind(call.parameters) : undefined;
    if (browserKind) readOnly = browserKind === 'read';
    // Read-only modes may still look things up on the web (open and read pages), but not click or type on sites.
    if (readOnlyMode && !readOnly && call.name !== 'web_fetch' && call.name !== 'web_search' && browserKind !== 'navigate') {
      return `${call.name} is not available in ${mode === 'plan' ? 'plan' : mode === 'ask' ? 'ask' : 'read-only'} mode. Present your plan or findings instead.`;
    }
    // Reading another open project: allowed in every mode, but the user approves each project (once per session).
    const pathParam = ['read_file', 'glob', 'grep', 'list_directory'].includes(call.name)
      ? String(call.parameters.file_path ?? call.parameters.path ?? call.parameters.dir_path ?? '')
      : '';
    const otherProject = pathParam ? this.executor.otherProjectFor(pathParam) : undefined;
    if (otherProject) {
      if (!callbacks.onToolApprovalNeeded) return `Reading project ${otherProject.name} needs the user's approval, which is not available here.`;
      const crossMeta: ToolApprovalMeta = {
        readOnly: false,
        crossProject: true,
        description: `Read from another project: ${otherProject.name}\n${describeCall(call)}`,
        scopeKey: `project:${otherProject.path}`,
        scopeLabel: `reading files of ${otherProject.name}`
      };
      if (await callbacks.onToolApprovalNeeded(call.name, call.parameters, crossMeta)) return undefined;
      return `The user did not allow reading project ${otherProject.name}. Do not try other paths into it; continue with this project or ask the user.`;
    }
    // Anywhere else outside the workspace: reading asks once per folder (then that folder stays readable for this
    // conversation); changing a file or running a command there asks every time, even with auto-approve.
    const writeTools = ['write_file', 'edit_file', 'multi_replace_string_in_file', 'delete_file'];
    const isWrite = !pathParam;
    const outsideTarget = pathParam
      || (writeTools.includes(call.name) ? String(call.parameters.file_path ?? call.parameters.path ?? '') : '')
      || (call.name === 'run_terminal' && typeof call.parameters.cwd === 'string' ? call.parameters.cwd : '');
    const outside = outsideTarget ? this.executor.outsideAccessFor(outsideTarget, isWrite) : undefined;
    if (outside) {
      if (!callbacks.onToolApprovalNeeded) return `${outside.path} is outside the project and needs the user's approval, which is not available here.`;
      // Granted before asking so the diff preview can be computed; taken back if the user says no.
      this.executor.grantOutside(outside.folder, isWrite);
      const outsideMeta: ToolApprovalMeta = {
        readOnly: false,
        crossProject: true,
        description: isWrite
          ? `${call.name === 'run_terminal' ? 'Run a command in a folder' : 'Change a file'} outside the project: ${outside.path}\n${describeCall(call)}`
          : `Read outside the project: ${outside.folder} (and its subfolders, for the rest of this conversation)\n${describeCall(call)}`,
        ...(isWrite ? {} : { scopeKey: `outside:${outside.folder}`, scopeLabel: `reading ${outside.folder}` })
      };
      if (isWrite && call.name !== 'run_terminal') outsideMeta.preview = this.executor.previewChange(call);
      if (await callbacks.onToolApprovalNeeded(call.name, call.parameters, outsideMeta)) return undefined;
      this.executor.revokeOutside(outside.folder, isWrite);
      const feedback = outsideMeta.feedback?.trim();
      if (feedback) return `The user did not allow this ${isWrite ? 'change' : 'read'} outside the project. The user said:\n${feedback}\nFollow these instructions in your next step.`;
      return `The user did not allow ${isWrite ? 'this change' : 'reading'} outside the project (${outside.folder}). Do not retry it; continue inside the project or ask the user.`;
    }
    if (!callbacks.onToolApprovalNeeded) return undefined;
    const meta: ToolApprovalMeta = { readOnly, description: describeCall(call), ...(readOnly ? {} : approvalScope(call)) };
    if (!readOnly && ['edit_file', 'multi_replace_string_in_file', 'write_file', 'delete_file'].includes(call.name)) {
      meta.preview = this.executor.previewChange(call);
    }
    const approved = await callbacks.onToolApprovalNeeded(call.name, call.parameters, meta);
    if (approved) return undefined;
    const feedback = meta.feedback?.trim();
    if (feedback) {
      return `The user doesn't want to proceed with this ${call.name} call. The tool use was rejected and nothing was changed. The user said:\n${feedback}\nFollow these instructions in your next step.`;
    }
    return `The user denied permission to run ${call.name}. The tool use was rejected and nothing was changed. Do not retry the same action; continue with a different approach, or ask the user how to proceed.`;
  }

  /** Plan mode hand-off: the user approves the plan (continue in agent mode), sends feedback, or stops the turn. */
  private async exitPlanMode(call: ToolCall, callbacks: AgentCallbacks, mode: ChatMode): Promise<ToolResult> {
    const plan = String(call.parameters.plan || '').trim();
    if (mode !== 'plan') return { success: false, output: '', error: 'exit_plan_mode is only available in plan mode. You can already make changes; continue with the task.' };
    if (!plan) return { success: false, output: '', error: 'InputValidationError: plan must contain the implementation plan.' };
    if (!callbacks.onPlanApproval) {
      return { success: false, output: '', error: 'Plan approval is not available here. Present the plan to the user as your final answer and tell them to switch to Agent mode to implement it.' };
    }
    const decision = await callbacks.onPlanApproval(plan);
    if (this.stopRequested) return { success: false, output: '', error: 'The user interrupted the request.' };
    if (decision.approved) {
      this.pendingModeSwitch = 'agent';
      return {
        success: true,
        output: `User has approved your plan. Plan mode is over: you can now edit files and run commands. Start implementing it now${this.toolsForMode('agent').some((tool) => tool.name === 'todo_write') ? ', beginning with a todo list that tracks the plan\'s steps' : ''}.${decision.feedback?.trim() ? `\nThe user added: ${decision.feedback.trim()}` : ''}\n\n## Approved plan\n${plan}`
      };
    }
    if (decision.feedback?.trim()) {
      return { success: false, output: '', error: `The user wants to keep planning and did not approve the plan. Their feedback:\n${decision.feedback.trim()}\nRevise the plan accordingly (investigate more if needed), then call exit_plan_mode again.` };
    }
    this.endTurnRequested = true;
    return { success: false, output: '', error: 'The user did not approve the plan. Stop here and wait for their instructions.' };
  }

  private resolveSubagentType(call: ToolCall, mode: ChatMode): SubagentType {
    // Only agent mode may launch a sub-agent that edits files (test mode runs commands but must not edit).
    const readOnlyMode = mode !== 'agent';
    return readOnlyMode || call.parameters.subagent_type !== 'general-purpose' ? 'explore' : 'general-purpose';
  }

  private async askUser(call: ToolCall, callbacks: AgentCallbacks): Promise<ToolResult> {
    const question = String(call.parameters.question || '').trim();
    const options = (Array.isArray(call.parameters.options) ? call.parameters.options : [])
      .map((option: any) => typeof option === 'string' ? { label: option } : { label: String(option?.label || ''), description: option?.description ? String(option.description) : undefined })
      .filter((option: { label: string }) => option.label);
    if (!callbacks.onAskUser) {
      return { success: false, output: '', error: 'Asking the user is not available here. Make the most reasonable choice, state your assumption, and continue.' };
    }
    const answer = await callbacks.onAskUser(question, options, call.parameters.multi_select === true);
    if (!answer) return { success: false, output: '', error: 'The user dismissed the question without answering. Choose a sensible default, state it, and continue.' };
    return { success: true, output: `The user answered "${question}": ${answer}` };
  }

  private async runSubagent(call: ToolCall, callbacks: AgentCallbacks, mode: ChatMode): Promise<ToolResult> {
    if (this.subagentType) return { success: false, output: '', error: 'Sub-agents cannot launch further sub-agents.' };
    const type = this.resolveSubagentType(call, mode);
    const label = subagentLabel(call);
    const child = new ArzenoAgent(this.projectRoot, { ...this.settings, streamResponses: false }, [], [], {
      provider: this.provider,
      onSensitiveNotice: this.onSensitiveNotice,
      hostName: this.hostName,
      otherProjects: this.otherProjects,
      shellOwner: this.shellOwner,
      reservedPorts: this.reservedPorts,
      subagentType: type,
      additionalTools: type === 'general-purpose' ? this.additionalTools : [],
      additionalToolExecutor: this.additionalToolExecutor
    });
    this.activeChildren.add(child);
    this.subagentsByLabel.delete(label);
    this.subagentsByLabel.set(label, child);
    while (this.subagentsByLabel.size > 30) this.subagentsByLabel.delete(this.subagentsByLabel.keys().next().value as string);
    let finalReport = '';
    let failure = '';
    callbacks.onToolLog?.(call.name, `[sub-agent: ${label}] Started (${type})`);
    // Stop does not wait for a sub-agent to finish its current step: the parent returns at once.
    let stopWaiter: () => void = () => undefined;
    const stopped = new Promise<void>((resolve) => { stopWaiter = resolve; this.stopWaiters.add(resolve); });
    const finished = child.run(String(call.parameters.prompt || ''), {
      onAgentMessage: (content, streaming) => {
        if (streaming || !content.trim() || content === 'Stopped by user.') return;
        finalReport = content.trim();
        // What the sub-agent says between its tool calls shows in its card, in order; the UI drops the last one
        // when it turns out to be the final report (shown separately).
        callbacks.onToolLog?.(SUBAGENT_MESSAGE_TOOL, `[sub-agent: ${label}] ${finalReport}`);
      },
      onToolLog: (tool, content, filePath) => { if (content !== 'Executing...') callbacks.onToolLog?.(tool, `[sub-agent: ${label}] ${content}`, filePath); },
      onFileChange: callbacks.onFileChange,
      onToolApprovalNeeded: callbacks.onToolApprovalNeeded,
      onError: (message) => { failure = message; }
    }, 'agent');
    if (this.stopRequested) child.stop();
    await Promise.race([finished.catch(() => undefined), stopped]);
    this.stopWaiters.delete(stopWaiter);
    this.activeChildren.delete(child);
    if (this.stopRequested) return { success: false, output: '', error: 'The sub-agent was interrupted by the user.' };
    if (!finalReport) return { success: false, output: '', error: `The sub-agent finished without a report.${failure ? ` Last error: ${failure}` : ''}` };
    return { success: true, output: finalReport };
  }

  private appendReminders(runs: ToolRun[]): void {
    const last = this.history[this.history.length - 1];
    if (!last || last.role !== 'tool') return;
    const reminders: string[] = [];
    const todos = this.executor.getTodos();
    if (!this.subagentType && todos.length > 0 && this.stepsSinceTodoWrite >= TODO_REMINDER_INTERVAL) {
      reminders.push(`The todo list has not been updated for a while. If it is out of date, update it with todo_write. Current list:\n${formatTodos(todos)}`);
      this.stepsSinceTodoWrite = 0;
    }
    if (this.consecutiveFailures >= FAILURE_REMINDER_THRESHOLD && this.consecutiveFailures - runs.length < FAILURE_REMINDER_THRESHOLD) {
      reminders.push('Several tool calls in a row have failed. Re-check your assumptions: read the exact errors, verify paths and parameters, and try a different approach.');
    }
    if (reminders.length > 0) last.content = `${String(last.content)}\n\n<system-reminder>${reminders.join('\n\n')}</system-reminder>`;
  }

  // ===== Context management =====

  /** The usage the server reported for a request, against the estimate of what was sent: sets tokenScale. */
  private calibrate(messages: ChatMessage[], tools: ToolDefinition[], metrics?: GenerationMetrics): void {
    if (!metrics?.promptTokens || metrics.promptTokensEstimated) return;
    const estimate = estimateTokens(messages) + Math.ceil(JSON.stringify(tools).length / 4);
    if (estimate < 2000) return; // too small for a reliable ratio
    this.tokenScale = Math.min(2, Math.max(0.75, metrics.promptTokens / estimate));
  }

  /**
   * Transcript tokens allowed before compaction (the threshold, or nearly the whole window when `full`), in
   * estimated tokens as the transcript is measured. The threshold is the share of the window the whole prompt may
   * fill, in real tokens; the reply needs a reserve beyond it, so the prompt never goes past what is left after that.
   */
  private contextAllowance(systemPrompt: string, tools: ToolDefinition[], full = false): number {
    const budget = this.resolveContextBudget();
    // A realistic reply size rather than the full max_tokens cap, so small windows keep more history.
    const reserve = Math.min(resolveOutputTokenBudget(budget), 8192);
    const threshold = full ? 0.95 : Math.min(0.95, Math.max(0.5, this.settings.contextCompactionThreshold ?? 0.75));
    const ceiling = Math.min(budget * threshold, budget - reserve);
    // The system prompt and tool schemas cannot be compacted; only the transcript can.
    const fixed = (estimateTokens([{ role: 'system', content: systemPrompt }]) + Math.ceil(JSON.stringify(tools).length / 4)) * this.tokenScale;
    return Math.max(ceiling - fixed, budget * 0.15) / this.tokenScale;
  }

  private contextOverBudget(systemPrompt: string, tools: ToolDefinition[]): boolean {
    return estimateTokens(this.history) > this.contextAllowance(systemPrompt, tools);
  }

  /** `reportOnly`: the final, tool-less answer of a sub-agent; compact only if it would not fit at all. */
  private async manageContext(systemPrompt: string, tools: ToolDefinition[], callbacks: AgentCallbacks, reportOnly = false): Promise<void> {
    const allowed = this.contextAllowance(systemPrompt, tools, reportOnly);
    this.updateRoundCap(systemPrompt, tools);
    if (estimateTokens(this.history) <= allowed) return;
    if (this.microcompact(Math.floor(allowed * 0.8)) > 0) {
      callbacks.onThinking?.('Cleared tool results from earlier requests to free context.');
      // The cleared reads are gone from the model's context, so reading them again is not a loop.
      this.readsSinceEdit.clear();
    }
    if (estimateTokens(this.history) <= allowed || this.history.length <= 1) { this.updateRoundCap(systemPrompt, tools); return; }
    await this.compact(callbacks, false);
    this.updateRoundCap(systemPrompt, tools);
  }

  /** Room left before the window is really full: what one round of tool results may add. */
  private updateRoundCap(systemPrompt: string, tools: ToolDefinition[]): void {
    const room = this.contextAllowance(systemPrompt, tools, true) - estimateTokens(this.history);
    this.roundCapTokens = Math.max(2000, Math.floor(room));
  }

  /**
   * Cheap context relief that never drops knowledge the current request still needs: clears tool results
   * from earlier, finished requests and results superseded by a newer identical call. Everything the model
   * learned during the current request stays until a full compaction summarizes it.
   */
  private microcompact(targetTokens: number): number {
    const callKeys = new Map<string, string>();
    for (const message of this.history) {
      for (const toolCall of message.tool_calls || []) callKeys.set(toolCall.id, `${toolCall.function.name}:${toolCall.function.arguments}`);
    }
    const toolIndexes = this.history.map((message, index) => message.role === 'tool' ? index : -1).filter((index) => index >= 0);
    const lastIndexByKey = new Map<string, number>();
    for (const index of toolIndexes) {
      const key = callKeys.get(this.history[index].tool_call_id || '');
      if (key) lastIndexByKey.set(key, index);
    }
    let cleared = 0;
    let tokens = estimateTokens(this.history);
    for (const index of toolIndexes) {
      if (tokens <= targetTokens) break;
      const message = this.history[index];
      const key = callKeys.get(message.tool_call_id || '');
      const fromEarlierRequest = index < this.turnStartIndex;
      const superseded = !!key && (lastIndexByKey.get(key) ?? index) > index;
      if (!fromEarlierRequest && !superseded) continue;
      if (typeof message.content === 'string' && message.content.length > 400 && !message.content.startsWith(CLEARED_MARKER)) {
        // A result from an earlier request keeps its first words, so the model knows what it already looked at and does not
        // run the same search again; one superseded by an identical newer call needs nothing (the newer one is there).
        const gist = fromEarlierRequest && !superseded ? message.content.replace(/\s+/g, ' ').trim().slice(0, CLEARED_GIST_CHARS) : '';
        const replacement = gist ? `${CLEARED_TOOL_RESULT} It began: ${gist}…` : CLEARED_TOOL_RESULT;
        tokens -= Math.ceil((message.content.length - replacement.length) / 4);
        message.content = replacement;
        cleared++;
      }
    }
    return cleared;
  }

  private isResultVisible(toolCallId: string): boolean {
    const message = this.history.find((item) => item.role === 'tool' && item.tool_call_id === toolCallId);
    return !!message && !String(message.content).startsWith(CLEARED_MARKER);
  }

  /** Replaces the transcript with a structured 9-section summary so the work can continue in a fresh context. */
  private compactionCount = 0;
  /** What one round of tool results may add to the context (estimate tokens); set before each request. */
  private roundCapTokens?: number;

  /**
   * Which results of this round do not fit what is left of the context window. Ten parallel file reads would
   * otherwise add more than the window holds, forcing a compaction, after which the same files are read again.
   * Results are never cut: the first ones are kept whole, and the rest are deferred (the model asks again).
   */
  private deferredResults(contents: Map<string, string>, readOnly: Set<string>): Set<string> {
    const deferred = new Set<string>();
    if (this.settings.capToolRound === false || !this.roundCapTokens) return deferred;
    let remaining = this.roundCapTokens * 4;
    let kept = 0;
    for (const [id, text] of contents) {
      if (kept > 0 && text.length > remaining && readOnly.has(id)) { deferred.add(id); continue; }
      remaining -= text.length;
      kept++;
    }
    return deferred;
  }

  private async compact(callbacks: Pick<AgentCallbacks, 'onThinking'>, aggressive: boolean): Promise<void> {
    this.compactionCount++;
    callbacks.onThinking?.('Context is full: summarizing what was learned so far (this can take a while on slow models)...');
    const budget = this.resolveContextBudget();
    const perMessage = aggressive ? 1500 : 4000;
    const transcriptText = this.history.map((message) => {
      const content = Array.isArray(message.content) ? message.content.map((part) => part.text || '[image]').join('\n') : String(message.content || '');
      const calls = message.tool_calls?.map((call) => `\n-> ${call.function.name}(${call.function.arguments.slice(0, 600)})`).join('') || '';
      const label = message.role === 'tool' ? `tool result (${message.name})` : message.role;
      return `[${label}]\n${content.length > perMessage ? `${content.slice(0, perMessage / 2)}\n...\n${content.slice(-perMessage / 2)}` : content}${calls}`;
    }).join('\n\n');
    const sourceLimit = Math.max(16000, Math.floor(budget * (aggressive ? 1.6 : 2.4)));
    const source = transcriptText.length > sourceLimit
      ? `${transcriptText.slice(0, Math.floor(sourceLimit * 0.3))}\n\n...[middle omitted]...\n\n${transcriptText.slice(-Math.floor(sourceLimit * 0.7))}`
      : transcriptText;
    // The room for the summary grows with the window: 6% of it (95K gives 5.7K, 200K gives 12K), at least 1.2K, at most 24K.
    // Every further compaction of the same conversation gets 25% more room: there is more to carry over each time.
    const summaryTokens = Math.floor(Math.min(24000, Math.max(1200, Math.floor(budget * 0.06))) * Math.pow(1.25, Math.max(0, this.compactionCount - 1)));
    let summary = '';
    // One retry: a transient provider error (429, timeout) should not turn into a lossy truncation.
    for (let attempt = 0; attempt < 2 && !summary; attempt++) {
    if (attempt > 0) {
      if (this.stopRequested || this.abortController?.signal.aborted) break;
      await this.sleep(3000);
    }
    // The limit of this attempt, and the length the model is asked to aim for: well under it (a word is more than a
    // token in some languages), so the summary is finished before it could be cut off.
    const limitTokens = Math.min(32000, summaryTokens * (attempt > 0 ? 2 : 1));
    const targetWords = Math.max(150, Math.round(limitTokens * 0.45 / 50) * 50);
    try {
      const response = await this.provider.invokeAsync({
        messages: [
          { role: 'system', content: 'You summarize coding-agent conversations so the work can continue in a fresh context. Be precise and complete; never invent details. Do not call tools.' },
          { role: 'user', content: `Write a detailed summary of the conversation below so another instance can continue the work seamlessly. Use these sections:
1. Primary request and intent - every explicit user request, in detail.
2. Key technical concepts - technologies, frameworks, conventions.
3. Files and code sections - each file examined, modified or created, why it matters, and the important code snippets or exact changes.
4. Collected data - every value, name, number, path, identifier, command or short passage that was read or computed and that the final result may need, copied EXACTLY (never described, never rounded), as compact "source: value" lines, one per item. This is what the next context cannot afford to re-read: if the task is to gather or transform information from many files, list the finished items here (for example "src/config.ts: timeout=30s" or "api/users.md: 14 endpoints"), and say which sources are still unread. Do not copy bulk text; copy only what the result depends on.
5. Errors and fixes - errors encountered, how they were fixed, and any user feedback.
6. Problem solving - what was solved and what is still being investigated.
7. All user messages - every user message (not tool results), verbatim when short.
8. Pending tasks - what was asked and is not done yet, naming the items still to do.
9. Current work - exactly what was being done immediately before this summary, with file names and code.
10. Next step - the single next step that directly continues the current work, quoting the most recent instruction it serves.
Style: telegraphic and dense, to fit as much exact detail as possible in few tokens. Use short lines and lists; no filler, no repetition between sections, no restating the instructions above. For files that were only read, give one line (path, role, line ranges that matter) and do not paste their content, unless the content is collected data (section 4). Prefer exact identifiers, paths, numbers and error text over paraphrase.
Length: aim for about ${targetWords} words in total, and never more than ${Math.round(targetWords * 1.3)}: you are cut off at the limit, and a cut-off summary is lost, so finish every section. If space runs short, shorten the long sections (3, 6, 9) before leaving out the later ones.
Write the summary in the same language as the user.

<conversation>
${source}
</conversation>` }
        ],
        temperature: 0,
        // A summary needs no thinking: with the server's default reasoning, a reasoning model spends the whole limit
        // on it and the summary comes back as a few words. The retry gets twice the room.
        reasoning: 'off',
        max_tokens: limitTokens
      }, [], this.abortController?.signal);
      const text = response.content?.trim() || '';
      // Cut off by the limit, or far too short for what it has to cover: not a summary, so it is not used.
      const cutOff = /length|max_tokens/i.test(response.stop_reason || '');
      const tooShort = source.length > 6000 && text.length < 400;
      if (cutOff || tooShort) {
        this.transcript.append('COMPACT REJECTED', { reason: cutOff ? 'cut off by the token limit' : 'too short', chars: text.length });
      } else {
        summary = text;
      }
    } catch (error: any) {
      this.transcript.append('COMPACT ERROR', { message: error?.message || String(error) });
    }
    }
    if (!summary && (this.stopRequested || this.abortController?.signal.aborted)) {
      // Stopped mid-summary: keep the full transcript (tool calls included) instead of committing a lossy truncation.
      callbacks.onThinking?.('Compaction was interrupted; the conversation was left unchanged.');
      return;
    }
    const todos = this.executor.getTodos();
    const parts = [
      'This session is being continued from a previous conversation that ran out of context. The conversation is summarized below:',
      summary || `(The automatic summary failed; the end of the transcript follows.)\n${source.slice(-Math.floor(budget * 1.2))}`,
      this.formatUserJournal(budget),
      todos.length > 0 ? `<system-reminder>Current todo list:\n${formatTodos(todos)}</system-reminder>` : '',
      this.executor.getReadFiles().length > 0 ? `Files already read in this session (they exist; re-read only when you need their exact content):\n${this.executor.getReadFiles().slice(-80).join('\n')}` : '',
      'Continue from where the conversation left off without asking the user further questions. Continue with the last task you were asked to work on, and re-read files before editing them. Never guess file names: use glob or list_directory to find files that are not listed above.'
    ].filter(Boolean);
    this.history = [{ role: 'user', content: parts.join('\n\n') }];
    this.turnStartIndex = 0;
    this.callCounts.clear();
    callbacks.onThinking?.(summary ? `Conversation compacted.\n\n${summary}` : 'Conversation compacted (fallback truncation).');
  }

  /**
   * Everything the user wrote, verbatim, oldest to newest. The first request (the original task) and the
   * latest one are always kept; middle entries fill the remaining budget; very long entries keep head and tail.
   */
  private formatUserJournal(budgetTokens: number): string {
    if (this.userJournal.length === 0) return '';
    const budgetChars = Math.min(32000, Math.max(6000, budgetTokens));
    const perEntry = Math.max(1500, Math.floor(budgetChars / Math.min(this.userJournal.length, 4)));
    const clip = (text: string) => text.length > perEntry ? `${text.slice(0, Math.floor(perEntry * 0.7))}\n...[${text.length - perEntry} characters omitted]...\n${text.slice(-Math.floor(perEntry * 0.3))}` : text;
    const lastIndex = this.userJournal.length - 1;
    let currentRequestIndex = lastIndex;
    while (currentRequestIndex > 0 && this.userJournal[currentRequestIndex].kind !== 'request') currentRequestIndex--;
    const render = (index: number) => {
      const entry = this.userJournal[index];
      const label = entry.kind === 'guidance'
        ? 'message the user sent while you were working'
        : index === currentRequestIndex ? 'CURRENT REQUEST' : index === 0 ? 'original request' : 'earlier request';
      return `[${index + 1}. ${label}]\n${clip(entry.text)}`;
    };
    // The original task, the current request and any guidance sent after it are always kept.
    const mandatory = new Set([0, ...Array.from({ length: lastIndex - currentRequestIndex + 1 }, (_, offset) => currentRequestIndex + offset)]);
    let used = [...mandatory].reduce((sum, index) => sum + render(index).length, 0);
    const included = new Set(mandatory);
    for (let index = lastIndex - 1; index > 0; index--) {
      const length = render(index).length;
      if (used + length > budgetChars) break;
      included.add(index);
      used += length;
    }
    const omitted = this.userJournal.length - included.size;
    const lines = [...included].sort((left, right) => left - right).map(render);
    return `All messages the user wrote in this session, verbatim (these are authoritative; the summary above may be imperfect)${omitted > 0 ? `; ${omitted} older message(s) omitted for space` : ''}:\n\n${lines.join('\n\n')}`;
  }

  private async summarizeWebContent(content: string, prompt: string, signal?: AbortSignal): Promise<string> {
    const response = await this.provider.invokeAsync({
      messages: [
        { role: 'system', content: 'You extract information from a web page. Answer only from the page content, quote exact values (code, versions, commands) verbatim, and say when the page does not contain the answer.' },
        { role: 'user', content: `Web page content:\n<page>\n${content}\n</page>\n\n${prompt}` }
      ],
      temperature: 0,
      max_tokens: 4000
    }, [], signal);
    return response.content?.trim() || content.slice(0, 20000);
  }

  private resolveContextBudget(): number {
    return resolveContextWindow(this.settings).tokens;
  }

  // ===== IAgentEngine =====

  updateSettings(settings: AppSettings): void {
    this.settings = settings;
    this.executor.setSettings(settings);
  }

  /** Ends this run and every sub-agent at once (a sub-agent in the middle of a tool does not hold the parent back). */
  stop(): void {
    this.stopRequested = true;
    for (const child of this.activeChildren) child.stop();
    this.abortController?.abort();
    for (const resolve of this.stopWaiters) resolve();
    this.stopWaiters.clear();
  }

  /**
   * The Stop button: the run, its sub-agents and the background commands (dev servers, watchers) this conversation
   * started. Switching conversations only stops the run; its commands keep running.
   */
  stopEverything(): number {
    this.stop();
    return this.executor.stopOwnBackgroundShells();
  }

  addGuidance(content: string): void {
    if (content.trim()) this.guidanceQueue.push(content.trim());
  }

  undoChange(change: FileChange): ToolResult {
    try {
      const absolutePath = this.executor.resolve(change.filePath);
      if (change.created) {
        if (fs.existsSync(absolutePath)) fs.unlinkSync(absolutePath);
      } else {
        fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
        fs.writeFileSync(absolutePath, change.oldContent, 'utf8');
      }
      return { success: true, output: `Undid changes to ${change.filePath}` };
    } catch (error: any) {
      return { success: false, output: '', error: error?.message || String(error) };
    }
  }

  async compressContext(onThinking?: (content: string, streaming?: boolean) => void): Promise<boolean> {
    if (this.history.length < 2 || this.running) return false;
    const before = estimateTokens(this.history);
    await this.compact({ onThinking }, false);
    return estimateTokens(this.history) < before;
  }

  /**
   * Some servers silently drop the tool definitions (models without tool support, llama.cpp without --jinja, chat
   * templates without tools), and the model then can only talk about what it would do. When the server reports a
   * prompt smaller than the tool definitions alone, say so once instead of letting the run look like a model failure.
   */
  private checkToolsReachedModel(response: ChatCompletionResponse, tools: ToolDefinition[], callbacks: AgentCallbacks): void {
    const metrics = response.metrics;
    if (this.toolsIgnoredByServer || tools.length === 0 || !metrics?.promptTokens || metrics.promptTokensEstimated || !this.fixedContext) return;
    if (metrics.promptTokens >= this.fixedContext.toolTokens * 0.6) return;
    this.toolsIgnoredByServer = true;
    callbacks.onThinking?.(`The server reported ${metrics.promptTokens} prompt tokens, but the tool definitions alone are about ${this.fixedContext.toolTokens} tokens: it is probably not passing the tools to the model, so the agent cannot read files or run commands. Use a model and server with tool calling support.`);
  }

  private rememberFixedContext(systemPrompt: string, tools: ToolDefinition[]): void {
    this.fixedContext = {
      systemPrompt,
      toolNames: tools.map((tool) => tool.name),
      systemTokens: estimateTokens([{ role: 'system', content: systemPrompt }]),
      toolTokens: Math.ceil(JSON.stringify(tools).length / 4)
    };
  }

  /** Before the first request, estimates the fixed cost from the agent-mode prompt and tools. */
  /** Makes the context estimate (system prompt and tools) follow the mode chosen in the chat, before any run. */
  setPreviewMode(mode: ChatMode): void {
    if (this.running || mode === this.previewMode) return;
    this.previewMode = mode;
    this.fixedContext = undefined;
  }

  private ensureFixedContext(): NonNullable<ArzenoAgent['fixedContext']> {
    if (!this.fixedContext) {
      const tools = this.toolsForMode(this.previewMode);
      const names = tools.map((tool) => tool.name);
      this.rememberFixedContext(buildSystemPrompt({
        projectRoot: this.projectRoot,
        model: this.provider.modelId,
        shell: describeShell(),
        mode: this.previewMode,
        toolNames: names,
        skillsCatalog: '',
        projectInstructions: loadProjectInstructions(this.projectRoot),
        subagentType: this.subagentType,
        hostName: this.hostName,
        otherProjects: this.otherProjects?.(),
        filePartLines: resolveFilePartLines(resolveOutputTokenBudget(this.resolveContextBudget())),
        reservedPorts: this.reservedPorts
      }), tools);
    }
    return this.fixedContext!;
  }

  /**
   * Tokens sent with the next request: system prompt and tool definitions (systemTokens), tool results,
   * and messages, including the reply being generated right now.
   */
  getContextStats(): { messagesTokens: number; toolTokens: number; systemTokens: number } {
    const fixed = this.ensureFixedContext();
    const stats = this.history.reduce((totals, message) => {
      const tokens = estimateTokens([message]);
      if (message.role === 'tool') totals.toolTokens += tokens;
      else totals.messagesTokens += tokens;
      return totals;
    }, { messagesTokens: 0, toolTokens: 0, systemTokens: fixed.systemTokens + fixed.toolTokens });
    if (this.liveRequest?.reply) stats.messagesTokens += Math.ceil(this.liveRequest.reply.length / 4);
    // In real tokens, as measured on the last request, so the context circle shows how full the window really is.
    const scale = (tokens: number) => Math.round(tokens * this.tokenScale);
    return { messagesTokens: scale(stats.messagesTokens), toolTokens: scale(stats.toolTokens), systemTokens: scale(stats.systemTokens) };
  }

  /** Context window of this agent, in tokens. */
  getContextWindow(): number {
    return this.resolveContextBudget();
  }

  /** The context of one of this conversation's sub-agents (by its card label), for the context viewer. */
  getSubagentContext(label: string): { snapshot: string; stats: { messagesTokens: number; toolTokens: number; systemTokens: number }; maxTokens: number; running: boolean } | undefined {
    const child = this.subagentsByLabel.get(label);
    if (!child) return undefined;
    return { snapshot: child.getContextSnapshot(), stats: child.getContextStats(), maxTokens: child.getContextWindow(), running: this.activeChildren.has(child) };
  }

  /** Whether what leaves for the model is masked (see the Redaction setting and the provider's address). */
  isRedacting(): boolean {
    return this.provider instanceof RedactingProvider;
  }

  /** The text as the model receives it: sensitive values replaced by their placeholders. */
  maskForView(text: string): string {
    return this.provider instanceof RedactingProvider ? this.provider.maskText(text) : text;
  }

  /** Everything the model receives, in order, plus the reply being generated right now. */
  getContextSnapshot(): string {
    const fixed = this.ensureFixedContext();
    const parts = [
      `===== SYSTEM PROMPT (~${fixed.systemTokens} tokens) =====\n${fixed.systemPrompt}`,
      `===== TOOLS (${fixed.toolNames.length} definitions, ~${fixed.toolTokens} tokens) =====\n${fixed.toolNames.join(', ')}`,
      ...this.history.map((message, index) => {
        const content = Array.isArray(message.content) ? message.content.map((part) => part.text || '[image]').join('\n') : String(message.content || '');
        const calls = message.tool_calls?.length ? `\nTool calls: ${message.tool_calls.map((call) => `${call.function.name} ${call.function.arguments}`).join('\n')}` : '';
        return `===== ${index + 1}. ${message.role.toUpperCase()}${message.name ? ` (${message.name})` : ''} =====\n${content}${calls}`;
      })
    ];
    if (this.liveRequest) {
      const seconds = Math.round((Date.now() - this.liveRequest.startedAt) / 1000);
      const label = `ASSISTANT (generating, ${seconds}s${this.liveRequest.status ? `, ${this.liveRequest.status}` : ''})`;
      const body = [
        this.liveRequest.reasoning ? `[reasoning]\n${this.liveRequest.reasoning}` : '',
        this.liveRequest.reply || (this.liveRequest.reasoning ? '' : 'Waiting for the model to start answering...')
      ].filter(Boolean).join('\n\n');
      parts.push(`===== ${label} =====\n${body}`);
    }
    return parts.join('\n\n');
  }

  testConnection(): Promise<boolean> {
    return this.provider.testConnectionAsync();
  }

  getTodos(): TodoItem[] {
    return this.executor.getTodos();
  }

  getLastMetrics(): GenerationMetrics | undefined {
    return this.lastMetrics;
  }

  /** Exposed for tests and the context viewer. */
  getHistory(): ChatMessage[] {
    return this.history.map((message) => ({ ...message }));
  }
}

/** One-line label shared by a sub-agent's progress logs ("[sub-agent: label] ...") and its final report, so the UI can group them. */
function subagentLabel(call: ToolCall): string {
  return String(call.parameters.description || 'Sub-agent task').replace(/[\]\r\n]+/g, ' ').trim() || 'Sub-agent task';
}

/**
 * True when a short reply ends by announcing an action ("Let me check...", "I'll run...", "Voi explora...",
 * "O să verific...") rather than answering. Questions and long or structured answers are never matched.
 */
export type RunawayReasoning = 'length' | 'code';

/**
 * Reasoning tokens after which a streamed reply that has not answered yet is stopped: a share of the output limit
 * that grows with the chosen level (low 30%, default and medium 50%, high 75%), never under 3000 tokens.
 */
export function runawayReasoningLimit(maxTokens: number, level: ChatRequest['reasoning'] = 'auto'): number {
  const high = level === 'high' || level === 'xhigh';
  const share = level === 'low' ? 0.3 : high ? 0.75 : 0.5;
  const cap = level === 'low' ? 6000 : high ? 24000 : 12000;
  return Math.max(3000, Math.min(cap, Math.floor(maxTokens * share)));
}

const CODE_LINE = /^\s*(?:[{}\])]|<\/?[a-z][\w-]*[\s>]|(?:const|let|var|function|class|return|if|for|while|import|export|def|async|this\.)\b|.*[;{}]\s*$)/;

/**
 * Whether streamed reasoning has run away: longer than `limitTokens`, or drafting code (many code-like lines) that
 * belongs in a tool call. Local models do this with large files: minutes of "thinking" that end at the output limit.
 * Code is caught after 40 code-like lines: the drafted code is thrown away, so every line more is time lost.
 */
export function detectRunawayReasoning(reasoning: string, limitTokens: number): RunawayReasoning | undefined {
  if (reasoning.length / 4 > limitTokens) return 'length';
  if (reasoning.length < 2500) return undefined;
  let codeLines = 0;
  for (const line of reasoning.split('\n')) {
    if (CODE_LINE.test(line) && ++codeLines >= 40) return 'code';
  }
  return undefined;
}

/**
 * Lines of one write_file part after which the reply is stopped and the part saved: half again the part size the
 * model is asked for, so a part a little over it is still written whole.
 */
export function partStopLinesFor(maxTokens: number): number {
  return Math.round(resolveFilePartLines(maxTokens) * 1.5);
}

/** Lines in the JSON-escaped arguments written so far (each newline of the content is the two characters \n). */
export function countEscapedLines(raw: string): number {
  let lines = 0;
  for (let index = raw.indexOf('\\n'); index >= 0; index = raw.indexOf('\\n', index + 2)) {
    // "\\n" is an escaped backslash followed by n, not a newline.
    let slashes = 0;
    for (let back = index - 1; back >= 0 && raw[back] === '\\'; back--) slashes++;
    if (slashes % 2 === 0) lines++;
  }
  return lines;
}

/** How a write_file part ended before its arguments were complete, for the notes to the model. */
const cutPhrase = (maxTokens: number, partCut?: number): string => partCut
  ? `was stopped after ${partCut} lines, well past the ~${resolveFilePartLines(maxTokens)} lines one call may hold`
  : `was cut off at the output limit (${maxTokens} tokens)`;

/** The complete lines of a write_file cut off before its file_path, waiting for the next write_file. */
export interface PendingPart {
  content: string;
  append: boolean;
  lines: number;
  maxTokens: number;
  /** Set when Arzeno stopped the part for its size (lines written by then), not the output limit. */
  partCut?: number;
}

const lineCount = (content: string): number => content.replace(/\r?\n$/, '').split(/\r?\n/).length;
const firstLineOf = (content: string): string => content.split(/\r?\n/).find((line) => line.trim())?.trim() || '';
/** Whether content is the next part after the kept lines: it starts neither like them nor like a whole file. */
const continuesPart = (content: string, kept: string, filePath = ''): boolean =>
  firstLineOf(content) !== firstLineOf(kept) && !startsLikeWholeFile(content, filePath);

/** The note sent to the model after the lines of a write_file cut off before its file_path were kept. */
export function describeKeptPart(part: PendingPart): string {
  const ending = part.content.replace(/\r?\n$/, '').split(/\r?\n/).slice(-6).join('\n');
  return `Your write_file call ${cutPhrase(part.maxTokens, part.partCut)} before you gave its file_path, so nothing was written yet. Arzeno KEPT the ${part.lines} complete lines you wrote; they end with:\n\`\`\`\n${ending}\n\`\`\`\n`
    + `Continue now: call write_file with the file_path of that file and, as content, only the NEXT part, starting right after those lines. The kept lines are written first, then your part. Do not repeat them. Keep each part well under the limit (at most ~${resolveFilePartLines(part.maxTokens)} lines per call), and write the remaining parts the same way until the file is complete.`;
}

export interface SalvagedWrite {
  /** The write_file call that saves the complete lines, run in place of the cut-off one. */
  call: ToolCall;
  filePath: string;
  append: boolean;
  /** Complete lines saved from the cut-off call. */
  lines: number;
  /** The saved part, for the note's "it ends with" lines. */
  tail: string;
  maxTokens: number;
  /** Set when Arzeno stopped the part for its size (lines written by then), not the output limit. */
  partCut?: number;
  /** The cut-off call was run_terminal writing the file with cat and a heredoc. */
  viaTerminal?: boolean;
}

/**
 * Reads a JSON string value that may be cut off, from `start` (just after its opening quote): the decoded text
 * and whether its closing quote was reached.
 */
function readPartialJsonString(raw: string, start: number): { text: string; closed: boolean } {
  const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f' };
  let text = '';
  for (let index = start; index < raw.length; index++) {
    const char = raw[index];
    if (char === '"') return { text, closed: true };
    if (char !== '\\') { text += char; continue; }
    const next = raw[index + 1];
    if (next === undefined) break;
    if (next === 'u') {
      const hex = raw.slice(index + 2, index + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      text += String.fromCharCode(parseInt(hex, 16));
      index += 5;
      continue;
    }
    text += escapes[next] ?? next;
    index++;
  }
  return { text, closed: false };
}

const HEREDOC_TO_FILE = /^cat\s*(>>?)\s*(['"]?)([^\s'"<>|;&]+)\2\s*<<-?\s*(['"]?)(\w+)\4$/;
const HEREDOC_FROM_CAT = /^cat\s*<<-?\s*(['"]?)(\w+)\1\s*(>>?)\s*(['"]?)([^\s'"<>|;&]+)\4$/;

/**
 * Reads a run_terminal call cut off while writing a file with a heredoc (cat > file << 'EOF', cat >> file << EOF,
 * cat << 'EOF' > file): the file, whether it appends, and the complete lines of the body. Undefined for any other
 * command, or when no complete line was written.
 */
export function parsePartialHeredoc(raw: string): { filePath: string; append: boolean; content: string } | undefined {
  const commandMatch = /"command"\s*:\s*"/.exec(raw);
  if (!commandMatch) return undefined;
  const { text } = readPartialJsonString(raw, commandMatch.index + commandMatch[0].length);
  const newline = text.indexOf('\n');
  if (newline < 0) return undefined;
  const head = text.slice(0, newline).trim();
  const toFile = HEREDOC_TO_FILE.exec(head);
  const fromCat = toFile ? undefined : HEREDOC_FROM_CAT.exec(head);
  if (!toFile && !fromCat) return undefined;
  const [operator, filePath, delimiter] = toFile ? [toFile[1], toFile[3], toFile[5]] : [fromCat![3], fromCat![5], fromCat![2]];
  const lines = text.slice(newline + 1).split('\n');
  const end = lines.findIndex((line) => line.trim() === delimiter);
  // Up to the delimiter when it was reached; otherwise only complete lines (the last one is cut mid-line).
  const body = end >= 0 ? lines.slice(0, end) : lines.slice(0, -1);
  const content = body.length > 0 ? `${body.join('\n')}\n` : '';
  if (!content.trim()) return undefined;
  return { filePath, append: operator === '>>', content };
}

/**
 * Reads the arguments of a write_file call cut off part way (invalid JSON): its file_path, whether it appends,
 * and the content written so far up to the last complete line (no path when the cut came before it). Undefined
 * when there is no content or no full line.
 */
export function parsePartialWrite(raw: string): { filePath?: string; append: boolean; content: string } | undefined {
  const pathMatch = /"(?:file_path|path)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
  const contentMatch = /"content"\s*:\s*"/.exec(raw);
  if (!contentMatch) return undefined;
  // Some models write content before file_path (arguments in alphabetical order): a cut there has no path yet.
  let filePath: string | undefined;
  if (pathMatch) {
    try { filePath = JSON.parse(`"${pathMatch[1]}"`); } catch { return undefined; }
  }
  const value = readPartialJsonString(raw, contentMatch.index + contentMatch[0].length);
  const closed = value.closed;
  let content = value.text;
  // A cut-off string ends mid-line: keep only complete lines.
  if (!closed) {
    const lastNewline = content.lastIndexOf('\n');
    content = lastNewline >= 0 ? content.slice(0, lastNewline + 1) : '';
  }
  if (!content.trim()) return undefined;
  return { filePath, append: /"append"\s*:\s*true/.test(raw), content };
}

/** The note sent to the model after the complete lines of its cut-off write_file were saved. */
export function describeSalvagedWrite(salvage: SalvagedWrite): string {
  const lines = salvage.tail.replace(/\r?\n$/, '').split(/\r?\n/);
  const ending = lines.slice(-6).join('\n');
  const call = salvage.viaTerminal ? `run_terminal command writing ${salvage.filePath} with cat and a heredoc` : `write_file call for ${salvage.filePath}`;
  const noShell = salvage.viaTerminal ? ' Do not write files through run_terminal (cat, echo, heredocs): a cut-off command is lost whole, while the complete lines of a write_file part are kept.' : '';
  return `Your ${call} ${cutPhrase(salvage.maxTokens, salvage.partCut)}.${noShell} The ${salvage.lines} complete lines you wrote before the cut were ${salvage.append ? 'appended to' : 'saved to'} ${salvage.filePath}, so the file is INCOMPLETE. The saved part ends with:\n\`\`\`\n${ending}\n\`\`\`\nContinue the file now: call write_file with file_path "${salvage.filePath}", append: true, and the next part, starting right after those lines. Do not rewrite or repeat what is already saved. Keep each part well under the limit (at most ~${resolveFilePartLines(salvage.maxTokens)} lines per call) and repeat until the file is complete.`;
}

/** The note sent to the model after a reply was cut off at the output limit. */
export function describeLengthCut(maxTokens: number, cutCalls: ToolCall[], answered: boolean, reasoningChars: number, partCut?: number): string {
  const limit = `Your previous reply ${cutPhrase(maxTokens, partCut)}.`;
  if (cutCalls.length > 0) {
    const names = [...new Set(cutCalls.map((call) => call.name))].join(', ');
    return `${limit} The ${names} call you were writing was incomplete, so it was NOT executed and nothing was written. Keep each tool call well under that limit: write a large file in parts, the first with write_file and each next part with write_file and append: true (at most ~${resolveFilePartLines(maxTokens)} lines per call). Think briefly; do not draft the code in your reasoning first.`;
  }
  if (!answered) {
    return `${limit} You spent it all on reasoning${reasoningChars > 0 ? ` (~${Math.round(reasoningChars / 4)} tokens)` : ''} and produced no answer and no tool call, so nothing was done. Do not plan everything or draft code in your reasoning: take the next concrete step now by calling a tool. Write large files in parts (write_file for the first part, then write_file with append: true for each next one).`;
  }
  return `${limit} Continue exactly where you stopped, without repeating what you already wrote. If you were about to write a file, call the tool now and keep each call well under the limit.`;
}

export function isAnnouncementOnly(content: string): boolean {
  const text = content.trim();
  if (!text || text.length > 600 || /\?\s*$/.test(text)) return false;
  if (text.split(/\r?\n/).filter((line) => line.trim()).length > 6) return false;
  const sentences = text.split(/(?<=[.!:])\s+/).filter((sentence) => sentence.trim());
  const last = (sentences[sentences.length - 1] || text).trim();
  const english = /\b(?:I(?:'ll| will| am going to|'m going to| need to (?:check|look|read|explore|search|find|run|inspect|open))|let me|let's|next,? I|now I|first,? I)\b/i;
  const romanian = /(?:^|[\s,])(?:voi|o să|am să|urmează să|hai să|să (?:verific|caut|citesc|explorez|analizez|rulez|văd|deschid)|acum (?:voi|o să|verific|caut|citesc|explorez|analizez|rulez)|mai întâi|încep (?:cu|prin))\s/iu;
  return english.test(last) || romanian.test(` ${last} `);
}

function messageText(message: ChatMessage): string {
  return Array.isArray(message.content) ? message.content.map((part) => part.text || '').join('\n') : String(message.content || '');
}

export function formatTodos(todos: TodoItem[]): string {
  if (todos.length === 0) return '(todo list is empty)';
  return todos.map((todo) => `${todo.status === 'completed' ? '[x]' : todo.status === 'in_progress' ? '[~]' : '[ ]'} ${todo.status === 'in_progress' && todo.activeForm ? todo.activeForm : todo.content}`).join('\n');
}

const SUBCOMMAND_PROGRAMS = new Set(['npm', 'pnpm', 'yarn', 'npx', 'bun', 'git', 'dotnet', 'cargo', 'go', 'mvn', 'gradle', 'make', 'docker', 'kubectl', 'pip', 'poetry', 'uv']);

/**
 * The "allow for this session" scope of a state-changing call ("Yes, and don't ask again for ...").
 * Compound shell commands (pipes, &&, redirection) and deletions get no scope, so they are always confirmed.
 */
export function approvalScope(call: ToolCall): Pick<ToolApprovalMeta, 'scopeKey' | 'scopeLabel'> {
  switch (call.name) {
    case 'browser': {
      const host = browserActionHost(call.parameters) || 'local pages';
      if (browserActionKind(call.parameters) === 'navigate') return { scopeKey: `browse:${host}`, scopeLabel: `opening pages on ${host}` };
      if (call.parameters.action === 'evaluate') return { scopeKey: `browser-js:${host}`, scopeLabel: `running JavaScript on ${host}` };
      return { scopeKey: `browser-interact:${host}`, scopeLabel: `clicks and typing on ${host}` };
    }
    case 'edit_file':
    case 'multi_replace_string_in_file':
    case 'write_file':
    case 'apply_patch':
      return { scopeKey: 'edits', scopeLabel: 'file edits' };
    case 'web_search':
      return { scopeKey: 'web_search', scopeLabel: 'web searches' };
    case 'terminal':
      return call.parameters.action === 'send' ? {} : { scopeKey: 'terminal', scopeLabel: 'opening terminals' };
    case 'run_terminal': {
      const command = String(call.parameters.command || '').trim();
      if (!command || /[|;&]/.test(command) || hasShellMetacharacters(command)) return {};
      const tokens = command.split(/\s+/);
      const program = tokens[0].replace(/^["']|["']$/g, '').replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
      const parts = [program];
      if (SUBCOMMAND_PROGRAMS.has(program) && tokens[1] && !tokens[1].startsWith('-')) {
        parts.push(tokens[1]);
        if (['run', 'exec', 'x'].includes(tokens[1]) && tokens[2] && !tokens[2].startsWith('-')) parts.push(tokens[2]);
      }
      const prefix = parts.join(' ');
      return { scopeKey: `run:${prefix}`, scopeLabel: `\`${prefix}\` commands` };
    }
    case 'web_fetch': {
      try {
        const host = new URL(String(call.parameters.url || '')).hostname;
        return host ? { scopeKey: `fetch:${host}`, scopeLabel: `fetches from ${host}` } : {};
      } catch {
        return {};
      }
    }
    case 'kill_shell':
      return { scopeKey: 'kill_shell', scopeLabel: 'stopping background commands' };
    case 'delete_file':
    case 'install_skill':
      return {};
    default:
      return { scopeKey: `tool:${call.name}`, scopeLabel: `${call.name} calls` };
  }
}

function describeCall(call: ToolCall): string {
  const p = call.parameters;
  switch (call.name) {
    case 'run_terminal': return `${p.description ? `${p.description}\n` : ''}$ ${p.command}${p.cwd && p.cwd !== '.' ? `\n(cwd: ${p.cwd})` : ''}${p.run_in_background ? '\n(background)' : ''}`;
    case 'write_file': return `${p.append === true ? 'Append to' : 'Write'} ${p.file_path} (${String(p.content || '').split(/\r?\n/).length} lines)`;
    case 'edit_file': return `Edit ${p.file_path}${p.replace_all ? ' (replace all)' : ''}`;
    case 'multi_replace_string_in_file': return `Apply ${Array.isArray(p.edits) ? p.edits.length : 0} edits to ${p.file_path}`;
    case 'delete_file': return `Delete ${p.file_path}`;
    case 'apply_patch': return `Apply a patch:\n${String(p.patch || '').split('\n').filter((line) => /^\*\*\* (Add|Update|Delete) File:/.test(line)).join('\n')}`;
    case 'web_search': return `Search the web: ${p.query}`;
    case 'terminal': return `Terminal ${p.action}${p.id ? ` ${p.id}` : ''}${p.input ? `
> ${p.input}` : ''}`;
    case 'web_fetch': return `Fetch ${p.url}`;
    case 'browser': return describeBrowserCall(p);
    default: return Object.entries(p).map(([key, value]) => `${key}: ${typeof value === 'string' ? value.slice(0, 300) : JSON.stringify(value).slice(0, 300)}`).join('\n');
  }
}
