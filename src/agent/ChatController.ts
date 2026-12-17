import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { ArzenoAgent, killBackgroundShell, listBackgroundShells } from './arzeno/ArzenoAgent';
import { TurnSnapshots } from './arzeno/TurnSnapshots';
import { ScheduleStore } from './arzeno/ScheduleStore';
import { ToolApprovalMeta } from './arzeno/types';
import { AuditLog } from './AuditLog';
import { TelemetryLog } from './TelemetryLog';
import { AppSettings, ChatMode, Conversation, ConversationEvent, ConversationMessage, ExtensionMessage, reasoningModesFor, resolveContextWindow, resolveModelVision, FileChange, ProviderModel, PromptAttachment, ProviderConfig, WebviewMessage, WorkspaceFileEntry } from '../types';
import { deleteStoredConversations, SettingsStore, storeActiveConversation } from '../settings';
import { readStoredProjects, searchConversations, summarizeProjects } from './ConversationSearch';
import { applyThinkingEvent } from './thinkingEvents';
import { OpenAICompatibleProvider } from '../providers/OpenAICompatibleProvider';
import { OpenRouterProvider } from '../providers/OpenRouterProvider';
import { log } from '../utils/Logger';
import { HostAdapter, HostKind, PickItem } from '../host/HostAdapter';
import { APP_VERSION, CHECK_INTERVAL_MS, checkForUpdate, CheckResult, RELEASES_PAGE, toUpdateInfo } from '../update/Updates';

const isExecutingPlaceholder = (content: string): boolean =>
  /^(?:FILE_PATH: [^\n]+\n)?\s*Executing\.\.\.\s*$/.test(content);
