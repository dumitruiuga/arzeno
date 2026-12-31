import { MEMORY_LIMITS, MemoryStore } from './arzeno/MemoryStore';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { ArzenoAgent, killBackgroundShell, listBackgroundShells } from './arzeno/ArzenoAgent';
import { ScheduleStore } from './arzeno/ScheduleStore';
import { ToolApprovalMeta, resolveOutputTokenBudget } from './arzeno/types';
import { AuditLog } from './AuditLog';
import { TelemetryLog } from './TelemetryLog';
import { AppSettings, ChatMode, Conversation, ConversationEvent, ConversationMessage, ExtensionMessage, reasoningModesFor, resolveContextWindow, resolveModelVision, FileChange, PromptAttachment, WebviewMessage } from '../types';
import { deleteStoredConversations, SettingsStore, storeActiveConversation } from '../settings';
import { readStoredProjects, searchConversations, summarizeProjects } from './ConversationSearch';
import { applyThinkingEvent } from './thinkingEvents';
import { OpenAICompatibleProvider } from '../providers/OpenAICompatibleProvider';
import { log } from '../utils/Logger';
import { HostAdapter, HostKind } from '../host/HostAdapter';

import { McpBridge } from '../mcp/McpBridge';
import { AgentStore } from './AgentStore';
import { PermissionRulesStore } from '../tools/PermissionRulesStore';
import { ProviderFactory } from '../providers/ProviderFactory';
import { IModelProvider } from '../providers/IModelProvider';
import { readAttachmentFile } from './attachments/DocumentReader';
import { getBrowser } from './browser/BrowserSession';
import { addMessageToConversation, isExecutingPlaceholder, restoreConversationEvents, retainConversationEvents, streamMessageInConversation, withAgentMessage } from './chat/conversationEvents';
import { getModeInstructions, listCustomAgents } from './chat/agentInstructions';
import { buildPrompt, getActiveFileContext } from './chat/promptBuilder';
import { buildApprovalRequest, skillApprovalSummary } from './chat/approvalPrompt';
import { normalizeSettings } from './chat/normalizeSettings';
import { ModelContext } from './chat/ModelContext';
import { TurnCheckpoints } from './chat/TurnCheckpoints';
import { UpdateManager } from './chat/UpdateManager';
import { SkillsManager } from './chat/SkillsManager';
import { askQuestionNatively, openAgentFolder, openFileFromChat } from './chat/hostActions';
import { WorkspaceFileIndex, attachDroppedFiles, pickBrowserElement, pickFiles, pickFolder } from './chat/attachments';
import { listProviderModels, testProvider } from './chat/providerActions';
import { requestCommitMessage, requestEnhancedPrompt } from './chat/promptHelpers';

/** How the system prompt names the application the agent runs in. */
const HOST_NAMES: Record<HostKind, string> = { vscode: 'VS Code', desktop: 'the Arzeno desktop app', web: 'the Arzeno web app on a server' };

/**
 * The chat session behind the UI: conversations, the agent, approvals, questions, plans, settings, skills and
 * providers. It has no VS Code dependency; everything platform-specific goes through the HostAdapter, so the
 * extension and the desktop app run the same controller.
 */
const SCHEDULE_CHECK_MS = 30000;

export class ChatController {
  private agent: ArzenoAgent;
  private settingsStore: SettingsStore;
  private settings: AppSettings;
  private conversation: ConversationMessage[];
  private conversations: Conversation[];
  private activeConversationId: string;
  private status: 'thinking' | 'tool' | 'idle' | 'error' = 'idle';
  private activity: Array<{ tool: string; content: string }> = [];
  private events: ConversationEvent[] = [];
  private pendingAttachments: PromptAttachment[] = [];
  private draftContent = '';
  private draftAttachments: PromptAttachment[] = [];
  private autoApproveTools = false;
  private skipAllTools = false;
  private pendingToolApprovals = new Map<string, (approved: boolean, feedback?: string) => void>();
  /** ask_user questions shown inline in the chat, waiting for an answer. */
  private pendingQuestions = new Map<string, (answer: string | undefined) => void>();
  /** Plans from exit_plan_mode waiting for Approve / Keep planning. */
  private pendingPlans = new Map<string, (decision: { approved: boolean; feedback?: string }) => void>();
  /** "Allow for this session" grants (approval scope keys such as "edits" or "run:npm test"). */
  private sessionAllows = new Set<string>();
  /** Prompt cards still waiting for an answer, re-sent when the webview is recreated (it keeps no state while hidden). */
  private pendingPromptMessages = new Map<string, ExtensionMessage>();
  private persistenceTimer?: ReturnType<typeof setTimeout>;
  private activeFile: PromptAttachment | undefined;
  private activeWork = new Map<string, { messageIndex: number; startedAt: number }>();
  /** Runs still going in conversations the user left: each keeps its engine and saves into its own conversation. */
  private readonly backgroundRuns = new Map<string, ArzenoAgent>();
  private selectedMode: ChatMode;
  private mcpBridge: McpBridge;
  private readonly agentStore = new AgentStore();
  private permissionStore: PermissionRulesStore;
  private readonly audit: AuditLog;
  private readonly telemetry: TelemetryLog;
  private readonly modelContext = new ModelContext(() => this.settings, async (next) => {
    await this.settingsStore.write(next);
    this.settings = this.settingsStore.read();
    this.agent.updateSettings(this.settings);
    this.sendContextInfo();
  });

  private getActiveContextK(): number {
    return resolveContextWindow(this.settings).tokens / 1000;
  }


  private readonly updates: UpdateManager;
  private readonly skills: SkillsManager;
  private readonly workspaceFiles: WorkspaceFileIndex;

  constructor(private readonly host: HostAdapter) {
    this.updates = new UpdateManager(host, (message) => this.postMessage(message), () => this.isWorking());
    this.skills = new SkillsManager(host, this.agentStore, (message) => this.postMessage(message), () => this.sendCustomAgents());
    this.workspaceFiles = new WorkspaceFileIndex(host, (message) => this.postMessage(message));
    const projectRoot = this.getProjectRoot();
    this.settingsStore = new SettingsStore(host.storage, projectRoot);
    this.selectedMode = host.storage.get<ChatMode>('arzeno.selectedMode') || 'agent';
    this.settings = this.settingsStore.read();
    this.autoApproveTools = this.settings.autoApproveTools;
    this.conversations = this.settingsStore.readConversations();
    const remembered = this.settingsStore.readActiveConversationId();
    const current = this.conversations.find((item) => item.id === remembered) || this.conversations[this.conversations.length - 1];
    this.activeConversationId = current?.id || this.newConversationRecord().id;
    this.conversation = current?.messages || [];
    this.draftContent = current?.draftContent || '';
    this.draftAttachments = current?.draftAttachments || [];
    this.activity = current?.activity || [];
    this.events = current ? restoreConversationEvents(current) : [];
    this.mcpBridge = new McpBridge(this.settings.mcpServers);
    this.audit = new AuditLog(this.host.auditLogFile?.());
    this.telemetry = new TelemetryLog();
    this.permissionStore = new PermissionRulesStore(this.settings.permissionRules);
    this.agent = this.createAgent();
    this.activeFile = getActiveFileContext(this.host);
    void this.hydrateSecretSettings();
    host.onActiveEditorChange(() => this.sendActiveFile());
    void this.mcpBridge.start();
    this.scheduleTimer = setInterval(() => this.runDueSchedules(), SCHEDULE_CHECK_MS);
    this.scheduleTimer.unref?.();
  }

  private scheduleTimer?: ReturnType<typeof setInterval>;
  private readonly scheduledQueue: string[] = [];

