import * as fs from 'fs';
import * as path from 'path';
import { SkillStore } from '../SkillStore';
import { AgentCallbacks, ArzenoAgentOptions, resolveFilePartLines, resolveOutputTokenBudget, ToolResult } from './types';
import { IModelProvider } from '../../providers/IModelProvider';
import { ProviderFactory } from '../../providers/ProviderFactory';
import { AppSettings, ChatCompletionResponse, ChatMessage, ChatMode, ChatRequest, ToolCallProgress, ConversationEvent, ConversationMessage, FileChange, GenerationMetrics, PromptAttachment, ToolCall, ToolDefinition, resolveContextWindow, resolveModelVision } from '../../types';
import { prepareImagesForModel, toolImagesMessage } from './ImageContext';
import { estimateTokens } from '../../utils/TokenCounter';
import { ModelTranscriptLogger, log } from '../../utils/Logger';
import { ArzenoToolExecutor, TodoItem } from './ArzenoToolExecutor';
import { ARZENO_CONCURRENCY_SAFE_TOOLS, ARZENO_TOOL_SCHEMAS } from './ArzenoTools';
import { buildSystemPrompt, loadProjectInstructions } from './ArzenoSystemPrompt';
import { MemoryStore } from './MemoryStore';
import { describeShell } from './ShellRunner';
import { spillLargeOutput } from './ToolOutputSpill';
import { compactToolOutput } from './OutputCompactor';
import { isLocalEndpoint, RedactingProvider, withRedaction } from './Redactor';
import { hooksFor, runHooks } from './HookRunner';
import { configureSandbox } from './Sandbox';
import { setShellEnvironmentScrub } from './ShellEnvironment';
import { TelemetryLog } from '../TelemetryLog';

import { sharedBackgroundShells, ToolRun, MAX_IDENTICAL_CALLS, MAX_IDENTICAL_SHELL_CALLS, STATE_PRESERVING_TOOLS, FAILURE_REMINDER_THRESHOLD, MAX_CONSECUTIVE_FAILURES, MAX_REPEAT_STRIKES, MAX_TOOL_CALLS_PER_RESPONSE, TODO_REMINDER_INTERVAL, MAX_PROVIDER_RETRIES, MAX_GOAL_ROUNDS, SUBAGENT_MAX_STEPS, EXPLORE_MAX_STEPS, MAX_ANNOUNCEMENT_NUDGES, MAX_LENGTH_RECOVERIES, MAX_LOOP_STOPS, MAX_REPEATED_RESULT_CHARS, REPEATED_CALL_PREFIX, REMINDER_SUFFIX, SUGGESTION_MAX_TOKENS } from './AgentConstants';
import { SubagentType } from './AgentConstants';
import { subagentLabel } from './ApprovalScope';
import { isAnnouncementOnly, messageText, formatTodos } from './AgentText';
import { ToolCatalog } from './ToolCatalog';
import { buildToolMessages } from './ToolResultMessages';
import { estimateMetrics, formatContextSnapshot, sumContextTokens } from './ContextView';
import { restoreHistory } from './HistoryRestore';
import { NEXT_PROMPT_INSTRUCTION, parseSuggestions } from '../chat/promptHelpers';
import { buildCompactionSource, deferredResultIds, formatUserJournal, requestCompactionSummary, UserJournalEntry, CompactionDeps, compactionParts, pageQuestionMessages, requestSummaryInPlace, stripThinking } from './ContextCompaction';
import { checkToolPermission } from './PermissionCheck';
import { validateToolCall } from './ToolValidation';
import { normalizeToolCalls } from './ToolCallNormalizer';
import { askUser, withToolTimeout } from './ToolRunHelpers';
import { RereadGuard } from './RereadGuard';
import { resolveSubagentType, runSubagent } from './Subagent';
import { PartWriteTracker, SalvagedWrite, RunawayReasoning, countEscapedLines, describeKeptPart, describeLengthCut, describeSalvagedWrite, detectRunawayReasoning, partStopLinesFor, repeatedTextEnd, runawayReasoningLimit, writingPreview } from './PartialWrites';