import { McpBridge } from '../mcp/McpBridge';
import { AgentStore } from './AgentStore';
import { InstallScope, installFromPath, listInstalled, removeInstalled } from './LocalInstaller';
import { PermissionRulesStore } from '../tools/PermissionRulesStore';
import { ProviderFactory } from '../providers/ProviderFactory';
import { indexWorkspace } from './arzeno/WorkspaceIndex';
import { IModelProvider } from '../providers/IModelProvider';
import { isIgnoredDirectoryName, isIgnoredWorkspacePath } from '../utils/WorkspaceFilters';
import { readAttachment, readAttachmentFile } from './attachments/DocumentReader';
import { getBrowser } from './browser/BrowserSession';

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
  /** provider:model whose context window is being detected in the background. */
  private detectingContextFor?: string;

  private getActiveContextK(): number {
    return resolveContextWindow(this.settings).tokens / 1000;
  }

  private getConversationEvents(conversation: Conversation): ConversationEvent[] {
    const fallbackEvents = [
      ...conversation.messages.map((message): ConversationEvent => ({
        type: 'message',
        role: message.role,
        content: message.content,
        references: message.references,
        metrics: message.metrics
      })),
      ...(conversation.activity || []).map((entry): ConversationEvent => ({
        type: 'tool',
        tool: entry.tool,
        content: entry.content
      }))
    ];
    if (!Array.isArray(conversation.events) || conversation.events.length === 0) return fallbackEvents;

    let messageIndex = 0;
    const restored: ConversationEvent[] = [];
    const toMessageEvent = (message: ConversationMessage): ConversationEvent => ({
      type: 'message',
      role: message.role,
      content: message.content,
      references: message.references,
      metrics: message.metrics
    });
    const matches = (message: ConversationMessage | undefined, event: ConversationEvent): message is ConversationMessage => Boolean(
      message && event.type === 'message' && message.role === event.role && message.content === event.content
    );

    for (const event of conversation.events) {
      if (event.type !== 'message') {
        if (event.type === 'tool' && isExecutingPlaceholder(event.content)) continue;
        restored.push(event);
        continue;
      }
      while (messageIndex < conversation.messages.length && !matches(conversation.messages[messageIndex], event)) {
        restored.push(toMessageEvent(conversation.messages[messageIndex++]));
      }
      const message = conversation.messages[messageIndex];
      if (matches(message, event)) {
        restored.push({ ...event, references: message.references, metrics: message.metrics });
        messageIndex++;
      } else {
        restored.push(event);
      }
    }
    while (messageIndex < conversation.messages.length) restored.push(toMessageEvent(conversation.messages[messageIndex++]));
    return restored;
  }

  constructor(private readonly host: HostAdapter) {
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
    this.events = current ? this.getConversationEvents(current) : [];
    this.mcpBridge = new McpBridge(this.settings.mcpServers);
    this.audit = new AuditLog(this.host.auditLogFile?.());
    this.telemetry = new TelemetryLog();
    this.permissionStore = new PermissionRulesStore(this.settings.permissionRules);
    this.agent = this.createAgent();
    this.activeFile = this.getActiveFileContext();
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
    const last = messages[messages.length - 1];
    const nextMessages = message.role === 'agent' && last?.role === 'agent'
      ? [...messages.slice(0, -1), message]
      : this.retainConversationMessages([...messages, message]);
    const lastEvent = events[events.length - 1];
    const event = { type: 'message' as const, role: message.role, content: message.content, metrics: message.metrics };
    const nextEvents = lastEvent?.type === 'message' && message.role === 'agent' && lastEvent.role === 'agent'
      ? [...events.slice(0, -1), event]
      : this.retainConversationEvents([...events, event]);
    return { messages: nextMessages, events: nextEvents };
  }

  /** Changes a conversation that is not on screen (its run goes on in the background), and saves it. */
  private saveToConversation(conversationId: string, change: (messages: ConversationMessage[], events: ConversationEvent[]) => { messages: ConversationMessage[]; events: ConversationEvent[] }): void {
    const record = this.conversations.find((item) => item.id === conversationId);
    if (!record) return;
    const next = change(record.messages || [], record.events || this.getConversationEvents(record));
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
      onSensitiveNotice: (message) => this.notifySensitive(message),
      hostName: HOST_NAMES[this.host.kind],
      reservedPorts: this.host.reservedPorts?.(),
      otherProjects: () => (this.host.listProjects?.() || []).filter((project) => !project.active).map(({ name, path: projectPath }) => ({ name, path: projectPath })),
      telemetry: this.telemetry
    });
  }

  private async hydrateSecretSettings(): Promise<void> {
    await this.settingsStore.ready();
    this.settings = this.settingsStore.read();
    this.autoApproveTools = this.settings.autoApproveTools;
    this.permissionStore = new PermissionRulesStore(this.settings.permissionRules);
    this.agent = this.createAgent();
    this.postMessage({ type: 'settings', settings: this.settings });
    void this.ensureActiveModelContext();
  }

  /**
   * When the active model's context size is unknown (never detected or never saved), ask its server once in the
   * background and save it, so runs and the context panel use the model's real window instead of the fallback.
   */
  private async ensureActiveModelContext(): Promise<void> {
    const provider = this.settings.providers.find((item) => item.id === this.settings.activeProviderId) || this.settings.providers[0];
    const visionKnown = provider?.modelVision?.[provider.model] !== undefined;
    if (resolveContextWindow(this.settings).source === 'model' && visionKnown) return;
    if (!provider?.baseUrl?.trim() || !provider.model?.trim()) return;
    const key = `${provider.id}:${provider.model}`;
    if (this.detectingContextFor === key) return;
    this.detectingContextFor = key;
    try {
      const models = await this.createSettingsProvider(provider).listModelsAsync();
      await this.saveDetectedContexts(provider.id, models);
      if (resolveContextWindow(this.settings).source === 'model') {
        log(`Context window of ${provider.model} detected: ${resolveContextWindow(this.settings).tokens} tokens.`);
      }
    } catch (error: any) {
      log(`Could not detect the context window of ${provider.model}: ${error?.message || error}`);
    } finally {
      this.detectingContextFor = undefined;
    }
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
          if (meta?.readOnly || (rule === 'allow' && !meta?.crossProject)) return true;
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

  // ===== Updates =====

  private readonly updateCacheKey = 'arzeno.update.check';
  private readonly updateNotifiedKey = 'arzeno.update.notified';

  private updateCapability(): { canInstall: boolean; installHint?: string } {
    if (this.host.updateCapability) return this.host.updateCapability();
    const where = this.host.kind === 'web'
      ? 'On the server, pull the new image and restart the container (docs/SELF_HOSTING.md).'
      : this.host.kind === 'vscode'
        ? 'The VS Code extension updates from the Marketplace. To install this one now, download the .vsix from the release page.'
        : 'Download the new version from the release page.';
    return { canInstall: false, installHint: where };
  }

  /** Sends the About section what is known: the last check (cached), plus the given changes. */
  private sendUpdate(extra: Partial<import('../types').UpdateInfo> = {}, result?: CheckResult): void {
    const capability = this.updateCapability();
    const checked = result ?? this.host.storage.get<CheckResult>(this.updateCacheKey);
    const info = checked
      ? toUpdateInfo(checked, capability, { releasesUrl: RELEASES_PAGE, ...extra })
      : { current: APP_VERSION, available: false, canInstall: capability.canInstall, installHint: capability.installHint, releasesUrl: RELEASES_PAGE, ...extra };
    this.postMessage({ type: 'update-info', info });
  }

  /**
   * Looks for a newer release. Reuses a check from the last 12 hours unless forced. With `notify`, a version that
   * has not been announced yet gets one notice from the host (desktop notification, VS Code message, server banner).
   */
  private async refreshUpdate(force: boolean, notify = false): Promise<void> {
    const cached = this.host.storage.get<CheckResult>(this.updateCacheKey);
    if (!force && cached && Date.now() - cached.checkedAt < CHECK_INTERVAL_MS) {
      this.sendUpdate({}, cached);
      return;
    }
    this.sendUpdate({ checking: true });
    try {
      const result = await checkForUpdate();
      await this.host.storage.update(this.updateCacheKey, result);
      this.sendUpdate({ checking: false, error: undefined }, result);
      if (notify && result.available && result.latest && this.host.storage.get<string>(this.updateNotifiedKey) !== result.latest.version) {
        await this.host.storage.update(this.updateNotifiedKey, result.latest.version);
        this.host.notify('info', `Arzeno ${result.latest.version} is available (you have ${result.current}). Open Settings, then About, to update.`);
      }
    } catch (error: any) {
      this.sendUpdate({ checking: false, error: `Could not check for updates (${error?.message || String(error)}). The releases are on ${RELEASES_PAGE}.` });
    }
  }

  /** Installs the new version where the host can; the agent must be idle, because the app restarts. */
  private async installUpdate(): Promise<void> {
    const capability = this.updateCapability();
    if (!capability.canInstall || !this.host.installUpdate) {
      this.sendUpdate({ installMessage: capability.installHint });
      return;
    }
    if (this.isWorking()) {
      this.sendUpdate({ installMessage: 'Stop the agent first: installing the update restarts Arzeno.' });
      return;
    }
    this.sendUpdate({ installing: true, installMessage: undefined });
    try {
      const message = await this.host.installUpdate();
      this.sendUpdate({ installing: false, installMessage: message });
    } catch (error: any) {
      this.sendUpdate({ installing: false, installMessage: `The update failed (${error?.message || String(error)}). Download the new version from ${RELEASES_PAGE}.` });
    }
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

  /**
   * Installs skills (folders with SKILL.md) and agents (*.agent.md) from local paths. Without paths it asks for
   * folders or files first; then it asks whether to install for the user (every project) or only this project.
   */
  public async installLocal(sources?: string[], pick: 'folder' | 'file' = 'folder'): Promise<void> {
    let paths = sources;
    if (!paths || paths.length === 0) {
      paths = await this.host.pickPaths({
        files: pick === 'file',
        folders: pick === 'folder',
        many: true,
        openLabel: 'Install',
        title: pick === 'file' ? 'Choose SKILL.md or *.agent.md files' : 'Choose skill folders, or a folder that contains skills and agents',
        filters: pick === 'file' ? { 'Skills and agents': ['md'] } : undefined
      });
      if (!paths || paths.length === 0) return;
    }
    const projectRoot = this.host.workspaceRoot();
    let scope: InstallScope = 'user';
    if (projectRoot) {
      const [choice] = await this.host.pickItems([
        { label: 'For me', description: '~/.arzeno · available in every project', scope: 'user' as const },
        { label: 'Only this project', description: `.arzeno in ${path.basename(projectRoot)} · can be committed and shared with the team`, scope: 'project' as const }
      ], { title: 'Where should the skills and agents be installed?' }) || [];
      if (!choice) return;
      scope = choice.scope;
    }
    const installed: string[] = [];
    const skipped: string[] = [];
    for (const sourcePath of paths) {
      try {
        const result = installFromPath(sourcePath, scope, projectRoot);
        installed.push(...result.installed.map((entry) => `${entry.kind} ${entry.name}${entry.updated ? ' (updated)' : ''}`));
        skipped.push(...result.skipped);
      } catch (error: any) {
        skipped.push(`${sourcePath}: ${error?.message || error}`);
      }
    }
    const where = scope === 'user' ? '~/.arzeno' : `${path.basename(projectRoot || '')}/.arzeno`;
    const summary = installed.length > 0
      ? `Installed in ${where}: ${installed.join(', ')}.${skipped.length > 0 ? ` Skipped: ${skipped.join(' | ')}` : ''}`
      : `Nothing was installed. ${skipped.join(' | ')}`;
    this.postMessage({ type: 'store-status', message: summary, error: installed.length === 0 });
    this.host.notify(installed.length > 0 ? 'info' : 'warning', `Arzeno: ${summary}`);
    this.sendCustomAgents();
    this.sendInstalledItems();
  }

  private sendInstalledItems(): void {
    try {
      this.postMessage({ type: 'installed-items', items: listInstalled(this.host.workspaceRoot()) });
    } catch (error: any) {
      log(`Could not list installed skills and agents: ${error?.message || error}`);
    }
  }

  private async removeInstalledItem(targetPath: string): Promise<void> {
    if (!await this.host.confirm(`Remove ${path.basename(targetPath)}?`, `This deletes ${targetPath}.`, 'Remove')) return;
    try {
      removeInstalled(targetPath, this.host.workspaceRoot());
      this.postMessage({ type: 'store-status', message: `Removed ${path.basename(targetPath)}.` });
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: `Could not remove: ${error?.message || error}`, error: true });
    }
    this.sendCustomAgents();
    this.sendInstalledItems();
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
        await this.refreshUpdate(message.force === true);
        break;

      case 'install-update':
        await this.installUpdate();
        break;

      case 'webview-ready':
        this.postMessage({ type: 'ready' });
        void this.refreshUpdate(false, true);
        this.postMessage({ type: 'host-info', kind: this.host.kind, workspace: this.host.workspaceRoot() });
        this.sendProjects();
        this.postMessage({ type: 'selected-mode', mode: this.selectedMode });
        this.postMessage({ type: 'settings', settings: this.settings });
        this.postMessage({ type: 'conversation', messages: this.conversation, events: this.events });
        this.sendConversationWork(this.activeConversationId);
        this.postMessage({ type: 'agent-status', status: this.status });
        this.postMessage({ type: 'draft', content: this.draftContent, attachments: this.draftAttachments });
        this.sendContextInfo();
        void this.detectReasoningLevels();
        // A hidden view is destroyed with its cards; the agent is still waiting for these answers.
        for (const prompt of this.pendingPromptMessages.values()) this.postMessage(prompt);
        this.sendActiveFile();
        this.sendCustomAgents();
        void this.sendStoreItems();
        this.sendInstalledItems();
        this.sendWorkspaceFiles();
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
        this.sendWorkspaceFiles();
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
          ? { type: 'context-snapshot', agent: message.agent, content: message.masked ? this.agent.maskForView(sub.snapshot) : sub.snapshot, redacting: this.agent.isRedacting(), running: sub.running, stats: { ...sub.stats, maxTokens: sub.maxTokens, reservedTokens: 4096, usedTokens: sub.stats.messagesTokens + sub.stats.toolTokens + sub.stats.systemTokens } }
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
        const specialistInstructions = this.getModeInstructions(message.mode);
        await this.takeTurnCheckpoint(conversationIdAtStart, this.conversation.length - 1);
        void this.agent.run(this.buildPrompt(message.content, message.attachments), {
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
        this.persistConversation();
        break;

      case 'agent-guidance':
        this.agent.addGuidance(message.content);
        this.postMessage({ type: 'tool-log', tool: 'guidance', content: 'Suggestion queued for the next step.' });
        break;

      case 'browser-pick':
        void this.pickBrowserElement();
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
        void this.attachDroppedFiles(message.files);
        break;
      case 'pick-files':
        this.pickFiles();
        break;

      case 'pick-folder':
        this.pickFolder();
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
        const compressed = await this.agent.compressContext((content) => {
          this.postMessage({ type: 'agent-message', role: 'thinking', content });
          this.sendContextInfo();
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
        this.testProvider(message.provider);
        break;

      case 'list-provider-models':
        this.listProviderModels(message.provider);
        break;

      case 'open-agent-folder':
        this.openAgentFolder();
        break;

      case 'install-store-item':
        void this.installStoreItem(message.id);
        break;

      case 'uninstall-store-item':
        void this.uninstallStoreItem(message.id);
        break;

      case 'check-store-update':
        void this.checkStoreUpdate(message.id);
        break;

      case 'update-store-item':
        void this.updateStoreItem(message.id);
        break;

      case 'search-store':
        void this.searchStore(message.query);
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
        void this.sendStoreItems();
        this.sendInstalledItems();
        break;

      case 'install-local':
        void this.installLocal(undefined, message.pick === 'file' ? 'file' : 'folder');
        break;

      case 'remove-installed':
        void this.removeInstalledItem(message.path);
        break;

      case 'undo-file-change':
        this.undoFileChange(message.change);
        this.setFileChangeDecision(message.change, 'undone');
        break;

      case 'file-change-decision':
        this.setFileChangeDecision(message.change, message.decision);
        break;

      case 'open-file':
        void this.openFile(message.filePath, typeof message.line === 'number' ? message.line : undefined);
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
    type Item = PickItem & { other?: boolean };
    const items: Item[] = [
      ...options.map((option) => ({ label: option.label, detail: option.description })),
      { label: 'Other...', description: 'Type a different answer', other: true }
    ];
    const typeAnswer = async () => (await this.host.inputText('Arzeno question', question))?.trim() || undefined;
    if (multiSelect) {
      const picked = await this.host.pickItems(items, { title: 'Arzeno question', placeHolder: question, canPickMany: true });
      if (!picked || picked.length === 0) return undefined;
      const answers = picked.filter((item) => !item.other).map((item) => item.label);
      if (picked.some((item) => item.other)) {
        const typed = await typeAnswer();
        if (typed) answers.push(typed);
      }
      return answers.join(', ') || undefined;
    }
    const [picked] = await this.host.pickItems(items, { title: 'Arzeno question', placeHolder: question }) || [];
    if (!picked) return undefined;
    return picked.other ? typeAnswer() : picked.label;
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

  private async requestToolApproval(toolName: string, parameters: Record<string, any>, meta?: ToolApprovalMeta): Promise<boolean> {
    if (this.skipAllTools) return Promise.resolve(false);
    if (!this.host.isUiVisible()) {
      // No chat panel to show the card in: ask with a native modal instead of waiting forever.
      return this.host.confirm(`Arzeno wants to run ${toolName}`, meta?.description || JSON.stringify(parameters, null, 2).slice(0, 1500), 'Allow');
    }
    const id = `tool-approval-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let summary = meta?.description || Object.entries(parameters)
      .map(([key, value]) => `${key}: ${typeof value === 'string' ? value.slice(0, 500) : JSON.stringify(value)}`)
      .join('\n');
    if (toolName === 'install_skill' && typeof parameters.skill_id === 'string') {
      try {
        const preview = await this.agentStore.preview(parameters.skill_id);
        summary = `Skill: ${preview.name}\nDescription: ${preview.description}\nID: ${parameters.skill_id}`;
      } catch (error: any) {
        summary = `Skill ID: ${parameters.skill_id}\nPreview unavailable: ${error?.message || error}`;
      }
    }
    this.postPrompt({
      type: 'approval-request',
      id,
      fileName: meta?.preview?.filePath || toolName,
      oldContent: meta?.preview?.oldContent || '',
      newContent: meta?.preview?.newContent || '',
      hasPreview: Boolean(meta?.preview),
      created: meta?.preview?.created === true,
      toolName,
      parameters: toolName === 'run_terminal' ? { command: parameters.command, description: parameters.description, cwd: parameters.cwd } : undefined,
      scopeKey: meta?.scopeKey,
      scopeLabel: meta?.scopeLabel,
      description: summary || 'No parameters'
    });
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

  /**
   * Opens a file from the chat. Accepts workspace-relative or absolute paths, an optional ":line" suffix,
   * and bare file names (resolved by searching the workspace; several matches show a picker).
   */
  private async openFile(filePath: string, line?: number): Promise<void> {
    try {
      let target = String(filePath || '').trim().replace(/^["'`]|["'`]$/g, '');
      let lineNumber = line;
      const suffix = target.match(/^(.+?):(\d+)(?:[:-]\d+)?$/);
      if (suffix && !/^[A-Za-z]$/.test(suffix[1])) {
        target = suffix[1];
        lineNumber ??= Number(suffix[2]);
      }
      let fsPath = path.resolve(this.getProjectRoot(), target);
      if (!fs.existsSync(fsPath)) {
        const pattern = `**/${target.replace(/\\/g, '/').replace(/^\.?\//, '')}`;
        const matches = await this.host.findFiles(pattern, '**/{node_modules,.git,bin,obj,out,dist}/**', 20);
        if (matches.length === 0) {
          this.postMessage({ type: 'error', message: `File not found in the workspace: ${target}` });
          return;
        }
        if (matches.length === 1) {
          fsPath = matches[0];
        } else {
          const [pick] = await this.host.pickItems(
            matches.map((match) => ({ label: path.basename(match), description: this.host.relativePath(match), fsPath: match })),
            { title: `Several files match ${target}` }
          ) || [];
          if (!pick) return;
          fsPath = pick.fsPath;
        }
      }
      if (fs.statSync(fsPath).isDirectory()) {
        await this.host.revealFolder(fsPath);
        return;
      }
      await this.host.openFile(fsPath, lineNumber && lineNumber > 0 ? lineNumber : undefined);
    } catch (error: any) {
      this.postMessage({ type: 'error', message: `Could not open ${filePath}: ${error?.message || error}` });
    }
  }

  private async openAgentFolder(): Promise<void> {
    try {
      const userProfile = process.env.USERPROFILE || process.env.HOME;
      if (!userProfile) throw new Error('User profile folder is unavailable.');
      const agentFolder = path.join(userProfile, '.arzeno');
      fs.mkdirSync(agentFolder, { recursive: true });
      await this.host.revealFolder(agentFolder);
    } catch (error: any) {
      this.postMessage({ type: 'error', message: `Could not open .arzeno folder: ${error?.message || error}` });
    }
  }

  private async sendStoreItems(): Promise<void> {
    const localItems = this.agentStore.list();
    this.postMessage({ type: 'store-items', items: localItems });
    this.postMessage({ type: 'store-status', message: 'Local store loaded. Use the agent to search online skills with search_skills.' });
  }

  private async installStoreItem(id: string): Promise<void> {
    try {
      this.postMessage({ type: 'store-status', message: 'Installing store item...' });
      const item = await this.agentStore.install(id);
      this.postMessage({ type: 'store-status', message: `${item.name} installed in ~/.arzeno/${item.kind === 'skill' ? 'skills' : 'agents'}.` });
      this.sendCustomAgents();
      await this.sendStoreItems();
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: `Could not install store item: ${error?.message || error}`, error: true });
    }
  }

  private async checkStoreUpdate(id: string): Promise<void> {
    try {
      this.postMessage({ type: 'store-status', message: 'Checking the online skill version...' });
      const result = await this.agentStore.checkForUpdate(id);
      this.postMessage({ type: 'store-update-status', id, ...result });
      this.postMessage({ type: 'store-status', message: !result.installed ? 'Skill is not installed locally.' : result.updateAvailable ? 'A newer online version is available.' : 'The installed skill is up to date.' });
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: `Could not check for updates: ${error?.message || error}`, error: true });
    }
  }

  private async uninstallStoreItem(id: string): Promise<void> {
    try {
      const removed = await this.agentStore.uninstall(id);
      this.postMessage({ type: 'store-status', message: removed ? 'Store item uninstalled.' : 'Store item was not installed.' });
      this.sendCustomAgents();
      await this.sendStoreItems();
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: `Could not uninstall store item: ${error?.message || error}`, error: true });
    }
  }

  private async updateStoreItem(id: string): Promise<void> {
    try {
      this.postMessage({ type: 'store-status', message: 'Checking before update...' });
      const item = await this.agentStore.update(id);
      if (!item) {
        this.postMessage({ type: 'store-status', message: 'The installed skill is already up to date.' });
        this.postMessage({ type: 'store-update-status', id, installed: true, updateAvailable: false });
        return;
      }
      this.postMessage({ type: 'store-status', message: `${item.name} updated in ~/.arzeno/skills.` });
      this.postMessage({ type: 'store-update-status', id, installed: true, updateAvailable: false });
      this.sendCustomAgents();
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: `Could not update skill: ${error?.message || error}`, error: true });
    }
  }

  private async searchStore(query: string): Promise<void> {
    try {
      this.postMessage({ type: 'store-status', message: `Searching online skills for "${query.trim()}"...` });
      const items = await this.agentStore.search(query);
      this.postMessage({ type: 'store-items', items });
      this.postMessage({ type: 'store-status', message: items.length > 0 ? `${items.length} online skill(s) found.` : 'No online skills matched that search.' });
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: error?.message || String(error), error: true });
    }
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
    // Normalize: ensure every provider has an id, and activeProviderId is valid.
    const normalized: AppSettings = {
      ...settings,
      maxIterations: settings.marathonMode ? Math.min(1000, Math.max(1, settings.maxIterations ?? 1000)) : Math.min(160, Math.max(1, settings.maxIterations ?? 160)),
      contextCompactionThreshold: Math.min(0.95, Math.max(0.5, settings.contextCompactionThreshold ?? 0.75)),
      timeoutSeconds: Math.min(600, Math.max(1, settings.timeoutSeconds ?? 30)),
      providers: settings.providers.map((p) => ({
        ...p,
        id: p.id || `provider-${Date.now()}-${Math.floor(Math.random() * 100000)}`
      }))
    };

    if (normalized.providers.length === 0) {
      normalized.activeProviderId = '';
    } else if (!normalized.providers.some((p) => p.id === normalized.activeProviderId)) {
      normalized.activeProviderId = normalized.providers[0].id;
    }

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
    void this.ensureActiveModelContext();
    void this.detectReasoningLevels();
  }

  private addConversationMessage(message: ConversationMessage): void {
    const lastMessage = this.conversation[this.conversation.length - 1];
    if (message.role === 'agent' && lastMessage?.role === 'agent') {
      this.conversation = [...this.conversation.slice(0, -1), message];
    } else {
      this.conversation = this.retainConversationMessages([...this.conversation, message]);
    }
    const lastEvent = this.events[this.events.length - 1];
    const event = { type: 'message' as const, role: message.role, content: message.content, references: message.references, metrics: message.metrics };
    // The streamed reply this final one replaces may no longer be the last event: thinking entries are saved too.
    const streamed = message.role === 'agent' ? this.openAgentEventIndex() : -1;
    this.events = streamed >= 0
      ? [...this.events.slice(0, streamed), event, ...this.events.slice(streamed + 1)]
      : lastEvent?.type === 'message' && message.role === 'agent' && lastEvent.role === 'agent'
        ? [...this.events.slice(0, -1), event]
        : this.retainConversationEvents([...this.events, event]);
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
      if (event.type === 'message' && event.role !== 'thinking') messageCount++;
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
  private turnCheckpoints = new Map<string, Map<number, string>>();
  private snapshotStore?: { root: string; store: TurnSnapshots };

  private turnSnapshots(): TurnSnapshots | undefined {
    if (this.settings.turnSnapshots === false) return undefined;
    const root = this.getProjectRoot();
    if (this.snapshotStore?.root !== root) this.snapshotStore = { root, store: new TurnSnapshots(root) };
    return this.snapshotStore.store;
  }

  /** Saves the project's files before a turn runs (bounded wait; a failure just means no checkpoint). */
  private async takeTurnCheckpoint(conversationId: string, messageIndex: number): Promise<void> {
    const store = this.turnSnapshots();
    if (!store) return;
    const id = await store.checkpoint(`before message ${messageIndex}`).catch(() => undefined);
    if (!id) return;
    const map = this.turnCheckpoints.get(conversationId) || new Map<number, string>();
    map.set(messageIndex, id);
    this.turnCheckpoints.set(conversationId, map);
  }

  private async rewindTo(index: number): Promise<void> {
    if (this.activeWork.size > 0) {
      this.postMessage({ type: 'agent-message', role: 'agent', content: 'Stop the agent before rewinding the conversation.' });
      return;
    }
    let seen = 0;
    let cut = this.events.length;
    for (let position = 0; position < this.events.length; position++) {
      const event = this.events[position];
      if (event.type === 'message' && event.role !== 'thinking') {
        if (seen === index) { cut = position; break; }
        seen++;
      }
    }
    const changes = this.events.slice(cut).filter((event): event is Extract<ConversationEvent, { type: 'file-change' }> => event.type === 'file-change' && event.decision !== 'undone');
    const files = new Set(changes.map((event) => event.change.filePath));
    const removed = this.conversation.length - index;
    const detail = `${removed} message${removed === 1 ? '' : 's'} will be removed${files.size > 0 ? ` and ${files.size} file${files.size === 1 ? '' : 's'} changed since then will be restored: ${[...files].slice(0, 8).join(', ')}` : ''}.`;
    const checkpoint = this.turnCheckpoints.get(this.activeConversationId)?.get(index);
    const shellChanges = checkpoint ? await this.turnSnapshots()?.changedSince(checkpoint) : undefined;
    const shellCount = shellChanges ? shellChanges.restore.length + shellChanges.remove.length : 0;
    const fullDetail = shellCount > 0 ? `${detail} In total ${shellCount} file${shellCount === 1 ? '' : 's'} in the project differ from before this message (including changes made by commands) and will be put back.` : detail;
    if (!(await this.host.confirm('Rewind the conversation to before this message?', fullDetail, 'Rewind'))) return;
    for (const event of [...changes].reverse()) this.agent.undoChange(event.change);
    if (checkpoint && shellCount > 0) await this.turnSnapshots()?.restore(checkpoint);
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
    const last = this.conversation[this.conversation.length - 1];
    if (last?.role === 'agent') {
      this.conversation = [...this.conversation.slice(0, -1), message];
    } else {
      this.conversation = this.retainConversationMessages([...this.conversation, message]);
    }
    const lastEvent = this.events[this.events.length - 1];
    const streamed = this.openAgentEventIndex();
    if (streamed >= 0) {
      this.events = [...this.events.slice(0, streamed), { type: 'message' as const, role: message.role, content: message.content, streaming: true, metrics: message.metrics }, ...this.events.slice(streamed + 1)];
    } else if (lastEvent?.type === 'message' && lastEvent.role === 'agent') {
      this.events = [...this.events.slice(0, -1), { type: 'message' as const, role: message.role, content: message.content, streaming: true, metrics: message.metrics }];
    } else {
      this.events = this.retainConversationEvents([...this.events, { type: 'message' as const, role: message.role, content: message.content, streaming: true, metrics: message.metrics }]);
    }
    this.persistConversation(false);
  }

  /** The agent reply still streaming, when only thinking entries follow it (a tool call ends it, as in the webview), or -1. */
  private openAgentEventIndex(): number {
    for (let index = this.events.length - 1; index >= 0; index--) {
      const event = this.events[index];
      if (event.type === 'message' && event.role === 'thinking') continue;
      return event.type === 'message' && event.role === 'agent' && event.streaming ? index : -1;
    }
    return -1;
  }

  private retainConversationMessages(messages: ConversationMessage[]): ConversationMessage[] {
    if (messages.length <= 200) return messages;
    const firstUser = messages.find((message) => message.role === 'user');
    return firstUser ? [firstUser, ...messages.slice(-199)] : messages.slice(-200);
  }

  private retainConversationEvents(events: ConversationEvent[]): ConversationEvent[] {
    if (events.length <= 300) return events;
    const firstUserIndex = events.findIndex((event) => event.type === 'message' && event.role === 'user');
    if (firstUserIndex < 0) return events.slice(-300);
    const firstUser = events[firstUserIndex];
    return [firstUser, ...events.slice(-299)];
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
    void this.settingsStore.writeConversations(this.conversations);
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
    this.events = this.getConversationEvents(selected);
    this.activity = selected.activity || [];
    this.status = 'idle';
    this.agent = this.engineFor(selected.id);
    this.persistConversation();
    this.postMessage({ type: 'conversation', messages: this.conversation, events: this.events });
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
    this.events = this.getConversationEvents(next);
    this.activity = next.activity || [];
    this.status = 'idle';
    this.agent = this.createAgent();
    this.saveConversations();
    this.postMessage({ type: 'conversation', messages: this.conversation, events: this.events });
    this.sendConversationWork(this.activeConversationId);
    this.postMessage({ type: 'draft', content: this.draftContent, attachments: this.draftAttachments });
    this.sendConversationList();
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
    const reservedTokens = 4096;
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
    this.activeFile = this.getActiveFileContext();
    this.postMessage({ type: 'active-file', attachment: this.activeFile });
  }

  private getActiveFileContext(): PromptAttachment | undefined {
    const editor = this.host.activeEditor();
    if (!editor) return undefined;
    const fullContent = editor.getText();
    let content: string;
    let rangeLabel = 'Full file';
    if (fullContent.length <= 50000) {
      content = fullContent;
    } else {
      const startLine = Math.max(0, (editor.visibleStartLine ?? editor.cursorLine) - 40);
      const endLine = Math.min(editor.lineCount - 1, (editor.visibleEndLine ?? editor.cursorLine) + 40);
      content = editor.getText(startLine, endLine);
      rangeLabel = `Lines ${startLine + 1}-${endLine + 1} of ${editor.lineCount}`;
    }
    return {
      path: this.host.relativePath(editor.absolutePath),
      kind: 'file',
      content: [
        `Language: ${editor.languageId}`,
        `Cursor: line ${editor.cursorLine + 1}, column ${editor.cursorColumn + 1}`,
        rangeLabel,
        editor.selectionText ? `Selected code:\n${editor.selectionText.slice(0, 20000)}` : '',
        `File content:\n${content}`
      ].filter(Boolean).join('\n')
    };
  }

  /**
   * The open editor is mentioned, not pasted. The agent must read_file before editing anyway, so re-sending
   * up to 50K characters of the active file with every message only filled the context. It gets the path,
   * cursor and selection, and reads the file itself when it is relevant.
   */
  private getActiveEditorReminder(): string {
    const editor = this.host.activeEditor();
    if (!editor) return '';
    const relativePath = this.host.relativePath(editor.absolutePath);
    const selection = editor.selectionText;
    const selectionText = selection
      ? ` The user selected lines ${editor.selectionStartLine + 1}-${editor.selectionEndLine + 1}:\n\`\`\`${editor.languageId}\n${selection.length > 8000 ? `${selection.slice(0, 8000)}\n[selection truncated]` : selection}\n\`\`\``
      : ` The cursor is on line ${editor.cursorLine + 1}.`;
    return `\n\n<system-reminder>The user has ${relativePath} open in the editor (${editor.lineCount} lines).${selectionText}\nThis may or may not be related to the request. Use read_file if you need the file's content.</system-reminder>`;
  }

  private buildPrompt(content: string, attachments: PromptAttachment[] = []): string {
    const editorReminder = this.getActiveEditorReminder();
    const contextAttachments = attachments.filter((attachment) => attachment.kind !== 'image' && attachment.kind !== 'pasted-text');
    if (contextAttachments.length === 0) return `${content}${editorReminder}`;
    const attachmentBudget = 48000;
    let remaining = attachmentBudget;
    const context = contextAttachments.map((attachment) => {
      const header = `\n\n--- Attached ${attachment.kind}: ${attachment.path} ---\n`;
      const attachmentContent = attachment.content || '(folder attached; inspect its files as needed)';
      if (remaining <= 0) return `${header}(Content omitted from initial context; inspect this path with tools.)`;
      const contentBudget = Math.max(0, remaining - header.length);
      const clipped = attachmentContent.length > contentBudget
        ? `${attachmentContent.slice(0, contentBudget)}\n[Remaining content omitted; continue with read_file chunks.]`
        : attachmentContent;
      remaining -= header.length + clipped.length;
      return `${header}${clipped}`;
    }).join('');
    return `${content}${context}${editorReminder}`;
  }

  private getModeInstructions(mode: string): string {
    if (mode.startsWith('custom:')) return this.readCustomAgentInstructions(mode.slice('custom:'.length));
    return this.getBuiltInAgentInstructions(mode);
  }

    private getBuiltInAgentInstructions(mode: string): string {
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

  private readCustomAgentInstructions(agentId: string): string {
    const userProfile = os.homedir();
    const [location, fileName] = agentId.split(':', 2);
    const baseFolder = path.join(userProfile, '.arzeno');
    const projectRoot = this.host.workspaceRoot();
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

  private sendCustomAgents(): void {
    const userProfile = os.homedir();
    const projectRoot = this.host.workspaceRoot();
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
    this.postMessage({ type: 'custom-agents', agents });
  }

  private async pickFiles(): Promise<void> {
    const files = await this.host.pickPaths({ files: true, folders: false, many: true, title: 'Attach files', openLabel: 'Attach files' });
    if (!files) return;
    const attachments = await Promise.all(files.slice(0, 10).map((file) => readAttachmentFile(file, this.host.relativePath(file))));
    this.postMessage({ type: 'attachments', attachments });
  }

  /**
   * The user points at an element in the agent's browser window; it arrives in the chat as a reference (selector,
   * text, HTML, styles) plus a screenshot of it.
   */
  private async pickBrowserElement(): Promise<void> {
    const browser = getBrowser();
    try {
      this.postMessage({ type: 'browser-pick-state', state: 'waiting' });
      const url = await browser.activeUrl();
      if (!/^(https?|file):/i.test(url)) {
        this.postMessage({ type: 'browser-pick-state', state: 'error', message: 'The browser window is open: go to the page you want, then press "Pick element" again.' });
        return;
      }
      const picked = await browser.pickElement();
      if (!picked) {
        this.postMessage({ type: 'browser-pick-state', state: 'cancelled' });
        return;
      }
      let host = picked.url;
      try { host = new URL(picked.url).host || picked.url; } catch { /* keep the URL */ }
      const label = `<${picked.tag}${picked.attributes.id ? `#${picked.attributes.id}` : ''}> · ${host}`;
      const attributes = Object.entries(picked.attributes).map(([name, value]) => `${name}="${value}"`).join(' ');
      const content = [
        'Element the user picked in the browser:',
        `Page: ${picked.title || '(untitled)'} — ${picked.url}`,
        `Selector: ${picked.selector}`,
        `Tag: ${picked.tag}${attributes ? ` (${attributes})` : ''}`,
        picked.text ? `Text: "${picked.text}"` : '',
        `Box: ${Math.round(picked.rect.width)}×${Math.round(picked.rect.height)} at (${Math.round(picked.rect.x)}, ${Math.round(picked.rect.y)})`,
        `Computed style: ${Object.entries(picked.style).map(([name, value]) => `${name}: ${value}`).join('; ')}`,
        'HTML:',
        picked.html,
        '(The browser tool can act on it with selector=<the selector above>.)'
      ].filter(Boolean).join('\n');
      const attachments: PromptAttachment[] = [{ path: label, kind: 'element', content }];
      if (picked.screenshot) attachments.push({ path: `#element-${Date.now().toString(36)}`, kind: 'image', content: picked.screenshot });
      this.postMessage({ type: 'attachments', attachments });
      this.postMessage({ type: 'browser-pick-state', state: 'done' });
    } catch (error: any) {
      this.postMessage({ type: 'browser-pick-state', state: 'error', message: error?.message || String(error) });
    }
  }

  /** Files dropped on the chat arrive as bytes (the UI cannot see their paths); documents are converted to text here. */
  private async attachDroppedFiles(files: Array<{ name: string; data: string }>): Promise<void> {
    const attachments = await Promise.all((files || []).slice(0, 10).map((file) => readAttachment(file.name, Buffer.from(file.data, 'base64'))));
    if (attachments.length > 0) this.postMessage({ type: 'attachments', attachments });
  }

  private async pickFolder(): Promise<void> {
    const [folder] = await this.host.pickPaths({ files: false, folders: true, many: false, title: 'Attach folder', openLabel: 'Attach folder' }) || [];
    if (!folder) return;
    const entries: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 3 || entries.length >= 200) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entries.length >= 200) return;
        if (entry.isDirectory() && isIgnoredDirectoryName(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        entries.push(path.relative(folder, fullPath) + (entry.isDirectory() ? '/' : ''));
        if (entry.isDirectory()) walk(fullPath, depth + 1);
      }
    };
    try { walk(folder, 0); } catch { /* folder may no longer be available */ }
    this.postMessage({ type: 'attachments', attachments: [{ path: this.host.relativePath(folder), kind: 'folder', content: entries.join('\n') }] });
  }

  /** Files and folders offered by @-mentions and the workspace search. */
  private workspaceFilesRun: Promise<void> | undefined;
  private workspaceFilesCache: { at: number; root: string | undefined; entries: WorkspaceFileEntry[] } | undefined;

  /** One index at a time: the window asks again on every reload and while typing, and a second walk must not start on top of the first. */
  private sendWorkspaceFiles(): Promise<void> {
    // The @ picker asks again on every keystroke: a list built in the last few seconds is sent as it is.
    const cached = this.workspaceFilesCache;
    if (cached && Date.now() - cached.at < 8000 && cached.root === this.host.workspaceRoot()) {
      this.postMessage({ type: 'workspace-files', entries: cached.entries });
      return Promise.resolve();
    }
    this.workspaceFilesRun ??= this.indexAndSendWorkspaceFiles().finally(() => { this.workspaceFilesRun = undefined; });
    return this.workspaceFilesRun;
  }

  private async indexAndSendWorkspaceFiles(): Promise<void> {
    const paths = new Set<string>();
    const addPath = (absolutePath: string, kind: 'file' | 'folder', root?: string) => {
      const relativePath = (root ? path.relative(root, absolutePath) : this.host.relativePath(absolutePath)).replace(/\\/g, '/');
      if (relativePath && relativePath !== '.' && !relativePath.startsWith('../') && !path.isAbsolute(relativePath) && !isIgnoredWorkspacePath(relativePath)) {
        paths.add(`${kind}:|${relativePath}`);
      }
    };
    // Asynchronous and bounded: a project with hundreds of thousands of files must not freeze the app.
    const walk = async (directory: string, root: string) => {
      for (const entry of await indexWorkspace(directory)) addPath(entry.path, entry.kind, root);
    };
    const workspaceRoot = this.host.workspaceRoot();
    if (workspaceRoot) await walk(workspaceRoot, workspaceRoot);

    if (paths.size === 0) {
      // No folder open: offer the open documents and the project around the active one.
      const openDocuments = this.host.openDocuments();
      for (const file of openDocuments) addPath(file, 'file');
      if (openDocuments[0]) {
        let directory = path.dirname(openDocuments[0]);
        while (directory !== path.dirname(directory)) {
          if (fs.existsSync(path.join(directory, 'package.json')) || fs.existsSync(path.join(directory, '.git'))) {
            await walk(directory, directory);
            break;
          }
          directory = path.dirname(directory);
        }
      }
    }

    try {
      // VS Code has its own fast, native file search; the other hosts were indexed above.
      if (this.host.kind === 'vscode') for (const file of await this.host.findFiles('**/*', '**/{.git,node_modules,out,.arzeno}/**', 1500)) addPath(file, 'file');
    } catch (error: any) {
      log(`Could not index workspace files: ${error?.message || error}`);
    }

    const entryMap = new Map<string, WorkspaceFileEntry>();
    for (const encodedPath of paths) {
      const separator = encodedPath.indexOf(':|');
      const kind = separator > 0 ? encodedPath.slice(0, separator) as 'file' | 'folder' : 'file';
      const filePath = separator > 0 ? encodedPath.slice(separator + 2) : encodedPath;
      entryMap.set(filePath, { path: filePath, kind });
      let parent = path.posix.dirname(filePath);
      while (parent !== '.' && parent !== '/') {
        if (!entryMap.has(parent)) entryMap.set(parent, { path: parent, kind: 'folder' });
        parent = path.posix.dirname(parent);
      }
    }
    const entries = Array.from(entryMap.values()).sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || a.path.localeCompare(b.path));
    this.workspaceFilesCache = { at: Date.now(), root: this.host.workspaceRoot(), entries };
    this.postMessage({ type: 'workspace-files', entries });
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

  /** Tests a provider from the settings form: a notification plus a status line on the provider card. */
  private async testProvider(provider: ProviderConfig): Promise<void> {
    const label = provider.name || provider.baseUrl;
    this.postMessage({ type: 'provider-status', providerId: provider.id, state: 'loading', message: 'Testing the connection...' });
    let result: { ok: boolean; message: string };
    try {
      result = await this.createSettingsProvider(provider).checkConnectionAsync();
    } catch (error: any) {
      result = { ok: false, message: error?.message || String(error) };
    }
    this.postMessage({ type: 'provider-status', providerId: provider.id, state: result.ok ? 'ok' : 'error', message: result.message });
    if (result.ok) this.host.notify('info', `Arzeno: connection to "${label}" succeeded. ${result.message}`);
    else this.host.notify('error', `Arzeno: connection to "${label}" failed: ${result.message}`);
  }

  /**
   * Stores the context sizes the server reported for an already saved provider, so the agent uses the model's real
   * window right away instead of waiting for "Save settings". The settings form is not refreshed, so unsaved
   * edits in it are kept (it already shows the detected sizes).
   */
  private async saveDetectedContexts(providerId: string, models: ProviderModel[]): Promise<void> {
    const saved = this.settings.providers.find((item) => item.id === providerId);
    const detected = Object.fromEntries(models.filter((model) => model.contextLength).map((model) => [model.id, model.contextLength as number]));
    const vision = Object.fromEntries(models.filter((model) => model.vision !== undefined).map((model) => [model.id, model.vision as boolean]));
    if (!saved) return;
    const contextChanged = Object.entries(detected).some(([id, size]) => saved.modelContexts?.[id] !== size);
    const visionChanged = Object.entries(vision).some(([id, value]) => saved.modelVision?.[id] !== value);
    if (!contextChanged && !visionChanged) return;
    try {
      await this.settingsStore.write({
        ...this.settings,
        providers: this.settings.providers.map((item) => item.id === providerId ? {
          ...item,
          modelContexts: { ...(item.modelContexts || {}), ...detected },
          modelVision: { ...(item.modelVision || {}), ...vision }
        } : item)
      });
      this.settings = this.settingsStore.read();
      this.agent.updateSettings(this.settings);
      this.sendContextInfo();
    } catch (error: any) {
      log(`Could not save detected context sizes: ${error?.message || error}`);
    }
  }

  private createSettingsProvider(provider: ProviderConfig): OpenAICompatibleProvider {
    return provider.type === 'OpenRouter'
      ? new OpenRouterProvider(provider.baseUrl, provider.model, provider.apiKey)
      : new OpenAICompatibleProvider(provider.baseUrl, provider.model, provider.apiKey);
  }

  /** A commit message for the given changes, written with the active model (the Git panel's Suggest button). */
  async suggestCommitMessage(changes: string): Promise<string> {
    const provider = this.guardedProvider();
    const response = await provider.invokeAsync({
      messages: [
        {
          role: 'system',
          content: 'Write a git commit message for the changes below. Use the imperative mood. The first line is a summary of at most 72 characters. If useful, add a blank line and a short body of plain sentences or bullets that explain why. Return only the message, with no quotes, no markdown fences and no preamble.'
        },
        { role: 'user', content: changes }
      ],
      temperature: Math.min(this.settings.temperature, 0.3),
      max_tokens: 400
    });
    const message = response.content.replace(/^```[a-z]*\s*\n?|\n?```\s*$/gi, '').replace(/^["']|["']$/g, '').trim();
    if (!message) throw new Error('The model returned an empty commit message.');
    return message;
  }

  /** After a run: asks the model for the most likely next request and shows it in the empty input (Tab accepts it). */
  private async suggestNextPrompt(conversationId: string, length: number): Promise<void> {
    try {
      if (this.status !== 'idle') return;
      const recent = this.conversation.filter((m) => m.role !== 'thinking').slice(-4);
      if (recent.length < 2 || recent[recent.length - 1].role !== 'agent') return;
      // A run the user stopped asks for nothing more: no model call, no suggestions.
      if (recent[recent.length - 1].content === 'Stopped by user.') return;
      const transcript = recent.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 1500)}`).join('\n\n');
      const provider = this.guardedProvider();
      const response = await provider.invokeAsync({
        messages: [
          {
            role: 'system',
            content: 'You predict what the user will type next in a coding-agent chat. Reply with TWO short follow-up requests (at most 12 words each) the user is most likely to want next, written as the user would write it, in the language the user has been using. Make them different directions (for example one refining the work just done, one a new step). One per line: no numbering, no quotes, no preamble, no explanation. If only one natural follow-up exists, return one line; if none, return nothing.'
          },
          { role: 'user', content: transcript }
        ],
        temperature: Math.min(this.settings.temperature, 0.3),
        // No thinking: a model that reasons first would spend the whole budget on it and answer with nothing.
        reasoning: 'off',
        max_tokens: 300
      });
      const suggestions = response.content.split('\n')
        .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/^["'`]+|["'`]+$/g, '').trim())
        .filter((line) => line && line.length <= 200)
        .filter((line, index, all) => all.indexOf(line) === index)
        .slice(0, 2);
      if (!suggestions.length) {
        log('Next-prompt suggestion skipped: the model returned nothing usable.');
        return;
      }
      // Stale if the user moved on while the model was thinking.
      if (this.activeConversationId !== conversationId || this.conversation.length !== length || this.status !== 'idle') return;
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
      const response = await provider.invokeAsync({
        messages: [
          {
            role: 'system',
            content: 'Rewrite the user prompt to be clearer, more specific, and easier for a coding agent to execute. Preserve the original intent, constraints, language, and requested output. Add useful acceptance criteria only when implied by the request. Return only the rewritten prompt, with no preamble, explanation, quotes, or markdown fences.'
          },
          { role: 'user', content: prompt }
        ],
        temperature: Math.min(this.settings.temperature, 0.3),
        max_tokens: Math.min(2000, Math.max(512, Math.floor(this.getActiveContextK() * 8)))
      });
      const enhanced = response.content.trim();
      if (!enhanced) throw new Error('The model returned an empty enhanced prompt.');
      this.postMessage({ type: 'enhanced-prompt', content: enhanced });
    } catch (error: any) {
      this.postMessage({ type: 'error', message: `Could not enhance prompt: ${error?.message || String(error)}` });
    }
  }

  private async listProviderModels(provider: ProviderConfig): Promise<void> {
    this.postMessage({ type: 'provider-status', providerId: provider.id, state: 'loading', message: 'Loading models and context sizes...' });
    try {
      const models = await this.createSettingsProvider(provider).listModelsAsync();
      const withContext = models.filter((model) => model.contextLength).length;
      this.postMessage({ type: 'provider-models', providerId: provider.id, models });
      await this.saveDetectedContexts(provider.id, models);
      this.postMessage({
        type: 'provider-status',
        providerId: provider.id,
        state: models.length > 0 ? 'ok' : 'error',
        message: models.length === 0
          ? 'The server answered but listed no models.'
          : `${models.length} model(s) loaded; context size known for ${withContext}.${withContext < models.length ? ' Set the others with "Fallback context" in Runtime.' : ''}`
      });
    } catch (error: any) {
      const reason = error?.response?.data?.error?.message || error?.message || String(error);
      this.postMessage({ type: 'provider-models', providerId: provider.id, models: [], error: reason });
      this.postMessage({ type: 'provider-status', providerId: provider.id, state: 'error', message: `Could not load models: ${reason}` });
    }
  }
}