  /**
   * Prompts the agent scheduled with its schedule tool: when the project is idle, the next due one is sent as if the
   * user had typed it. They run only while the app is open.
   */
  private runDueSchedules(): void {
    if (this.disposed || this.activeWork.size > 0) return;
    try {
      for (const item of new ScheduleStore(this.settingsStore.workspaceId).takeDue()) this.scheduledQueue.push(item.prompt);
    } catch { /* an unreadable schedule file is skipped */ }
    const prompt = this.scheduledQueue.shift();
    if (!prompt) return;
    void this.handleMessage({ type: 'user-message', content: `[Scheduled] ${prompt}`, mode: this.selectedMode === 'plan' || this.selectedMode === 'ask' ? 'agent' : this.selectedMode });
  }

  /** Creates the agent for the active conversation, with the tools of the configured MCP servers. */
  /**
   * Creates the agent for the active conversation, with the tools of the configured MCP servers.
   * withoutLatestUserMessage: the prompt that is about to run was already added to the conversation; leave it
   * out of the restored history, because run() adds it (otherwise the model receives it twice).
   */
  /** Leaves a conversation: its run, if one is going, continues in the background and keeps saving into it. */
  private leaveConversation(conversationId: string): void {
    if (this.activeWork.has(conversationId)) this.backgroundRuns.set(conversationId, this.agent);
    else this.agent.stop();
  }

  /** The engine for a conversation: the run still going there (it keeps its own history), or a new one. */
  private engineFor(conversationId: string): ArzenoAgent {
    const running = this.backgroundRuns.get(conversationId);
    this.backgroundRuns.delete(conversationId);
    return running && this.activeWork.has(conversationId) ? running : this.createAgent();
  }

  /** Messages and events with one more agent message, merged the way the chat shows them. */
  private withAgentMessage(messages: ConversationMessage[], events: ConversationEvent[], message: ConversationMessage): { messages: ConversationMessage[]; events: ConversationEvent[] } {
    return withAgentMessage(messages, events, message);
  }

  /** Changes a conversation that is not on screen (its run goes on in the background), and saves it. */
  private saveToConversation(conversationId: string, change: (messages: ConversationMessage[], events: ConversationEvent[]) => { messages: ConversationMessage[]; events: ConversationEvent[] }): void {
    const record = this.conversations.find((item) => item.id === conversationId);
    if (!record) return;
    const next = change(record.messages || [], record.events || restoreConversationEvents(record));
    record.messages = next.messages;
    record.events = next.events;
    record.updatedAt = Date.now();
    this.saveConversations();
    this.sendConversationList();
  }

  private createAgent(conversationId?: string, withoutLatestUserMessage = false): ArzenoAgent {
    const mcpTools = this.mcpBridge?.getTools() || [];
    let conversation = this.conversation;
    let events = this.events;
    if (withoutLatestUserMessage) {
      if (conversation[conversation.length - 1]?.role === 'user') conversation = conversation.slice(0, -1);
      const lastUserEvent = events.map((event) => event.type === 'message' && event.role === 'user').lastIndexOf(true);
      if (lastUserEvent >= 0) events = [...events.slice(0, lastUserEvent), ...events.slice(lastUserEvent + 1)];
    }
    return new ArzenoAgent(this.getProjectRoot(), this.settings, conversation, events, {
      additionalTools: mcpTools.length > 0 ? mcpTools : undefined,
      additionalToolExecutor: mcpTools.length > 0 ? (toolCall) => this.mcpBridge.executeTool(toolCall) : undefined,
      conversationId,
      pastConversations: () => this.conversations.filter((item) => item.id !== (conversationId || this.activeConversationId)),
      onSensitiveNotice: (message) => this.notifySensitive(message),
      hostName: HOST_NAMES[this.host.kind],
      reservedPorts: this.host.reservedPorts?.(),
      otherProjects: () => (this.host.listProjects?.() || []).filter((project) => !project.active).map(({ name, path: projectPath }) => ({ name, path: projectPath })),
      telemetry: this.telemetry
    });
  }

  private sendCustomAgents(): void {
    this.postMessage({ type: 'custom-agents', agents: listCustomAgents(this.host.workspaceRoot()) });
  }

  private async hydrateSecretSettings(): Promise<void> {
    await this.settingsStore.ready();
    this.settings = this.settingsStore.read();
    this.autoApproveTools = this.settings.autoApproveTools;
    this.permissionStore = new PermissionRulesStore(this.settings.permissionRules);
    this.agent = this.createAgent();
    this.postMessage({ type: 'settings', settings: this.settings });
    void this.modelContext.ensureActiveModelContext();
  }

  private postMemory(): void {
    const memory = new MemoryStore(this.getProjectRoot());
    this.postMessage({ type: 'memory-state', user: memory.entries('user'), project: memory.entries('project'), limits: MEMORY_LIMITS });
  }

  private getProjectRoot(): string {
    return this.host.workspaceRoot() || process.cwd();
  }

  /**
   * Runs one prompt outside the chat panel (VS Code's chat view): the reply streams to `output`, approvals use the
   * host's modal confirmation, and `cancellation` stops the run.
   */
  public async runExternalPrompt(
    prompt: string,
    referencedPaths: string[],
    output: { markdown(text: string): void; progress(text: string): void },
    cancellation: { isCancelled(): boolean; onCancel(listener: () => void): () => void }
  ): Promise<void> {
    const attachments: PromptAttachment[] = referencedPaths.map((absolutePath) => ({ path: this.host.relativePath(absolutePath), kind: 'file' as const }));
    const referenceContext = attachments.length > 0
      ? `\n\nReferenced workspace files:\n${attachments.map((attachment) => `- ${attachment.path}`).join('\n')}`
      : '';
    let emittedContent = '';
    let settled = false;
    const emitContent = (content: string, final = false) => {
      const nextContent = String(content || '');
      const delta = nextContent.startsWith(emittedContent)
        ? nextContent.slice(emittedContent.length)
        : final ? nextContent : '';
      if (delta) output.markdown(delta);
      if (nextContent.length >= emittedContent.length || final) emittedContent = nextContent;
    };
    const disposeCancellation = cancellation.onCancel(() => this.agent.stop());
    try {
      await this.agent.run(prompt + referenceContext, {
        onAskUser: (question, options, multiSelect) => this.askUserQuestion(question, options, multiSelect),
        onToolApprovalNeeded: async (toolName, parameters, meta) => {
          const rule = this.permissionStore.check(toolName, parameters);
          if (rule === 'deny') return false;
          if (meta?.readOnly) return true;
          if (meta?.alwaysAsk) return this.confirmRisky(toolName, parameters, meta);
          if (rule === 'allow' && !meta?.crossProject) return true;
          if (meta?.crossProject) return this.host.confirm(`Arzeno wants to access a path outside the project`, meta.description || '', 'Allow');
          // Deleting files and installing skills always ask, even with auto-approve on.
          if (this.autoApproveTools && toolName !== 'delete_file' && toolName !== 'install_skill') return true;
          return this.host.confirm(`Arzeno wants to run ${toolName}`, meta?.description || JSON.stringify(parameters, null, 2).slice(0, 1500), 'Allow');
        },
        onAgentMessage: (content, streaming) => emitContent(content, !streaming),
        onThinking: () => output.progress('Thinking...'),
        onToolLog: (tool, content) => output.progress(`${tool}: ${content.split('\n')[0]}`),
        onFileChange: (change) => output.progress(`Changed ${change.filePath}`),
        onStatus: (status) => {
          if (status === 'thinking') output.progress('Thinking...');
        },
        onError: (message) => {
          settled = true;
          output.markdown(`\n\n**Error:** ${message}`);
        }
      }, 'agent', attachments);
    } finally {
      disposeCancellation();
      if (!settled && cancellation.isCancelled()) output.progress('Cancelled.');
    }
  }