export { SubagentType, SUBAGENT_MESSAGE_TOOL, killAllBackgroundShells, listBackgroundShells, killBackgroundShell } from './AgentConstants';
export { approvalScope } from './ApprovalScope';
export { isAnnouncementOnly, formatTodos } from './AgentText';
export { RunawayReasoning, PendingPart, SalvagedWrite, countEscapedLines, describeKeptPart, describeLengthCut, describeSalvagedWrite, detectRunawayReasoning, parsePartialHeredoc, parsePartialWrite, partStopLinesFor, runawayReasoningLimit } from './PartialWrites';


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
  private readonly catalog: ToolCatalog;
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
  /**
   * The complete lines of a write_file cut off before its file_path (models that write the arguments in
   * alphabetical order give content first): kept until the next write_file, which says where they go.
   */
  private readonly partWrites = new PartWriteTracker();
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
  private userJournal: UserJournalEntry[] = [];
  /** Index in `history` of the user message that started the current request. */
  private turnStartIndex = 0;
  /** Per-run count of reads of each file since it was last edited, to catch re-read loops. */
  /** Line ranges of each file read since its last edit: a read only counts as a re-read when it overlaps one of them. */
  private readonly rereads = new RereadGuard();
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
    this.catalog = new ToolCatalog(() => this.settings, this.additionalTools, this.subagentType);
    this.additionalToolExecutor = options.additionalToolExecutor;
    this.transcript = new ModelTranscriptLogger(options.conversationId || `arzeno-${Date.now()}`);
    this.executor = new ArzenoToolExecutor(this.projectRoot, settings, {
      backgroundShells: sharedBackgroundShells,
      summarize: (content, prompt, signal) => this.summarizeWebContent(content, prompt, signal),
      otherProjects: options.otherProjects,
      shellOwner: this.shellOwner,
      reservedPorts: this.reservedPorts,
      pastConversations: options.pastConversations
    });
    this.catalog.hasPastConversations = !!options.pastConversations;
    this.history = restoreHistory(conversation, events);
    this.userJournal = this.history
      .filter((message) => message.role === 'user')
      .map((message) => ({ kind: 'request' as const, text: messageText(message).replace(REMINDER_SUFFIX, '') }));
  }

  /** The system prompt and tools of the last run, so a follow-up request can start with the very same text. */
  private lastPrompt?: { systemPrompt: string; tools: ToolDefinition[] };
  /** Read once: rewriting the system prompt after a save would throw away the model's prompt cache. */
  private memorySnapshot?: string;

  private memory(): string {
    if (this.subagentType) return '';
    return (this.memorySnapshot ??= new MemoryStore(this.projectRoot).snapshot());
  }
  /** True once a run ended with its answer and nothing else is going to run after it. */
  private settled = false;
  private suggestionAbort?: AbortController;

  // ===== Conversation restore =====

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
    // A new request does not wait behind a suggestion still being written.
    this.suggestionAbort?.abort();
    this.settled = false;
    this.lastPrompt = undefined;
    this.runStartedAt = Date.now();
    this.stopRequested = false;
    this.abortController = new AbortController();
    this.callCounts.clear();
    this.consecutiveFailures = 0;
    this.rereads.reset();
    this.pendingModeSwitch = undefined;
    this.endTurnRequested = false;
    this.catalog.canApprovePlans = !!callbacks.onPlanApproval && !this.subagentType;
    this.executor.beginTurn();
    configureSandbox(this.settings.sandbox, this.projectRoot);
    this.stopHookRuns = 0;
    this.goalRounds = 0;
    // Marathon mode: the request itself is the goal, so the agent is sent back to work until it completes it or says it is blocked.
    if (this.settings.marathonMode && !this.subagentType && mode === 'agent') {
      this.executor.setAutoGoal(`${userPrompt.trim().slice(0, 600)}\n(Set automatically for this request. Verify the result with a test, build or other check before completing the goal.)`);
      this.catalog.foundDeferredTools.add('goal');
    }
    if (!this.subagentType) callbacks.onGoal?.(this.executor.activeGoal());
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
        const modeTools = this.catalog.toolsForMode(activeMode);
        const names = modeTools.map((tool) => tool.name);
        const prompt = buildSystemPrompt({
          projectRoot: this.projectRoot,
          model: this.provider.modelId,
          shell: describeShell(),
          mode: activeMode,
          toolNames: names,
          skillsCatalog: names.includes('load_skill') ? new SkillStore(this.projectRoot).catalog().replace(/^No workspace or user skills are currently installed\.$/, '') : '',
          projectInstructions: loadProjectInstructions(this.projectRoot),
          memory: this.memory(),
          specialistInstructions,
          subagentType: this.subagentType,
          hostName: this.hostName,
          otherProjects: this.otherProjects?.(),
          filePartLines: resolveFilePartLines(resolveOutputTokenBudget(this.resolveContextBudget())),
          reservedPorts: this.reservedPorts
        });
        this.lastPrompt = { systemPrompt: prompt, tools: modeTools };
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
        // A final answer keeps the tools in the request even though they are disabled: dropping them changes the start of
        // the prompt, and the server then reads the whole conversation again. They are dropped only when they no longer
        // fit, which costs less than compacting just before the answer.
        const keepTools = !finalStep || estimateTokens(this.history) <= this.contextAllowance(systemPrompt, tools, true);
        const stepTools = keepTools ? tools : [];
        await this.manageContext(systemPrompt, stepTools, callbacks, finalStep && (keepTools || this.subagentType === 'explore'));
        if (this.compactionCount > compactionsBefore) { compactionsInRun++; stepOfLastCompaction = step; }
        if (finalStep) {
          this.pushUserNote(`<system-reminder>${forcedAnswerReason} Tools are disabled for this response${finalAttempts > 0 ? ' and any tool call you write will be ignored' : ''}. Do not announce further investigation. Using only what you have already gathered, write your complete answer to the user now, in the user's language: what you found or completed, what is verified, and exactly what remains or could not be determined.</system-reminder>`);
        }

        callbacks.onStatus?.('thinking');
        const response = await this.requestModel(systemPrompt, stepTools, callbacks, nextReasoning);
        nextReasoning = undefined;
        if (!response) {
          if (!this.stopRequested) return;
          break;
        }
        // Stop was pressed while the server was still reading the context: the reply that arrives now is discarded, not shown.
        if (this.stopRequested) break;
        this.checkToolsReachedModel(response, stepTools, callbacks);

        let toolCalls = finalStep ? [] : normalizeToolCalls(response, toolNames);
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
          salvage = this.partWrites.salvageCutWrite(cut, maxTokens, partCut);
          if (salvage) toolCalls.push(salvage.call);
          const kept = salvage ? undefined : this.partWrites.keepPathlessPart(cut, maxTokens, partCut);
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
        if (toolCalls.length > 0) this.rereads.trackText(content);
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
        if (this.partWrites.pending) toolCalls = toolCalls.map((call) => this.partWrites.mergePendingPart(call, callbacks));
        const runs = await this.executeToolCalls(toolCalls, callbacks, mode);
        if (this.stopRequested) break;
        if (this.endTurnRequested) {
          // The user rejected the plan without saying what to change: wait for them instead of guessing.
          finishedNormally = true;
          break;
        }
        if (this.catalog.deferredToolsFound) {
          // tool_search made more tools callable: offer them from the next request on.
          this.catalog.deferredToolsFound = false;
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
          if (saved?.result.success) this.partWrites.salvagedFiles.add(salvage.filePath);
          this.pushUserNote(`<system-reminder>${note}</system-reminder>`);
        } else if (lengthNote) this.pushUserNote(`<system-reminder>${lengthNote}</system-reminder>`);
        if (this.rereads.pendingForcedAnswer && !forcedAnswerReason) {
          forcedAnswerReason = this.rereads.pendingForcedAnswer;
          callbacks.onThinking?.('The model is going in circles; asking it to answer with what it has gathered.');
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
      this.settled = finishedNormally && !this.stopRequested && !this.executor.activeGoal() && this.guidanceQueue.length === 0;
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

  /**
   * The user's likely next requests, asked right after a finished run. The request is the conversation exactly as the
   * run sent it (same system prompt, tools and reasoning level) plus one instruction, so a local server reuses its
   * prompt cache instead of losing it to an unrelated prompt. Neither the instruction nor the reply enters the history.
   */
  async suggestNextPrompts(): Promise<string[]> {
    if (this.running || !this.settled || !this.lastPrompt || this.history[this.history.length - 1]?.role !== 'assistant') return [];
    const { systemPrompt, tools } = this.lastPrompt;
    const abort = new AbortController();
    this.suggestionAbort = abort;
    const request: ChatRequest & { messages: ChatMessage[] } = {
      messages: [{ role: 'system' as const, content: systemPrompt }, ...prepareImagesForModel(this.history, resolveModelVision(this.settings)), { role: 'user' as const, content: NEXT_PROMPT_INSTRUCTION }] as ChatMessage[],
      temperature: this.settings.temperature,
      repeat_penalty: this.settings.repeatPenalty,
      max_tokens: Math.min(SUGGESTION_MAX_TOKENS, resolveOutputTokenBudget(this.resolveContextBudget())),
      reasoning: this.settings.reasoning || 'auto'
    };
    this.transcript.append('SUGGESTION REQUEST', { instruction: NEXT_PROMPT_INSTRUCTION });
    const response = await this.provider.invokeAsync(request, tools, abort.signal);
    this.transcript.append('SUGGESTION RESPONSE', response);
    return abort.signal.aborted ? [] : parseSuggestions(response.content || '');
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
    let unreadableReplies = 0;
    let loopStops = 0;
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
      // Repeated-text guard: what is kept of a reply or reasoning that started writing the same text over and over.
      let looped: { content: string; reasoning: string } | undefined;
      let replyCheckedAt = 0;
      let thoughtCheckedAt = 0;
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
            if (this.stopRequested || looped) return;
            if (metrics) callbacks.onMetrics?.(metrics);
            // Reported when the tool or its file changes, and then every 20 tokens (the UI shows the text being written).
            if (toolProgress && (toolProgress.name !== lastProgress?.name || toolProgress.target !== lastProgress?.target || toolProgress.tokens - (lastProgress?.tokens ?? 0) >= 20)) {
              lastProgress = toolProgress;
              // The raw arguments stay here: they can be tens of KB and the UI shows only the end of the file text.
              const preview = toolProgress.arguments ? writingPreview(toolProgress.name, toolProgress.arguments) : undefined;
              callbacks.onToolProgress?.({ name: toolProgress.name, ...(toolProgress.target ? { target: toolProgress.target } : {}), tokens: toolProgress.tokens, ...(preview ? { preview } : {}) });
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
            const replyDue = content.length - replyCheckedAt >= 500;
            const thoughtDue = !!reasoning && reasoning.length - thoughtCheckedAt >= 500;
            if (replyDue || thoughtDue) {
              if (replyDue) replyCheckedAt = content.length;
              if (thoughtDue) thoughtCheckedAt = reasoning!.length;
              const replyEnd = replyDue ? repeatedTextEnd(content) : undefined;
              const thoughtEnd = thoughtDue ? repeatedTextEnd(reasoning!) : undefined;
              if (replyEnd !== undefined || thoughtEnd !== undefined) {
                looped = { content: content.slice(0, replyEnd), reasoning: (reasoning || '').slice(0, thoughtEnd) };
                requestAbort.abort();
                return;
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
        // Some providers answer an aborted stream with what arrived, instead of throwing. A whole tool call is kept.
        if (looped && !response.tool_calls?.some((call) => !call.invalidArguments)) throw new Error('repeated text');
        this.liveRequest = undefined;
        endThinking();
        this.transcript.append('MODEL RESPONSE', response);
        response.metrics ??= estimateMetrics(request.messages, response.content || '', Date.now() - startedAt);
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
        // The copies are dropped from the page and from the history: left in the context, they start the loop again.
        if (looped?.reasoning) {
          streamedReasoning = looped.reasoning;
          callbacks.onThinking?.(looped.reasoning, true);
        }
        endThinking();
        if (looped && !this.stopRequested && !this.abortController?.signal.aborted) {
          this.transcript.append('REPEATED TEXT', { replyChars: looped.content.length, reasoningChars: looped.reasoning.length });
          if (looped.content) {
            callbacks.onAgentMessage?.(looped.content, false);
            this.history.push({ role: 'assistant', content: looped.content });
          }
          if (++loopStops >= MAX_LOOP_STOPS) {
            return { content: `The run stopped: the model kept writing the same text over and over, ${loopStops} times. Start a new conversation or ask for a smaller step.`, tool_calls: [], stop_reason: 'stop' };
          }
          callbacks.onThinking?.('The model kept repeating the same text; stopped it, removed the repeats and asked it to act instead.');
          this.pushUserNote('<system-reminder>Your previous reply was stopped because you kept writing the same text; the repeats were removed. Do not work it out by hand again: take one concrete step with a tool (run a command, read a file or make an edit), or say what you are stuck on.</system-reminder>');
          request.messages = [{ role: 'system', content: systemPrompt }, ...prepareImagesForModel(this.history, resolveModelVision(this.settings))] as ChatMessage[];
          continue;
        }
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
          response.metrics = estimateMetrics(request.messages, oversized.content + oversized.reasoning + oversized.raw, Date.now() - startedAt);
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
        const status: number | undefined = error?.status ?? error?.response?.status;
        // A rate limit also says "exceeds ... limit"; compacting the history would not help it.
        const rateLimited = status === 429 || /rate.?limit|too many requests|tokens per min/i.test(message);
        const isContextError = !rateLimited && /context (?:length|window|size)|maximum context|too long|maximum.*tokens|token limit|prompt is too long|exceeds.*(?:context|tokens|limit)/i.test(message);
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
        // llama.cpp refuses a whole reply its parser cannot read; asked again unchanged it mostly fails the same way.
        if (attempt >= 1 && unreadableReplies < 3 && /does not match the expected|failed to parse input/i.test(message)) {
          unreadableReplies++;
          callbacks.onThinking?.(`The server could not read the model's reply. Asking for smaller steps (${unreadableReplies}/3).`);
          this.pushUserNote('<system-reminder>Your last reply was rejected: the model server could not read it, most likely a tool call that was too long or badly formed. Nothing from it was run. Make one tool call at a time with well-formed arguments. Write a large file in parts of at most 150 lines: write_file for the first part, then write_file with "append": true for the next ones.</system-reminder>');
          request.messages = [{ role: 'system', content: systemPrompt }, ...prepareImagesForModel(this.history, resolveModelVision(this.settings))] as ChatMessage[];
          attempt = -1;
          continue;
        }
        const isRateLimit = /\b429\b|rate limit|too many requests|overloaded|\b529\b|\b503\b/i.test(message);
        // A wrong key, address or model stays wrong however often it is asked.
        if (status === 401 || status === 403 || status === 404) {
          callbacks.onError?.(`Provider error: ${message}`);
          callbacks.onStatus?.('error');
          return undefined;
        }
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

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.abortController?.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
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
      || (parallelModel && call.name === 'task' && !this.subagentType && resolveSubagentType(call, mode) === 'explore');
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
    const canSeeImages = resolveModelVision(this.settings) === true;
    const roundContents = new Map<string, string>();
    for (const call of allCalls) {
      const run = runs.find((item) => item.call.id === call.id);
      if (run) roundContents.set(call.id, run.result.success ? run.result.output : run.result.error || '');
    }
    const safeIds = new Set(allCalls.filter((call) => ARZENO_CONCURRENCY_SAFE_TOOLS.has(call.name)).map((call) => call.id));
    const deferredResults = deferredResultIds(roundContents, safeIds, this.roundCapTokens, this.settings.capToolRound);
    this.history.push(...buildToolMessages(allCalls, runs, deferredResults, canSeeImages));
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
    const validationError = validateToolCall(call, this.additionalTools, this.allowedToolNames, this.modeLabel);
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

    const denial = await checkToolPermission(this.executor, this.subagentType, call, callbacks, mode);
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
      if (call.name === 'ask_user') result = await askUser(call, callbacks);
      else if (call.name === 'exit_plan_mode') result = await this.exitPlanMode(call, callbacks, mode);
      else if (call.name === 'task') result = await this.runSubagent(call, callbacks, mode);
      else if (call.name === 'tool_search') result = this.catalog.searchDeferredTools(String(call.parameters?.query || ''));
      else result = await withToolTimeout(call, this.settings.toolTimeoutSeconds, this.abortController?.signal, (signal) => {
        if (this.additionalTools.some((tool) => tool.name === call.name) && this.additionalToolExecutor) {
          return this.additionalToolExecutor(call).then((value) => value || { success: false, output: '', error: `No executor available for ${call.name}.` });
        }
        return this.executor.execute(call, signal);
      });
    } catch (error: any) {
      result = { success: false, output: '', error: error?.message || String(error) };
    }
    result = this.executor.withDirectoryInstructions(call, result);
    if (call.name === 'goal' && !this.subagentType) callbacks.onGoal?.(this.executor.activeGoal());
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

    this.rereads.track(call, result, (filePath) => this.executor.resolve(filePath));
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
Continue working toward it with the tools. When it is met and verified, call goal with action "complete" and a reason saying what you checked and what it showed; if you need something only the user can give, call goal with action "blocked" and say what you need.`;
    }
    if (goal) {
      callbacks.onAgentMessage?.(`The goal was not marked complete after ${MAX_GOAL_ROUNDS} rounds, so I am stopping here. Write "continue" to keep going.`);
    }
    return undefined;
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
        output: `User has approved your plan. Plan mode is over: you can now edit files and run commands. Start implementing it now${this.catalog.toolsForMode('agent').some((tool) => tool.name === 'todo_write') ? ', beginning with a todo list that tracks the plan\'s steps' : ''}.${decision.feedback?.trim() ? `\nThe user added: ${decision.feedback.trim()}` : ''}\n\n## Approved plan\n${plan}`
      };
    }
    if (decision.feedback?.trim()) {
      return { success: false, output: '', error: `The user wants to keep planning and did not approve the plan. Their feedback:\n${decision.feedback.trim()}\nRevise the plan accordingly (investigate more if needed), then call exit_plan_mode again.` };
    }
    this.endTurnRequested = true;
    return { success: false, output: '', error: 'The user did not approve the plan. Stop here and wait for their instructions.' };
  }

  private runSubagent(call: ToolCall, callbacks: AgentCallbacks, mode: ChatMode): Promise<ToolResult> {
    return runSubagent<ArzenoAgent>({
      subagentType: this.subagentType,
      activeChildren: this.activeChildren,
      subagentsByLabel: this.subagentsByLabel,
      stopWaiters: this.stopWaiters,
      isStopRequested: () => this.stopRequested,
      createChild: (type) => new ArzenoAgent(this.projectRoot, { ...this.settings, streamResponses: false }, [], [], {
        provider: this.provider,
        onSensitiveNotice: this.onSensitiveNotice,
        hostName: this.hostName,
        otherProjects: this.otherProjects,
        shellOwner: this.shellOwner,
        reservedPorts: this.reservedPorts,
        subagentType: type,
        additionalTools: type === 'general-purpose' ? this.additionalTools : [],
        additionalToolExecutor: this.additionalToolExecutor
      })
    }, call, callbacks, mode);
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

  /** `reportOnly`: the final answer of a run; compact only if it would not fit at all. */
  private async manageContext(systemPrompt: string, tools: ToolDefinition[], callbacks: AgentCallbacks, reportOnly = false): Promise<void> {
    const allowed = this.contextAllowance(systemPrompt, tools, reportOnly);
    this.updateRoundCap(systemPrompt, tools);
    if (estimateTokens(this.history) <= allowed) return;
    if (estimateTokens(this.history) <= allowed || this.history.length <= 1) { this.updateRoundCap(systemPrompt, tools); return; }
    await this.compact(callbacks, false, { systemPrompt, tools });
    this.updateRoundCap(systemPrompt, tools);
  }

  /** Room left before the window is really full: what one round of tool results may add. */
  private updateRoundCap(systemPrompt: string, tools: ToolDefinition[]): void {
    const room = this.contextAllowance(systemPrompt, tools, true) - estimateTokens(this.history);
    this.roundCapTokens = Math.max(2000, Math.floor(room));
  }

  /** Replaces the transcript with a structured 9-section summary so the work can continue in a fresh context. */
  private compactionCount = 0;
  /** What one round of tool results may add to the context (estimate tokens); set before each request. */
  private roundCapTokens?: number;

  private async compact(callbacks: Pick<AgentCallbacks, 'onThinking'>, aggressive: boolean, prefix?: { systemPrompt: string; tools: ToolDefinition[] }): Promise<void> {
    this.compactionCount++;
    this.executor.forgetDirectoryInstructions();
    callbacks.onThinking?.('Context is full: summarizing what was learned so far (this can take a while on slow models)...');
    const budget = this.resolveContextBudget();
    const source = buildCompactionSource(this.history, budget, aggressive);
    // The room for the summary grows with the window: 6% of it (95K gives 5.7K, 200K gives 12K), at least 1.2K, at most 24K.
    // Every further compaction of the same conversation gets 25% more room: there is more to carry over each time.
    const summaryTokens = Math.floor(Math.min(24000, Math.max(1200, Math.floor(budget * 0.06))) * Math.pow(1.25, Math.max(0, this.compactionCount - 1)));
    const stopped = () => this.stopRequested || !!this.abortController?.signal.aborted;
    let shown = '';
    const deps: CompactionDeps = {
      provider: this.provider,
      transcript: this.transcript,
      sleep: (ms) => this.sleep(ms),
      isStopped: stopped,
      signal: () => this.abortController?.signal,
      windowTokens: budget,
      ...(this.settings.streamResponses && !this.subagentType ? { onText: (text: string) => { shown = text; callbacks.onThinking?.(text, true); } } : {})
    };
    const closeShown = () => { if (shown) callbacks.onThinking?.(shown, false); shown = ''; };
    let summary = '';
    // While the conversation still fits, it is asked about as it is, so the server reuses its prompt cache.
    if (prefix && !aggressive) {
      const messages = [{ role: 'system' as const, content: prefix.systemPrompt }, ...prepareImagesForModel(this.history, resolveModelVision(this.settings))] as ChatMessage[];
      // Room also for a model that thinks first.
      const room = Math.min(summaryTokens * 2, resolveOutputTokenBudget(budget));
      const used = (estimateTokens(messages) + Math.ceil(JSON.stringify(prefix.tools).length / 4) + 800) * this.tokenScale;
      if (used + room <= budget) {
        summary = await requestSummaryInPlace(deps, { messages, temperature: this.settings.temperature, repeat_penalty: this.settings.repeatPenalty, max_tokens: room, reasoning: 'off' }, prefix.tools, summaryTokens);
        closeShown();
      }
    }
    if (!summary && !stopped()) {
      let text = source;
      // A long conversation is summarized part by part, then the partial summaries are summarized together.
      const parts = aggressive ? [] : compactionParts(this.history, budget);
      if (parts.length > 1) {
        const notes: string[] = [];
        for (let index = 0; index < parts.length && !stopped(); index++) {
          callbacks.onThinking?.(`Summarizing part ${index + 1} of ${parts.length}...`);
          const note = await requestCompactionSummary(deps, parts[index], 1500);
          closeShown();
          if (!note) break;
          notes.push(`[summary of part ${index + 1} of ${parts.length}]\n${note}`);
        }
        // A part that could not be summarized leaves the plain transcript, as before.
        if (notes.length === parts.length) text = notes.join('\n\n');
      }
      if (!stopped()) summary = await requestCompactionSummary(deps, text, summaryTokens);
      closeShown();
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
      formatUserJournal(this.userJournal, budget),
      todos.length > 0 ? `<system-reminder>Current todo list:\n${formatTodos(todos)}</system-reminder>` : '',
      this.executor.getReadFiles().length > 0 ? `Files already read in this session (they exist; re-read only when you need their exact content):\n${this.executor.getReadFiles().slice(-80).join('\n')}` : '',
      'Continue from where the conversation left off without asking the user further questions. Continue with the last task you were asked to work on, and re-read files before editing them. Never guess file names: use glob or list_directory to find files that are not listed above.'
    ].filter(Boolean);
    this.history = [{ role: 'user', content: parts.join('\n\n') }];
    this.turnStartIndex = 0;
    this.callCounts.clear();
    callbacks.onThinking?.(!summary ? 'Conversation compacted (fallback truncation).' : this.settings.streamResponses && !this.subagentType ? 'Conversation compacted.' : `Conversation compacted.\n\n${summary}`);
  }

  private async summarizeWebContent(content: string, prompt: string, signal?: AbortSignal): Promise<string> {
    // Not for a remote model: its cache holds many prompts, and the whole conversation would be paid for once more.
    if (this.lastPrompt && isLocalEndpoint(ProviderFactory.baseUrlOf(this.settings))) {
      const { systemPrompt, tools } = this.lastPrompt;
      const messages = pageQuestionMessages(systemPrompt, prepareImagesForModel(this.history, resolveModelVision(this.settings)), content, prompt);
      const budget = this.resolveContextBudget();
      // Room also for a model that thinks first.
      const room = Math.min(8000, resolveOutputTokenBudget(budget));
      const used = (estimateTokens(messages) + Math.ceil(JSON.stringify(tools).length / 4)) * this.tokenScale;
      if (used + room <= budget) {
        try {
          // The reasoning level stays that of the run: some chat templates write it at the start of the prompt.
          const request = { messages, temperature: this.settings.temperature, repeat_penalty: this.settings.repeatPenalty, max_tokens: room, reasoning: this.settings.reasoning || 'auto' };
          const answer = this.settings.streamResponses && this.provider.invokeStreamAsync
            ? await this.provider.invokeStreamAsync(request, tools, () => undefined, signal)
            : await this.provider.invokeAsync(request, tools, signal);
          return stripThinking(answer.content || '') || content.slice(0, 20000);
        } catch (error) {
          if (signal?.aborted) throw error;
          return content.slice(0, 20000);
        }
      }
    }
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
    this.suggestionAbort?.abort();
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
    await this.compact({ onThinking }, false, this.lastPrompt);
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
      const tools = this.catalog.toolsForMode(this.previewMode);
      const names = tools.map((tool) => tool.name);
      this.rememberFixedContext(buildSystemPrompt({
        projectRoot: this.projectRoot,
        model: this.provider.modelId,
        shell: describeShell(),
        mode: this.previewMode,
        toolNames: names,
        skillsCatalog: '',
        projectInstructions: loadProjectInstructions(this.projectRoot),
        memory: this.memory(),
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
    const stats = sumContextTokens(this.history, fixed);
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
    return formatContextSnapshot(fixed, this.history, this.liveRequest);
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