  private sendConversationWork(conversationId: string): void {
    const work = this.activeWork.get(conversationId);
    this.postMessage({
      type: 'conversation-work',
      conversationId,
      messageIndex: work?.messageIndex ?? -1,
      active: Boolean(work),
      startedAt: work?.startedAt
    });
  }

  /** An agent run is in progress in this project (any conversation). */
  public isWorking(): boolean {
    return this.activeWork.size > 0;
  }

  /** Projects for the desktop sidebar (and the agent's list of readable projects). */
  public sendProjects(): void {
    const projects = this.host.listProjects?.();
    if (projects) this.postMessage({ type: 'projects', projects });
  }

  private postMessage(message: ExtensionMessage): void {
    this.host.postMessage(message);
  }

  /** The chat UI was closed; MCP servers are restarted lazily when it opens again. */
  public onUiClosed(): void {
    void this.mcpBridge.dispose();
  }

  /** Id of this project's saved history (see workspaceIdFor). */
  public get workspaceId(): string {
    return this.settingsStore.workspaceId;
  }

  /**
   * The project's history is being deleted: stop the agent and drop pending writes, so nothing saves the deleted
   * conversations again. The controller is not used afterwards.
   */
  public dispose(): void {
    this.agent.stop();
    this.cancelPendingPrompts();
    if (this.persistenceTimer) clearTimeout(this.persistenceTimer);
    this.persistenceTimer = undefined;
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    this.disposed = true;
    void this.mcpBridge.dispose();
  }

  /** Shows a conversation of this project (a global search result picked while another project was on screen). */
  public openConversation(conversationId: string): void {
    if (conversationId !== this.activeConversationId) this.selectConversation(conversationId);
  }

  private lastSearchQuery = '';
  private disposed = false;

  private sendConversationSearch(query: string): void {
    this.lastSearchQuery = query;
    const open = this.host.listProjects?.() || [];
    const root = this.host.workspaceRoot();
    const known = [...open.map((project) => project.path), ...(root ? [root] : [])];
    const stored = readStoredProjects(this.host.storage, known, root ? { workspaceId: this.workspaceId, path: root, conversations: this.conversations } : undefined);
    const openProjects = open.length > 0 ? open : root ? [{ path: root, active: true, working: this.isWorking() }] : [];
    this.postMessage({
      type: 'conversation-search-results',
      query,
      results: searchConversations(stored, query),
      projects: summarizeProjects(stored, openProjects.map((project) => project.active ? { ...project, working: this.isWorking() } : project))
    });
  }

  private async openSearchResult(workspaceId: string, conversationId: string, projectPath?: string): Promise<void> {
    if (workspaceId === this.workspaceId) {
      this.openConversation(conversationId);
      return;
    }
    if (!projectPath || !this.host.openProjectConversation) {
      this.host.notify('warning', 'Arzeno: the folder of that conversation is unknown, so it cannot be opened here.');
      return;
    }
    await storeActiveConversation(this.host.storage, workspaceId, conversationId);
    await this.host.openProjectConversation(projectPath, workspaceId, conversationId);
  }

  /** Deletes a project's saved conversations (and, in the desktop app, removes it from the sidebar). */
  private async deleteProject(workspaceId: string, projectPath?: string): Promise<void> {
    if (this.host.deleteProject) {
      await this.host.deleteProject(workspaceId, projectPath);
    } else if (workspaceId === this.workspaceId) {
      if (this.isWorking()) {
        this.host.notify('warning', 'Arzeno: stop the agent before deleting this project\'s conversations.');
        return;
      }
      this.agent.stop();
      this.cancelPendingPrompts();
      if (this.persistenceTimer) clearTimeout(this.persistenceTimer);
      this.persistenceTimer = undefined;
      await deleteStoredConversations(this.host.storage, workspaceId);
      this.conversations = [];
      this.newConversation();
    } else {
      await deleteStoredConversations(this.host.storage, workspaceId);
    }
    // The desktop app may have switched to another project; only a controller still on screen answers.
    if (!this.disposed && this.host.isUiVisible()) this.sendConversationSearch(this.lastSearchQuery);
  }

  /** The chat UI was (re)opened: refresh its conversation list. */
  public onUiOpened(): void {
    this.sendConversationList();
  }

  public async addFileToChat(absolutePath: string): Promise<void> {
    this.queueAttachment(await readAttachmentFile(absolutePath, this.host.relativePath(absolutePath)));
  }

  public async installLocal(sources?: string[], pick: 'folder' | 'file' = 'folder'): Promise<void> {
    return this.skills.installLocal(sources, pick);
  }

  public addFolderToChat(absolutePath: string): void {
    const entries: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 3 || entries.length >= 200) return;
      let children: fs.Dirent[];
      try { children = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of children) {
        if (entries.length >= 200) return;
        if (['node_modules', '.git', 'out', '.arzeno'].includes(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        entries.push(path.relative(absolutePath, fullPath) + (entry.isDirectory() ? '/' : ''));
        if (entry.isDirectory()) walk(fullPath, depth + 1);
      }
    };
    walk(absolutePath, 0);
    this.queueAttachment({ path: this.host.relativePath(absolutePath), kind: 'folder', content: entries.join('\n') });
  }

  private queueAttachment(attachment: PromptAttachment): void {
    this.draftAttachments = [...this.draftAttachments, attachment].slice(-10);
    this.persistConversation();
    if (this.host.isUiVisible()) {
      this.postMessage({ type: 'attachments', attachments: [attachment] });
    } else {
      this.pendingAttachments.push(attachment);
    }
  }

  /** Handles a message from the chat UI. */
  public async handleMessage(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case 'check-update':
        await this.updates.refreshUpdate(message.force === true);
        break;

      case 'install-update':
        await this.updates.installUpdate();
        break;

      case 'webview-ready':
        this.postMessage({ type: 'ready' });
        void this.updates.refreshUpdate(false, true);
        this.postMessage({ type: 'host-info', kind: this.host.kind, workspace: this.host.workspaceRoot() });
        this.sendProjects();
        this.postMessage({ type: 'selected-mode', mode: this.selectedMode });
        this.postMessage({ type: 'settings', settings: this.settings });
        this.postConversation();
        this.sendConversationWork(this.activeConversationId);
        this.postMessage({ type: 'agent-status', status: this.status });
        this.postMessage({ type: 'draft', content: this.draftContent, attachments: this.draftAttachments });
        this.sendContextInfo();
        void this.detectReasoningLevels();
        // A hidden view is destroyed with its cards; the agent is still waiting for these answers.
        for (const prompt of this.pendingPromptMessages.values()) this.postMessage(prompt);
        this.sendActiveFile();
        this.sendCustomAgents();
        void this.skills.sendStoreItems();
        this.skills.sendInstalledItems();
        void this.workspaceFiles.sendWorkspaceFiles();
        if (this.pendingAttachments.length > 0) {
          this.postMessage({ type: 'attachments', attachments: this.pendingAttachments });
          this.pendingAttachments = [];
        }
        this.sendConversationList();
        break;

      case 'mode-change':
        this.selectedMode = message.mode || 'agent';
        void this.host.storage.update('arzeno.selectedMode', this.selectedMode);
        this.agent.setPreviewMode(this.selectedMode);
        this.sendContextInfo();
        break;

      case 'workspace-files-request':
        void this.workspaceFiles.sendWorkspaceFiles();
        break;

      case 'background-tasks-request':
        this.postMessage({ type: 'background-tasks', shells: listBackgroundShells() });
        break;
      case 'background-shell-kill':
        try { killBackgroundShell(message.id); } catch { /* already gone */ }
        this.postMessage({ type: 'background-tasks', shells: listBackgroundShells() });
        break;
      case 'context-snapshot-request': {
        if (!message.agent) {
          const snapshot = this.agent.getContextSnapshot();
          this.postMessage({ type: 'context-snapshot', content: message.masked ? this.agent.maskForView(snapshot) : snapshot, redacting: this.agent.isRedacting() });
          break;
        }
        // A sub-agent's own context (same viewer, its own token counts).
        const sub = this.agent.getSubagentContext(message.agent);
        this.postMessage(sub
          ? { type: 'context-snapshot', agent: message.agent, content: message.masked ? this.agent.maskForView(sub.snapshot) : sub.snapshot, redacting: this.agent.isRedacting(), running: sub.running, stats: { ...sub.stats, maxTokens: sub.maxTokens, reservedTokens: resolveOutputTokenBudget(sub.maxTokens), usedTokens: sub.stats.messagesTokens + sub.stats.toolTokens + sub.stats.systemTokens } }
          : { type: 'context-snapshot', agent: message.agent, content: 'The context of this sub-agent is no longer available: it is kept only while the app runs and the conversation is open.' });
        break;
      }

      case 'enhance-prompt':
        await this.enhancePrompt(message.content);
        break;

      case 'user-message':
        this.skipAllTools = false;
        const conversationIdAtStart = this.activeConversationId;
        this.activity = [];
        this.draftContent = '';
        this.draftAttachments = [];
        this.persistConversation();
        this.addConversationMessage({
          role: 'user',
          content: message.content,
          references: message.attachments || []
        });
        this.activeWork.set(conversationIdAtStart, { messageIndex: this.conversation.length - 1, startedAt: Date.now() });
        this.sendConversationWork(conversationIdAtStart);
        this.postMessage({ type: 'agent-status', status: 'thinking' });
        this.sendContextInfo();
        // The agent keeps its full transcript (including tool calls) between turns
        // as long as the visible conversation was not edited in the meantime.
        if (this.agent.canContinue(conversationIdAtStart, this.conversation.length)) {
          this.agent.updateSettings(this.settings);
        } else {
          this.agent = this.createAgent(conversationIdAtStart, true);
        }
        const runningAgent = this.agent;
        const specialistInstructions = getModeInstructions(message.mode, this.host.workspaceRoot());
        await this.turnCheckpoints.take(conversationIdAtStart, this.conversation.length - 1);
        void this.agent.run(buildPrompt(this.host, message.content, message.attachments), {
          onAskUser: (question, options, multiSelect) => this.activeConversationId !== conversationIdAtStart
            ? Promise.resolve(undefined)
            : this.askUserQuestion(question, options, multiSelect),
          onToolApprovalNeeded: (toolName, parameters, meta) => this.decideToolApproval(conversationIdAtStart, toolName, parameters, meta),
          onPlanApproval: (plan) => this.activeConversationId !== conversationIdAtStart
            ? Promise.resolve({ approved: false })
            : this.requestPlanApproval(plan),
          onModeChange: (nextMode) => {
            if (this.activeConversationId !== conversationIdAtStart) return;
            this.selectedMode = nextMode;
            void this.host.storage.update('arzeno.selectedMode', nextMode);
            this.postMessage({ type: 'selected-mode', mode: nextMode });
          },
          onAgentMessage: (content, streaming, metrics) => {
            if (this.activeConversationId !== conversationIdAtStart) {
              if (!streaming) this.saveToConversation(conversationIdAtStart, (messages, events) => this.withAgentMessage(messages, events, { role: 'agent', content, metrics }));
              return;
            }
            this.postMessage({ type: 'agent-message', role: 'agent', content, streaming, metrics });
            if (streaming) this.updateConversationMessage({ role: 'agent', content });
            else this.addConversationMessage({ role: 'agent', content, metrics });
            this.sendContextInfo();
          },
          onMetrics: (metrics) => {
            if (this.activeConversationId === conversationIdAtStart) this.postMessage({ type: 'generation-metrics', metrics });
          },
          onThinking: (content, streaming) => {
            // Saved with the conversation's events (never its messages: the model's history skips them), so the
            // reasoning is still there after a reload. A run in the background saves only the finished entries.
            if (this.activeConversationId !== conversationIdAtStart) {
              if (!streaming) this.saveToConversation(conversationIdAtStart, (messages, events) => ({ messages, events: this.retainConversationEvents(applyThinkingEvent(events, content, false)) }));
              return;
            }
            this.postMessage({ type: 'agent-message', role: 'thinking', content, streaming });
            this.events = this.retainConversationEvents(applyThinkingEvent(this.events, content, !!streaming));
            this.persistConversation(!streaming);
            this.sendContextInfo();
          },
          onToolProgress: (progress) => {
            if (this.activeConversationId === conversationIdAtStart) this.postMessage({ type: 'tool-progress', progress });
          },
          onGoal: (goal) => {
            if (this.activeConversationId === conversationIdAtStart) this.postMessage({ type: 'goal', goal });
          },
          onToolLog: (tool, content, filePath) => {
            if (this.activeConversationId !== conversationIdAtStart) {
              const shown = filePath ? `FILE_PATH: ${filePath}\n${content}` : content;
              if (!isExecutingPlaceholder(content)) this.saveToConversation(conversationIdAtStart, (messages, events) => ({ messages, events: this.retainConversationEvents([...events, { type: 'tool' as const, tool, content: shown }]) }));
              return;
            }
            const isSkillTool = tool === 'list_skills' || tool === 'load_skill' || tool === 'search_skills' || tool === 'install_skill';
            if (isExecutingPlaceholder(content) && !isSkillTool) return;
            const skillMessage = content === 'Executing...'
              ? '🧩 Preparing skill workflow...'
              : content.includes('🧩')
                ? content
                : isSkillTool
                  ? `🧩 Skill workflow · ${content}`
                  : content;
            const displayContent = filePath ? `FILE_PATH: ${filePath}\n${skillMessage}` : skillMessage;
            this.activity = [...this.activity, { tool, content: displayContent }].slice(-100);
            this.events = [...this.events, { type: 'tool' as const, tool, content: displayContent }].slice(-300);
            this.persistConversation();
            this.postMessage({ type: 'tool-log', tool, content: displayContent });
            this.sendContextInfo();
          },
          onFileChange: (change) => {
            if (this.activeConversationId !== conversationIdAtStart) {
              this.saveToConversation(conversationIdAtStart, (messages, events) => ({ messages, events: this.retainConversationEvents([...events, { type: 'file-change' as const, change }]) }));
              return;
            }
            this.events = [...this.events, { type: 'file-change' as const, change }].slice(-300);
            this.persistConversation();
            this.postMessage({ type: 'file-change', change });
          },
          onStatus: (status) => {
            // Clear the "working" marker even when the user has switched away, or it stays on forever.
            if (status === 'idle' || status === 'error') {
              this.activeWork.delete(conversationIdAtStart);
              if (this.backgroundRuns.get(conversationIdAtStart) === runningAgent) this.backgroundRuns.delete(conversationIdAtStart);
              this.sendConversationWork(conversationIdAtStart);
            }
            if (this.activeConversationId !== conversationIdAtStart) return;
            this.status = status;
            this.persistConversation();
            this.postMessage({ type: 'agent-status', status });
          },
          onError: (err) => {
            if (this.activeConversationId === conversationIdAtStart) this.postMessage({ type: 'error', message: err });
            else this.saveToConversation(conversationIdAtStart, (messages, events) => this.withAgentMessage(messages, events, { role: 'agent', content: `⚠ ${err}` }));
          }
        }, message.mode, message.attachments, specialistInstructions).then(() => {
          if (this.activeConversationId === conversationIdAtStart) {
            runningAgent.markConversationLength(this.conversation.length);
            void this.suggestNextPrompt(conversationIdAtStart, this.conversation.length);
          }
        });
        this.sendContextInfo();
        break;

      case 'draft-change':
        this.draftContent = message.content || '';
        this.draftAttachments = (message.attachments || []).slice(-10);
        {
          // Kept in its conversation at once (the user may switch right away), written to disk when the typing pauses.
          const active = this.conversations.find((item) => item.id === this.activeConversationId);
          if (active) Object.assign(active, { draftContent: this.draftContent, draftAttachments: this.draftAttachments });
        }
        this.persistConversation(false);
        break;

      case 'agent-guidance': {
        if (!message.content.trim()) break;
        // The run ended meanwhile: the message starts a new one, so it is not lost.
        if (!this.activeWork.has(this.activeConversationId)) {
          const mode = this.selectedMode;
          const started = this.handleMessage({ type: 'user-message', content: message.content, mode, attachments: message.references });
          this.postMessage({ type: 'conversation', messages: this.conversation, events: this.events });
          await started;
          break;
        }
        this.agent.addGuidance(message.content);
        // Kept and sent to every page. Marked: it is not a conversation message, so fork and rewind do not count it.
        const event: ConversationEvent = { type: 'message', role: 'user', content: `Suggestion: ${message.content}`, references: message.references, guidance: true };
        this.events.push(event);
        this.persistConversation();
        this.postMessage({ type: 'guidance-added', message: event });
        this.postMessage({ type: 'tool-log', tool: 'guidance', content: 'Suggestion queued for the next step.' });
        break;
      }

      case 'browser-pick':
        void pickBrowserElement((m) => this.postMessage(m));
        break;
      case 'browser-pick-cancel':
        getBrowser().cancelPick();
        break;
      case 'browser-open':
        // The user opened it from the chat, so no approval: the agent's own navigation still asks per site.
        void getBrowser().show(message.url)
          .then((url) => this.postMessage({ type: 'browser-open-state', state: 'ok', message: url }))
          .catch((error: any) => this.postMessage({ type: 'browser-open-state', state: 'error', message: error?.message || String(error) }));
        break;
      case 'attach-file-data':
        void attachDroppedFiles((m) => this.postMessage(m), message.files);
        break;
      case 'pick-files':
        void pickFiles(this.host, (m) => this.postMessage(m));
        break;

      case 'pick-folder':
        void pickFolder(this.host, (m) => this.postMessage(m));
        break;

      case 'attach-workspace-path':
        this.attachWorkspacePath(message.path, message.kind);
        break;

      case 'new-conversation':
        this.newConversation();
        break;

      case 'select-conversation':
        this.selectConversation(message.id);
        break;

      case 'delete-conversation':
        this.deleteConversation(message.id);
        break;

      case 'message-action':
        this.handleMessageAction(message.action, message.role, message.content);
        break;

      case 'stop-agent': {
        const killed = this.agent.stopEverything();
        this.activeWork.delete(this.activeConversationId);
        this.sendConversationWork(this.activeConversationId);
        this.cancelPendingPrompts();
        if (killed > 0) log(`Stopped ${killed} background command(s) of the conversation.`);
        this.postMessage({ type: 'background-tasks', shells: listBackgroundShells() });
        break;
      }

      case 'compress-context': {
        this.postMessage({ type: 'agent-status', status: 'thinking' });
        const compressed = await this.agent.compressContext((content, streaming) => {
          this.postMessage({ type: 'agent-message', role: 'thinking', content, streaming });
          if (!streaming) this.sendContextInfo();
        });
        this.postMessage({
          type: 'tool-log',
          tool: 'context',
          content: compressed ? 'Context compressed with AI summarization. Recent messages were kept.' : 'Context is already compact.'
        });
        this.postMessage({ type: 'agent-status', status: 'idle' });
        this.sendContextInfo();
        break;
      }

      case 'approve':
        if (message.scope === 'session' && typeof message.scopeKey === 'string' && message.scopeKey) {
          this.sessionAllows.add(message.scopeKey);
          this.audit.record({ actor: this.auditActor(), host: this.host.kind, project: this.getProjectRoot(), conversationId: this.activeConversationId, tool: 'session-grant', parameters: { scope: message.scopeKey }, decision: 'approved', via: 'user' });
        }
        this.resolveToolApproval(message.id, true);
        break;

      case 'reject':
        this.resolveToolApproval(message.id, false, typeof message.feedback === 'string' ? message.feedback : undefined);
        break;

      case 'question-answer': {
        const resolve = this.pendingQuestions.get(message.id);
        this.pendingQuestions.delete(message.id);
        this.pendingPromptMessages.delete(message.id);
        resolve?.(typeof message.answer === 'string' && message.answer.trim() ? message.answer.trim() : undefined);
        break;
      }

      case 'plan-decision': {
        const resolve = this.pendingPlans.get(message.id);
        this.pendingPlans.delete(message.id);
        this.pendingPromptMessages.delete(message.id);
        resolve?.({ approved: message.approved === true, feedback: typeof message.feedback === 'string' ? message.feedback : undefined });
        break;
      }

      case 'skip-all':
        this.skipAllTools = true;
        for (const [id, resolve] of this.pendingToolApprovals) {
          this.pendingPromptMessages.delete(id);
          resolve(false);
        }
        this.pendingToolApprovals.clear();
        break;

      case 'auto-approve-change':
        this.autoApproveTools = message.enabled;
        break;

      case 'settings-change':
        this.applySettings(message.settings).catch((error: any) => {
          this.postMessage({ type: 'error', message: `Could not save settings: ${error?.message || error}` });
        });
        break;

      case 'test-provider':
        void testProvider(this.host, (m) => this.postMessage(m), message.provider);
        break;

      case 'list-provider-models':
        void listProviderModels((m) => this.postMessage(m), message.provider, (id, models) => this.modelContext.saveDetectedContexts(id, models));
        break;

      case 'open-agent-folder':
        void openAgentFolder(this.host, (m) => this.postMessage(m));
        break;

      case 'install-store-item':
        void this.skills.installStoreItem(message.id);
        break;

      case 'uninstall-store-item':
        void this.skills.uninstallStoreItem(message.id);
        break;

      case 'check-store-update':
        void this.skills.checkStoreUpdate(message.id);
        break;

      case 'update-store-item':
        void this.skills.updateStoreItem(message.id);
        break;

      case 'search-store':
        void this.skills.searchStore(message.query);
        break;

      case 'open-folder':
        void this.host.chooseWorkspaceFolder?.();
        break;
      case 'project-switch':
        void this.host.switchProject?.(message.path);
        break;
      case 'project-remove':
        void this.host.removeProject?.(message.path).then(() => this.sendProjects());
        break;
      case 'conversation-search':
        this.sendConversationSearch(message.query || '');
        break;
      case 'conversation-open':
        await this.openSearchResult(message.workspaceId, message.conversationId, message.projectPath);
        break;
      case 'project-delete':
        await this.deleteProject(message.workspaceId, message.projectPath);
        break;

      case 'refresh-store':
        void this.skills.sendStoreItems();
        this.skills.sendInstalledItems();
        break;

      case 'install-local':
        void this.installLocal(undefined, message.pick === 'file' ? 'file' : 'folder');
        break;

      case 'get-memory':
        this.postMemory();
        break;

      case 'remove-memory':
        try {
          new MemoryStore(this.getProjectRoot()).remove(message.target === 'user' ? 'user' : 'project', String(message.entry));
        } catch (error: any) {
          this.postMessage({ type: 'error', message: `Could not change memory: ${error?.message || error}` });
        }
        this.postMemory();
        break;

      case 'remove-installed':
        void this.skills.removeInstalledItem(message.path);
        break;

      case 'undo-file-change':
        this.undoFileChange(message.change);
        this.setFileChangeDecision(message.change, 'undone');
        break;

      case 'file-change-decision':
        this.setFileChangeDecision(message.change, message.decision);
        break;

      case 'open-file':
        void openFileFromChat(this.host, () => this.getProjectRoot(), (m) => this.postMessage(m), message.filePath, typeof message.line === 'number' ? message.line : undefined);
        break;

      case 'open-diff':
        this.openDiff(message.change);
        break;
    }
  }

  private undoFileChange(change: FileChange): void {
    const result = this.agent.undoChange(change);
    this.postMessage({ type: 'agent-message', role: 'agent', content: result.success ? result.output : `Undo failed: ${result.error}` });
  }

  /** Records the decision on every file-change event for this path (kept/skipped/undone) and persists it. */
  private setFileChangeDecision(change: FileChange, decision: 'kept' | 'skipped' | 'undone'): void {
    this.events = this.events.map((event) => event.type === 'file-change' && event.change.filePath === change.filePath ? { ...event, decision } : event);
    this.persistConversation();
  }

  /** Resolves every approval, question and plan prompt that is still open (the run was stopped). */
  private cancelPendingPrompts(): void {
    for (const resolve of this.pendingToolApprovals.values()) resolve(false);
    this.pendingToolApprovals.clear();
    for (const resolve of this.pendingQuestions.values()) resolve(undefined);
    this.pendingQuestions.clear();
    for (const resolve of this.pendingPlans.values()) resolve({ approved: false });
    this.pendingPlans.clear();
    this.pendingPromptMessages.clear();
    this.postMessage({ type: 'prompts-cancelled' });
  }

  private postPrompt(message: ExtensionMessage & { id: string }): void {
    this.pendingPromptMessages.set(message.id, message);
    this.postMessage(message);
  }

  /** Shows the plan from exit_plan_mode as an inline card with Approve / Keep planning. */
  private requestPlanApproval(plan: string): Promise<{ approved: boolean; feedback?: string }> {
    if (!this.host.isUiVisible()) return Promise.resolve({ approved: false, feedback: 'Plan approval is only available in the chat panel.' });
    const id = `plan-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.postPrompt({ type: 'plan-request', id, plan });
    return new Promise((resolve) => this.pendingPlans.set(id, resolve));
  }

  /**
   * Shows an ask_user question. In the chat panel it is an inline card (options, multi-select, free-form answer);
   * without the panel (chat participant) it falls back to a native QuickPick.
   */
  private async askUserQuestion(question: string, options: Array<{ label: string; description?: string }>, multiSelect: boolean): Promise<string | undefined> {
    if (this.host.isUiVisible()) {
      const id = `question-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this.postPrompt({ type: 'question-request', id, question, options, multiSelect });
      return new Promise((resolve) => this.pendingQuestions.set(id, resolve));
    }
    return askQuestionNatively(this.host, question, options, multiSelect);
  }

  /**
   * Decides whether a tool call may run, and records the decision in the audit log: what was allowed or refused,
   * and by what (a rule, auto-approve, an earlier "allow for this session", or the user's own answer).
   * Read-only calls are not recorded; they change nothing.
   */
  private auditActor(): string | undefined {
    try { return this.host.auditActor?.() ?? os.userInfo().username; } catch { return undefined; }
  }

  private async decideToolApproval(conversationId: string, toolName: string, parameters: Record<string, any>, meta?: ToolApprovalMeta): Promise<boolean> {
    const finish = (approved: boolean, via: string, waitedMs?: number): boolean => {
      this.audit.record({
        actor: this.auditActor(),
        host: this.host.kind,
        project: this.getProjectRoot(),
        conversationId,
        tool: toolName,
        parameters,
        decision: approved ? 'approved' : 'denied',
        via,
        feedback: !approved ? meta?.feedback : undefined,
        waitedMs
      });
      return approved;
    };
    const askUser = async (): Promise<boolean> => {
      const asked = Date.now();
      const approved = await this.requestToolApproval(toolName, parameters, meta);
      return finish(approved, 'user', Date.now() - asked);
    };
    if (this.activeConversationId !== conversationId) return finish(false, 'conversation-not-in-view');
    const rule = this.permissionStore.check(toolName, parameters);
    if (rule === 'deny') return finish(false, 'rule-deny');
    if (meta?.readOnly) return true;
    // A destructive command asks every time: no rule, session grant or auto-approve answers for the user.
    if (meta?.alwaysAsk) return askUser();
    // Reading another project asks even with auto-approve on; "allow for this session" covers that project.
    if (meta?.crossProject) return meta.scopeKey && this.sessionAllows.has(meta.scopeKey) ? finish(true, 'session-allow') : askUser();
    // Deleting files and installing skills always ask, even with auto-approve on.
    if (toolName === 'install_skill' || toolName === 'delete_file') return askUser();
    if (this.autoApproveTools) return finish(true, 'auto-approve');
    if (rule === 'allow') return finish(true, 'rule-allow');
    if (meta?.scopeKey && this.sessionAllows.has(meta.scopeKey)) return finish(true, 'session-allow');
    if (this.skipAllTools) return finish(false, 'skip-all');
    return askUser();
  }

  /** The modal for a destructive command; one of the worst is confirmed twice, like on its card. */
  private async confirmRisky(toolName: string, parameters: Record<string, any>, meta: ToolApprovalMeta): Promise<boolean> {
    const detail = meta.description || JSON.stringify(parameters, null, 2).slice(0, 1500);
    if (!await this.host.confirm(`DANGER: Arzeno wants to run ${toolName}`, detail, meta.critical ? 'Continue' : 'Allow')) return false;
    return !meta.critical || this.host.confirm('Are you sure? This may not be reversible.', detail, 'Run it');
  }

  private async requestToolApproval(toolName: string, parameters: Record<string, any>, meta?: ToolApprovalMeta): Promise<boolean> {
    if (this.skipAllTools) return Promise.resolve(false);
    if (!this.host.isUiVisible()) {
      // No chat panel to show the card in: ask with a native modal instead of waiting forever.
      if (meta?.alwaysAsk) return this.confirmRisky(toolName, parameters, meta);
      return this.host.confirm(`Arzeno wants to run ${toolName}`, meta?.description || JSON.stringify(parameters, null, 2).slice(0, 1500), 'Allow');
    }
    const id = `tool-approval-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const skillSummary = toolName === 'install_skill' && typeof parameters.skill_id === 'string' ? await skillApprovalSummary(this.agentStore, parameters) : undefined;
    this.postPrompt(buildApprovalRequest(id, toolName, parameters, meta, skillSummary));
    return new Promise((resolve) => this.pendingToolApprovals.set(id, (approved, feedback) => {
      if (!approved && feedback?.trim() && meta) meta.feedback = feedback.trim();
      resolve(approved);
    }));
  }

  private resolveToolApproval(id: string, approved: boolean, feedback?: string): void {
    const resolve = this.pendingToolApprovals.get(id);
    if (!resolve) return;
    this.pendingToolApprovals.delete(id);
    this.pendingPromptMessages.delete(id);
    resolve(approved, feedback);
  }

  private async openDiff(change: FileChange): Promise<void> {
    try {
      await this.host.showDiff(change, path.resolve(this.getProjectRoot(), change.filePath));
    } catch (error: any) {
      this.postMessage({ type: 'error', message: `Could not open diff for ${change.filePath}: ${error?.message || error}` });
    }
  }

  /**
   * Persist a settings change, rebuild the agent's provider, and echo the
   * persisted snapshot back to the webview (API keys stay populated in the
   * in-memory copy; the stored copy is safe).
   */
  private async applySettings(settings: AppSettings): Promise<void> {
    const normalized = normalizeSettings(settings);

    this.settings = normalized;
    this.autoApproveTools = normalized.autoApproveTools;
    this.permissionStore = new PermissionRulesStore(normalized.permissionRules);
    await this.settingsStore.write(normalized);
    this.settings = this.settingsStore.read();
    this.agent.updateSettings(this.settings);

    if (this.status === 'idle' || this.status === 'error') {
      this.agent = this.createAgent();
    }

    // Echo settings back to the webview.
    this.postMessage({ type: 'settings', settings: this.settings });
    this.postMessage({ type: 'agent-message', role: 'agent', content: 'Settings saved.' });
    void this.modelContext.ensureActiveModelContext();
    void this.detectReasoningLevels();
  }

  private addConversationMessage(message: ConversationMessage): void {
    const next = addMessageToConversation(this.conversation, this.events, message);
    this.conversation = next.messages;
    this.events = next.events;
    this.persistConversation();
    this.sendConversationList();
  }

  private handleMessageAction(action: 'delete' | 'fork' | 'rewind', role: ConversationMessage['role'], content: string): void {
    const index = this.conversation.findIndex((message) => message.role === role && message.content === content);
    if (index < 0) return;
    if (action === 'rewind') {
      void this.rewindTo(index);
      return;
    }
    if (action === 'delete') {
      this.conversation = this.conversation.filter((_, messageIndex) => messageIndex !== index);
      this.events = this.events.filter((event) => event.type !== 'message' || event.role !== role || event.content !== content);
      this.persistConversation();
      this.postMessage({ type: 'conversation', messages: this.conversation, events: this.events });
      return;
    }
    // The current engine is replaced below; its run (if any) goes on in the conversation it belongs to.
    this.leaveConversation(this.activeConversationId);
    this.cancelPendingPrompts();
    const record = this.newConversationRecord();
    record.title = `Fork of ${this.conversations.find((conversation) => conversation.id === this.activeConversationId)?.title || 'conversation'}`;
    record.messages = this.conversation.slice(0, index + 1);
    record.updatedAt = Date.now();
    this.activeConversationId = record.id;
    this.conversation = record.messages;
    let messageCount = 0;
    this.events = this.events.filter((event) => {
      if (event.type === 'message' && event.role !== 'thinking' && !event.guidance) messageCount++;
      return messageCount <= index + 1;
    });
    this.agent = this.createAgent();
    this.saveConversations();
    this.postMessage({ type: 'conversation', messages: this.conversation, events: this.events });
    this.sendConversationList();
  }

  /**
   * Goes back to the moment before message `index`: the messages from it on are removed and the files the agent
   * changed after that point are put back as they were (the diffs it recorded are applied in reverse).
   */
  private readonly turnCheckpoints = new TurnCheckpoints(() => this.settings.turnSnapshots !== false, () => this.getProjectRoot());

  private async rewindTo(index: number): Promise<void> {
    if (this.activeWork.size > 0) {
      this.postMessage({ type: 'agent-message', role: 'agent', content: 'Stop the agent before rewinding the conversation.' });
      return;
    }
    let seen = 0;
    let cut = this.events.length;
    for (let position = 0; position < this.events.length; position++) {
      const event = this.events[position];
      if (event.type === 'message' && event.role !== 'thinking' && !event.guidance) {
        if (seen === index) { cut = position; break; }
        seen++;
      }
    }
    const changes = this.events.slice(cut).filter((event): event is Extract<ConversationEvent, { type: 'file-change' }> => event.type === 'file-change' && event.decision !== 'undone');
    const files = new Set(changes.map((event) => event.change.filePath));
    const removed = this.conversation.length - index;
    const detail = `${removed} message${removed === 1 ? '' : 's'} will be removed${files.size > 0 ? ` and ${files.size} file${files.size === 1 ? '' : 's'} changed since then will be restored: ${[...files].slice(0, 8).join(', ')}` : ''}.`;
    const checkpoint = this.turnCheckpoints.get(this.activeConversationId, index);
    const shellChanges = checkpoint ? await this.turnCheckpoints.snapshots()?.changedSince(checkpoint) : undefined;
    const shellCount = shellChanges ? shellChanges.restore.length + shellChanges.remove.length : 0;
    const fullDetail = shellCount > 0 ? `${detail} In total ${shellCount} file${shellCount === 1 ? '' : 's'} in the project differ from before this message (including changes made by commands) and will be put back.` : detail;
    if (!(await this.host.confirm('Rewind the conversation to before this message?', fullDetail, 'Rewind'))) return;
    for (const event of [...changes].reverse()) this.agent.undoChange(event.change);
    if (checkpoint && shellCount > 0) await this.turnCheckpoints.snapshots()?.restore(checkpoint);
    this.leaveConversation(this.activeConversationId);
    this.cancelPendingPrompts();
    this.conversation = this.conversation.slice(0, index);
    this.events = this.events.slice(0, cut);
    this.agent = this.createAgent();
    this.persistConversation();
    this.postMessage({ type: 'conversation', messages: this.conversation, events: this.events });
    this.sendConversationList();
  }

  private updateConversationMessage(message: ConversationMessage): void {
    const next = streamMessageInConversation(this.conversation, this.events, message);
    this.conversation = next.messages;
    this.events = next.events;
    this.persistConversation(false);
  }

  private retainConversationEvents(events: ConversationEvent[]): ConversationEvent[] {
    return retainConversationEvents(events);
  }

  private persistConversation(immediate = true): void {
    if (this.disposed) return;
    const active = this.conversations.find((item) => item.id === this.activeConversationId);
    if (active) {
      active.messages = this.conversation;
      active.draftContent = this.draftContent;
      active.draftAttachments = this.draftAttachments;
      active.activity = this.activity;
      active.events = this.events;
      active.updatedAt = Date.now();
      const firstUserMessage = this.conversation.find((message) => message.role === 'user');
      if (active.title === 'New conversation' && firstUserMessage) active.title = firstUserMessage.content.slice(0, 42) || 'New conversation';
    }
    if (!immediate) {
      if (this.persistenceTimer) clearTimeout(this.persistenceTimer);
      this.persistenceTimer = setTimeout(() => {
        this.persistenceTimer = undefined;
        this.persistConversation();
      }, 250);
      return;
    }
    this.saveConversations();
    this.sendConversationList();
  }

  /** Saves the conversations and which one is open, so the project reopens on it. */
  private saveConversations(): void {
    if (this.disposed) return;
    void this.settingsStore.writeConversations(this.conversations, [this.activeConversationId, ...this.activeWork.keys()]);
    void this.settingsStore.writeActiveConversationId(this.activeConversationId);
  }

  private newConversationRecord(): Conversation {
    const record = { id: `conversation-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, title: 'New conversation', messages: [], updatedAt: Date.now() };
    this.conversations.push(record);
    return record;
  }

  private newConversation(): void {
    const previousConversationId = this.activeConversationId;
    this.leaveConversation(previousConversationId);
    this.cancelPendingPrompts();
    const record = this.newConversationRecord();
    this.activeConversationId = record.id;
    this.conversation = [];
    this.draftContent = '';
    this.draftAttachments = [];
    this.events = [];
    this.activity = [];
    this.status = 'idle';
    this.agent = this.createAgent();
    this.saveConversations();
    this.postMessage({ type: 'conversation', messages: [] });
    this.sendConversationWork(record.id);
    this.postMessage({ type: 'draft', content: '', attachments: [] });
    this.sendContextInfo();
    this.sendConversationList();
  }

  private selectConversation(id: string): void {
    const selected = this.conversations.find((item) => item.id === id);
    if (!selected) return;
    this.leaveConversation(this.activeConversationId);
    this.cancelPendingPrompts();
    this.activeConversationId = selected.id;
    this.conversation = selected.messages;
    this.draftContent = selected.draftContent || '';
    this.draftAttachments = selected.draftAttachments || [];
    this.events = restoreConversationEvents(selected);
    this.activity = selected.activity || [];
    this.status = 'idle';
    this.agent = this.engineFor(selected.id);
    this.persistConversation();
    this.postConversation();
    this.sendConversationWork(this.activeConversationId);
    this.postMessage({ type: 'draft', content: this.draftContent, attachments: this.draftAttachments });
    this.sendConversationList();
  }

  private deleteConversation(id: string): void {
    // Deleting a conversation that runs in the background stops its run (the visible one is handled below).
    if (id !== this.activeConversationId) {
      this.backgroundRuns.get(id)?.stop();
      this.backgroundRuns.delete(id);
    }
    this.activeWork.delete(id);
    this.conversations = this.conversations.filter((item) => item.id !== id);
    if (id !== this.activeConversationId && this.conversations.some((item) => item.id === this.activeConversationId)) {
      // Deleting another conversation must not touch the active one (or its running engine).
      this.saveConversations();
      this.sendConversationList();
      return;
    }
    // The engine is about to be replaced: stop it, or it keeps running (and editing files) with no way to stop it.
    this.agent.stop();
    this.cancelPendingPrompts();
    if (this.conversations.length === 0) this.newConversationRecord();
    const next = this.conversations[this.conversations.length - 1];
    this.activeConversationId = next.id;
    this.conversation = next.messages;
    this.draftContent = next.draftContent || '';
    this.draftAttachments = next.draftAttachments || [];
    this.events = restoreConversationEvents(next);
    this.activity = next.activity || [];
    this.status = 'idle';
    this.agent = this.createAgent();
    this.saveConversations();
    this.postConversation();
    this.sendConversationWork(this.activeConversationId);
    this.postMessage({ type: 'draft', content: this.draftContent, attachments: this.draftAttachments });
    this.sendConversationList();
  }

  private postConversation(): void {
    const kept = this.conversations.find((item) => item.id === this.activeConversationId)?.suggestions;
    const suggestions = kept && kept.after === this.conversation[this.conversation.length - 1]?.content ? kept.items : undefined;
    this.postMessage({ type: 'conversation', messages: this.conversation, events: this.events, suggestions });
  }

  private sendConversationList(): void {
    this.postMessage({
      type: 'conversation-list',
      conversations: this.conversations.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
      activeId: this.activeConversationId
    });
  }

  private sendContextInfo(): void {
    this.agent.setPreviewMode(this.selectedMode);
    const stats = this.agent.getContextStats();
    const messagesTokens = stats.messagesTokens;
    const toolTokens = stats.toolTokens;
    const systemTokens = stats.systemTokens;
    const reservedTokens = resolveOutputTokenBudget(resolveContextWindow(this.settings).tokens);
    this.postMessage({
      type: 'context-info',
      usedTokens: messagesTokens + toolTokens + systemTokens,
      maxTokens: Math.round(this.getActiveContextK() * 1000),
      reservedTokens,
      messagesTokens,
      toolTokens,
      systemTokens,
      vision: resolveModelVision(this.settings),
      reasoningLevels: reasoningModesFor(this.activeModelProvider()?.knownEfforts())
    });
  }

  /** The active provider with sensitive values masked, for the helper calls (commit message, title, suggestions). */
  private guardedProvider(): IModelProvider {
    return ProviderFactory.createGuarded(this.settings, this.getProjectRoot(), (message) => this.notifySensitive(message));
  }

  private lastSensitiveNotice = { text: '', at: 0 };

  /** The run and its helper calls (suggestions, title) each find the same values: tell the user once. */
  private notifySensitive(message: string): void {
    const now = Date.now();
    if (message === this.lastSensitiveNotice.text && now - this.lastSensitiveNotice.at < 60000) return;
    this.lastSensitiveNotice = { text: message, at: now };
    this.host.notify('warning', message);
  }

  /** The active model's provider when it is one that can learn the reasoning levels its template accepts. */
  private activeModelProvider(): OpenAICompatibleProvider | undefined {
    if (this.settings.providers.length === 0) return undefined;
    const provider = ProviderFactory.createProvider(this.settings);
    return provider instanceof OpenAICompatibleProvider ? provider : undefined;
  }

  /** Asks the active model's server which reasoning levels it accepts, so the picker offers only those. */
  private async detectReasoningLevels(): Promise<void> {
    const provider = this.activeModelProvider();
    if (!provider || provider.knownEfforts()) return;
    if (await provider.detectEfforts()) this.sendContextInfo();
  }

  private sendActiveFile(): void {
    this.activeFile = getActiveFileContext(this.host);
    this.postMessage({ type: 'active-file', attachment: this.activeFile });
  }

  private attachWorkspacePath(filePath: string, kind: 'file' | 'folder'): void {
    const absolutePath = path.resolve(this.getProjectRoot(), filePath);
    if (!absolutePath.startsWith(path.resolve(this.getProjectRoot()) + path.sep)) return;
    if (kind === 'file') {
      void this.addFileToChat(absolutePath);
    } else {
      this.addFolderToChat(absolutePath);
    }
  }

  /** A commit message for the given changes, written with the active model (the Git panel's Suggest button). */
  async suggestCommitMessage(changes: string): Promise<string> {
    return requestCommitMessage(this.guardedProvider(), this.settings.temperature, changes);
  }

  /** After a finished run: asks the model for the most likely next request and shows it in the empty input (Tab accepts it). */
  private async suggestNextPrompt(conversationId: string, length: number): Promise<void> {
    try {
      if (this.status !== 'idle') return;
      // The agent answers only when its run is really over (not stopped or failed, no goal or queued message left).
      const suggestions = await this.agent.suggestNextPrompts();
      if (!suggestions.length) {
        log('Next-prompt suggestion skipped: the model returned nothing usable.');
        return;
      }
      // Stale if the user moved on while the model was thinking.
      if (this.activeConversationId !== conversationId || this.conversation.length !== length || this.status !== 'idle') return;
      const record = this.conversations.find((item) => item.id === conversationId);
      if (record) {
        record.suggestions = { after: this.conversation[length - 1]?.content || '', items: suggestions };
        this.saveConversations();
      }
      this.postMessage({ type: 'prompt-suggestion', suggestions });
    } catch (error: any) {
      log(`Next-prompt suggestion skipped: ${error?.message || error}`);
    }
  }

  private async enhancePrompt(content: string): Promise<void> {
    const prompt = String(content || '').trim();
    if (!prompt) return;
    try {
      const provider = this.guardedProvider();
      const enhanced = await requestEnhancedPrompt(provider, this.settings.temperature, this.getActiveContextK(), prompt);
      this.postMessage({ type: 'enhanced-prompt', content: enhanced });
    } catch (error: any) {
      this.postMessage({ type: 'error', message: `Could not enhance prompt: ${error?.message || String(error)}` });
    }
  }
}
