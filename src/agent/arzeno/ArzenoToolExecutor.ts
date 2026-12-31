import * as fs from 'fs';
import * as path from 'path';
import axios from 'axios';
import { AppSettings, FileChange, ToolCall } from '../../types';
import { ToolResult } from './types';
import { SkillStore } from '../SkillStore';
import { AgentStore } from '../AgentStore';
import { PathValidator } from '../../tools/PathValidator';
import { globFiles, globToRegExp, walkFiles } from './GlobMatcher';
import { assessCommand, BackgroundShellManager, capOutput, CommandAssessment, DEFAULT_SHELL_TIMEOUT_MS, runShell } from './ShellRunner';
import { excludedDirGlobs, getRipgrepPath, isRegexSyntaxError, runRipgrep } from './Ripgrep';
import { runBrowserAction } from '../browser/BrowserTool';
import { extractDocumentText, isDocumentFile, isImageFile, readAttachmentFile } from '../attachments/DocumentReader';
import { agentJailRoot, agentTempRoot, claimForAgent } from '../AgentRuntime';
import { applyChunks, parsePatch } from './ApplyPatch';
import { searchWeb } from './WebSearch';
import { TerminalManager } from './PersistentTerminal';
import { createWorktree, listWorktrees, removeWorktree } from './Worktrees';
import { diagnosticLines, hoverText, locationText, LspClient, serverForFile, symbolLines } from './LspClient';
import { sandboxUnavailableReason } from './Sandbox';
import { describeSchedule, ScheduleStore } from './ScheduleStore';
import { workspaceIdFor } from '../../settings';
import { closestLines, findFuzzyMatch } from './FuzzyEdit';
import { MemoryStore } from './MemoryStore';
import { searchSessions } from './SessionSearch';
import { DirectoryInstructions } from './DirectoryInstructions';
import { isProjectTrusted } from './ProjectTrust';
import { Conversation } from '../../types';

export const READ_DEFAULT_LINE_LIMIT = 2000;
export const READ_MAX_LINE_CHARS = 2000;
const READ_MAX_OUTPUT_CHARS = 100000;
const GREP_DEFAULT_HEAD_LIMIT = 250;
const GREP_MAX_FILE_BYTES = 2 * 1024 * 1024;
const GLOB_RESULT_LIMIT = 100;
const WEB_FETCH_MAX_CHARS = 40000;

/** Hostnames and IP ranges that must never be fetched (SSRF protection). */
const SSRF_BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain', 'localdomain']);
const SSRF_BLOCKED_IP_PREFIXES = [
  '127.',           // loopback
  '0.0.0.0',        // unspecified
  '10.',            // RFC 1918 private
  '172.16.',        // RFC 1918 private (172.16.0.0/12)
  '172.17.', '172.18.', '172.19.', '172.20.', '172.21.', '172.22.', '172.23.', '172.24.', '172.25.', '172.26.', '172.27.', '172.28.', '172.29.', '172.30.', '172.31.',
  '192.168.',       // RFC 1918 private
  '169.254.',       // link-local (AWS metadata, etc.)
  '224.',           // multicast
  '240.',           // reserved
];

export interface TodoItem {
  content: string;
  activeForm?: string;
  status: 'pending' | 'in_progress' | 'completed';
}

interface GrepOptions {
  pattern: string;
  regex: RegExp;
  caseInsensitive: boolean;
  multiline: boolean;
  mode: 'content' | 'files_with_matches' | 'count';
  showLineNumbers: boolean;
  after: number;
  before: number;
  glob?: string;
  extensions?: string[];
}

interface GrepFindings {
  results: string[];
  totalMatches: number;
  fileCount: number;
}

interface ReadRecord {
  mtimeMs: number;
  size: number;
}

export interface ArzenoToolExecutorOptions {
  /** Condenses long fetched pages for web_fetch (usually a model call). */
  summarize?: (content: string, prompt: string, signal?: AbortSignal) => Promise<string>;
  backgroundShells?: BackgroundShellManager;
  /** Other projects open in the app: readable (after the agent asked the user), never writable. */
  otherProjects?: () => ProjectRef[];
  /** Tags the background commands this agent starts (its conversation), so Stop can end exactly those. */
  shellOwner?: string;
  /** Ports of the app's own server: the browser tool does not open them. */
  reservedPorts?: number[];
  /** This project's earlier conversations (without the current one), for session_search. */
  pastConversations?: () => Conversation[];
}

export interface ProjectRef { name: string; path: string }

const samePath = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
function isInside(candidate: string, base: string): boolean {
  return samePath(candidate) === samePath(base) || samePath(candidate).startsWith(samePath(base.endsWith(path.sep) ? base : base + path.sep));
}

const TYPE_EXTENSIONS: Record<string, string[]> = {
  ts: ['.ts', '.tsx', '.mts', '.cts'], typescript: ['.ts', '.tsx', '.mts', '.cts'],
  js: ['.js', '.jsx', '.mjs', '.cjs'], javascript: ['.js', '.jsx', '.mjs', '.cjs'],
  py: ['.py', '.pyi'], python: ['.py', '.pyi'], rust: ['.rs'], rs: ['.rs'], go: ['.go'], java: ['.java'],
  cs: ['.cs'], csharp: ['.cs'], cpp: ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.h'], c: ['.c', '.h'],
  json: ['.json'], md: ['.md', '.mdx'], markdown: ['.md', '.mdx'], css: ['.css', '.scss', '.sass', '.less'],
  html: ['.html', '.htm'], xml: ['.xml', '.xaml', '.csproj', '.props', '.targets'], yaml: ['.yml', '.yaml'], yml: ['.yml', '.yaml'],
  sql: ['.sql'], php: ['.php'], rb: ['.rb'], ruby: ['.rb'], kt: ['.kt', '.kts'], swift: ['.swift'], sh: ['.sh', '.bash'], ps: ['.ps1', '.psm1']
};

export class ArzenoToolExecutor {
  private readonly root: string;
  private readonly pathValidator: PathValidator;
  private readonly skillStore: SkillStore;
  private readonly agentStore = new AgentStore();
  private readonly readState = new Map<string, ReadRecord>();
  private readonly directoryInstructions: DirectoryInstructions;
  private readonly backgroundShells: BackgroundShellManager;
  private todos: TodoItem[] = [];
  private settings?: AppSettings;
  private readonly terminals = new TerminalManager();
  private readonly lspClients = new Map<string, LspClient>();
  private goal?: { objective: string; status: 'active' | 'paused' | 'blocked' | 'complete'; note?: string };
  /**
   * Files this agent wrote with write_file, with the request (turn) of the last write: a write to one of them
   * that starts differently may be its next part (see isNextPart).
   */
  private readonly writtenFiles = new Map<string, number>();
  private turn = 0;

  constructor(projectRoot: string, settings: AppSettings | undefined, private readonly options: ArzenoToolExecutorOptions = {}) {
    this.settings = settings;
    this.root = path.resolve(projectRoot);
    this.pathValidator = new PathValidator(this.root);
    this.skillStore = new SkillStore(this.root);
    this.directoryInstructions = new DirectoryInstructions(this.root);
    cleanupTemporaryFiles();
    this.backgroundShells = options.backgroundShells || new BackgroundShellManager();
  }

  setSettings(settings: AppSettings): void {
    this.settings = settings;
  }

  /** Sets a goal without the model asking for it (marathon mode), unless one is already active. */
  setAutoGoal(objective: string): void {
    if (this.goal?.status === 'active') return;
    this.goal = { objective, status: 'active' };
  }

  /** The goal set with the goal tool, while one is active (the agent keeps going until it is complete, blocked or paused). */
  activeGoal(): string | undefined {
    return this.goal?.status === 'active' ? this.goal.objective : undefined;
  }

  getTodos(): TodoItem[] {
    return this.todos.map((todo) => ({ ...todo }));
  }

  /** Workspace-relative paths of files read in this session, oldest first. */
  getReadFiles(): string[] {
    return [...this.readState.keys()].filter((file) => fs.existsSync(file)).map((file) => this.relative(file));
  }

  setTodos(todos: TodoItem[]): void {
    this.todos = todos.map((todo) => ({ ...todo }));
  }

  /** Critical commands the user said yes to, each good for one run: nothing else may start one, whatever path it came by. */
  private readonly criticalApprovals = new Set<string>();

  approveCritical(command: string): void {
    this.criticalApprovals.add(command);
  }

  private takeCriticalApproval(command: string): boolean {
    return this.criticalApprovals.delete(command);
  }

  assessCommand(command: string): CommandAssessment {
    return assessCommand(command);
  }

  stopBackgroundShells(): void {
    this.backgroundShells.killAll();
    this.terminals.closeAll();
    this.stopLanguageServers();
  }

  stopLanguageServers(): void {
    for (const client of this.lspClients.values()) client.stop();
    this.lspClients.clear();
  }

  /** Stops the background commands of this agent's conversation (its sub-agents' too). */
  stopOwnBackgroundShells(): number {
    if (!this.options.shellOwner) return 0;
    return this.backgroundShells.killOwned(this.options.shellOwner) + this.terminals.closeOwned(this.options.shellOwner);
  }

  async execute(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
    const p = toolCall.parameters || {};
    try {
      switch (toolCall.name) {
        case 'memory':
          return { success: true, output: new MemoryStore(this.root).update(p.target === 'user' ? 'user' : 'project', ['add', 'replace', 'remove'].includes(p.action) ? p.action : 'add', typeof p.content === 'string' ? p.content : '', typeof p.old_text === 'string' ? p.old_text : '') };
        case 'session_search':
          return { success: true, output: searchSessions(this.options.pastConversations?.() || [], String(p.query || ''), String(p.conversation_id || ''), Number(p.from) || 1) };
        case 'read_file':
          if (isImageFile(this.pathParam(p)) || isDocumentFile(this.pathParam(p))) return await this.readMediaFile(this.pathParam(p), p.offset ?? p.start_line, p.limit);
          return this.readFile(this.pathParam(p), p.offset ?? p.start_line, p.limit ?? (Number.isInteger(p.end_line) && Number.isInteger(p.start_line) ? p.end_line - p.start_line + 1 : p.end_line));
        case 'write_file':
          return this.writeFile(this.pathParam(p), p.content, p.append === true);
        case 'edit_file':
          return this.editFile(this.pathParam(p), [{ old_string: p.old_string, new_string: p.new_string, replace_all: p.replace_all === true }]);
        case 'multi_replace_string_in_file':
          return this.editFile(this.pathParam(p), Array.isArray(p.edits) ? p.edits : []);
        case 'glob':
          return await this.glob(p.pattern, p.path, signal);
        case 'grep':
          return await this.grep(p, signal);
        case 'list_directory':
          return this.listDirectory(p.path || p.dir_path || '.');
        case 'run_terminal':
          return await this.runTerminal(p, signal);
        case 'shell_output':
          return { success: true, output: this.backgroundShells.read(String(p.shell_id || p.id || ''), p.filter) };
        case 'kill_shell':
          return { success: true, output: this.backgroundShells.kill(String(p.shell_id || p.id || '')) };
        case 'todo_write':
          return this.todoWrite(p.todos);
        case 'web_fetch':
          return await this.webFetch(p.url, p.prompt, signal);
        case 'browser':
          return await runBrowserAction(p, { reservedPorts: this.options.reservedPorts });
        case 'apply_patch':
          return this.applyPatch(p.patch);
        case 'web_search':
          return await this.webSearch(p.query, signal);
        case 'terminal':
          return await this.terminal(p, signal);
        case 'worktree':
          return this.worktree(p);
        case 'lsp':
          return await this.lsp(p);
        case 'goal':
          return this.goalTool(p);
        case 'schedule':
          return this.scheduleTool(p);
        case 'delete_file':
          return this.deleteFile(this.pathParam(p));
        case 'write_temp_file':
          return this.writeTempFile(p.file_path ?? p.path, p.content);
        case 'list_skills':
          return this.listSkills(p.query);
        case 'load_skill':
          return this.loadSkill(p.name);
        case 'search_skills':
          return await this.searchSkills(p.query);
        case 'install_skill':
          return await this.installSkill(p.skill_id);
        default:
          return { success: false, output: '', error: `Unknown tool: ${toolCall.name}` };
      }
    } catch (error: any) {
      return { success: false, output: '', error: error?.message || String(error) };
    }
  }

  // ===== Paths =====

  private pathParam(parameters: Record<string, any>): string {
    const value = parameters.file_path ?? parameters.filePath ?? parameters.path ?? parameters.filename;
    if (typeof value !== 'string' || !value.trim()) throw new Error('file_path is required.');
    return value.trim();
  }

  /** The other open project a path points into (outside this workspace), if any. */
  otherProjectFor(filePath: string): ProjectRef | undefined {
    if (!filePath) return undefined;
    const resolved = path.resolve(this.root, filePath.replace(/^["']|["']$/g, ''));
    if (isInside(resolved, this.root)) return undefined;
    return (this.options.otherProjects?.() || []).find((project) => isInside(resolved, path.resolve(project.path)));
  }

  /** Folders outside the workspace the user allowed in this conversation (reading, or also writing). */
  private readonly outsideGrants: Array<{ folder: string; write: boolean }> = [];

  grantOutside(folder: string, write: boolean): void {
    const jail = agentJailRoot();
    // Server mode: nothing outside the projects root can be granted, whoever asks.
    if (jail && !isInside(path.resolve(folder), jail)) return;
    this.outsideGrants.push({ folder: path.resolve(folder), write });
  }

  revokeOutside(folder: string, write: boolean): void {
    const index = this.outsideGrants.findIndex((grant) => grant.folder === path.resolve(folder) && grant.write === write);
    if (index >= 0) this.outsideGrants.splice(index, 1);
  }

  /**
   * Whether a path outside the workspace needs the user's consent first, and for which folder. Reads inside a folder
   * the user already allowed (or the agent's temp folder) need none; every write outside the workspace asks.
   * Other open projects are handled by otherProjectFor (approved once per project for reading).
   * Server mode: a path outside the projects root needs no consent because none can be given; resolve() refuses it.
   */
  outsideAccessFor(filePath: string, write: boolean): { folder: string; path: string } | undefined {
    if (!filePath) return undefined;
    const resolved = path.resolve(this.root, filePath.replace(/^["']|["']$/g, ''));
    if (isInside(resolved, this.root)) return undefined;
    const jail = agentJailRoot();
    if (jail && !isInside(resolved, jail)) return undefined;
    if (!write) {
      if (isInside(resolved, agentTempRoot()) || this.otherProjectFor(filePath)) return undefined;
      if (this.outsideGrants.some((grant) => isInside(resolved, grant.folder))) return undefined;
    }
    let folder = resolved;
    try { if (!fs.statSync(resolved).isDirectory()) folder = path.dirname(resolved); } catch { folder = path.dirname(resolved); }
    return { folder, path: resolved };
  }

  /**
   * Resolves a workspace-relative or absolute path and rejects anything outside the workspace, except: reads
   * (readOnly) of the agent's temp folder, of the other open projects and of folders the user allowed, and writes
   * to folders the user allowed for writing. The agent asks the user before granting any of those.
   * Server mode (a jail root is configured): nothing outside the projects root, except reads of the agent's temp
   * folder, whatever was granted, and no symlink that leads out of it.
   */
  resolve(filePath: string, readOnly = false): string {
    const resolved = path.resolve(this.root, filePath.replace(/^["']|["']$/g, ''));
    const inside = isInside;
    const jail = agentJailRoot();
    if (!inside(resolved, this.root)) {
      const temp = agentTempRoot();
      const readsTemp = readOnly && inside(resolved, temp);
      if (jail && !readsTemp && !inside(resolved, jail)) {
        throw new Error(`Path is outside the workspace: ${filePath}. On this server only files under ${jail} are accessible.`);
      }
      const allowed = readsTemp
        || (readOnly && Boolean(this.otherProjectFor(filePath)))
        || this.outsideGrants.some((grant) => (grant.write || readOnly) && inside(resolved, grant.folder));
      if (!allowed) throw new Error(`Path is outside the workspace: ${filePath}. Paths outside ${this.root} need the user's approval, which was not given for this one.`);
      // On the server a link inside another project (or the temp folder) must not lead out of it either.
      if (jail) {
        const real = realPathOf(resolved);
        const base = readsTemp ? temp : jail;
        if (real && !inside(real, realPathOf(base) || base)) {
          throw new Error(`Path is outside the workspace: ${filePath} resolves through a link to ${real}. On this server only files under ${jail} are accessible.`);
        }
      }
      return resolved;
    }
    // path.resolve is lexical: a symlink or junction inside the workspace can still point outside it.
    // Resolve the deepest existing ancestor on disk (new files do not exist yet) and check that instead.
    const real = realPathOf(resolved);
    if (real && !inside(real, this.realRoot())) {
      throw new Error(`Path is outside the workspace: ${filePath} resolves through a link to ${real}. Only files under ${this.root} are accessible.`);
    }
    return resolved;
  }

  private cachedRealRoot?: string;

  private realRoot(): string {
    if (!this.cachedRealRoot) {
      try {
        this.cachedRealRoot = fs.realpathSync.native(this.root);
      } catch {
        this.cachedRealRoot = this.root;
      }
    }
    return this.cachedRealRoot;
  }

  private relative(absolutePath: string): string {
    return path.relative(this.root, absolutePath).replace(/\\/g, '/') || '.';
  }

  private assertWritable(absolutePath: string): void {
    const relative = this.relative(absolutePath);
    if (this.pathValidator.isCritical(relative)) throw new Error(`Refusing to modify protected path: ${relative} (.git, node_modules, bin/obj, .env and binaries are protected).`);
  }

  private checkFreshRead(absolutePath: string): string | undefined {
    const record = this.readState.get(absolutePath);
    if (!record) return 'File has not been read yet. Read it first with read_file before writing to it.';
    const stat = fs.statSync(absolutePath);
    if (stat.mtimeMs !== record.mtimeMs || stat.size !== record.size) {
      return 'File has been modified since it was last read, either by the user or by a linter/formatter. Read it again before attempting to write it.';
    }
    return undefined;
  }

  /** A file's text for changing it. Throws when it is not UTF-8: written back, every byte that could not be read would be lost. */
  private readForChange(absolutePath: string): string {
    const text = decodeUtf8(fs.readFileSync(absolutePath));
    if (text === undefined) throw new Error(`${this.relative(absolutePath)} is not UTF-8 text (it is binary, or in another encoding such as Windows-1250). Changing it with this tool would damage it, so nothing was changed. Use a command that keeps its encoding, or convert the file to UTF-8 first if the user agrees.`);
    return text;
  }

  private rememberRead(absolutePath: string): void {
    const stat = fs.statSync(absolutePath);
    this.readState.set(absolutePath, { mtimeMs: stat.mtimeMs, size: stat.size });
  }

  // ===== File tools =====

  /**
   * Images come back as an image for the model (only models that accept images get it); PDF and Office documents
   * as their text, paged with offset/limit like any text file.
   */
  private async readMediaFile(filePath: string, offset?: number, limit?: number): Promise<ToolResult> {
    const absolutePath = this.resolve(filePath, true);
    if (!fs.existsSync(absolutePath) || fs.statSync(absolutePath).isDirectory()) return this.readFile(filePath, offset, limit);
    const attachment = await readAttachmentFile(absolutePath, filePath);
    this.rememberRead(absolutePath);
    if (attachment.kind === 'image' && attachment.content) {
      return {
        success: true,
        output: `Image file ${filePath} (${Math.round(fs.statSync(absolutePath).size / 1024)} KB). It is attached below when the model accepts images; otherwise ask the user to describe it.`,
        images: [{ dataUrl: attachment.content, caption: `Image ${filePath}:` }],
        filePath
      };
    }
    const text = await extractDocumentText(path.extname(absolutePath).toLowerCase(), fs.readFileSync(absolutePath)).catch((error) => `(Could not read the text of this document: ${error?.message || error})`);
    return this.readFile(filePath, offset, limit, text);
  }

  readFile(filePath: string, offset?: number, limit?: number, documentText?: string): ToolResult {
    const absolutePath = this.resolve(filePath, true);
    if (!fs.existsSync(absolutePath)) {
      const siblings = this.suggestSimilar(absolutePath);
      return { success: false, output: '', error: `File does not exist: ${filePath}${siblings ? `\nDid you mean: ${siblings}` : ''}${this.describeParent(absolutePath)}\nDo not retry this path; use glob or list_directory to find the right file.`, filePath };
    }
    const stat = fs.statSync(absolutePath);
    if (stat.isDirectory()) return { success: false, output: '', error: `${filePath} is a directory. Use list_directory or glob instead.`, filePath };
    const buffer = documentText !== undefined ? Buffer.from(documentText, 'utf8') : fs.readFileSync(absolutePath);
    if (buffer.subarray(0, 8000).includes(0)) {
      this.rememberRead(absolutePath);
      return { success: true, output: `(binary file, ${stat.size} bytes; content not shown)`, filePath };
    }
    const text = buffer.toString('utf8').replace(/^﻿/, '');
    this.rememberRead(absolutePath);
    if (text.length === 0) {
      return { success: true, output: '<system-reminder>Warning: the file exists but its contents are empty.</system-reminder>', filePath };
    }
    const lines = text.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const start = Math.max(1, Number.isInteger(Number(offset)) && Number(offset) > 0 ? Number(offset) : 1);
    const count = Math.max(1, Number.isInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : READ_DEFAULT_LINE_LIMIT);
    if (start > lines.length) {
      return { success: true, output: `<system-reminder>Warning: the file has only ${lines.length} lines, but offset ${start} was requested.</system-reminder>`, filePath };
    }
    const end = Math.min(lines.length, start + count - 1);
    let output = '';
    let lastLine = start - 1;
    for (let lineNumber = start; lineNumber <= end; lineNumber++) {
      const raw = lines[lineNumber - 1];
      const line = raw.length > READ_MAX_LINE_CHARS ? `${raw.slice(0, READ_MAX_LINE_CHARS)}... [line truncated]` : raw;
      const formatted = `${String(lineNumber).padStart(6)}\t${line}\n`;
      if (output.length + formatted.length > READ_MAX_OUTPUT_CHARS) break;
      output += formatted;
      lastLine = lineNumber;
    }
    if (lastLine < lines.length) {
      output += `\n(Showing lines ${start}-${lastLine} of ${lines.length}. Use offset=${lastLine + 1} to continue reading.)`;
    }
    return { success: true, output: output.trimEnd(), filePath };
  }

  /** Shows what actually exists next to a missing file, so the model stops guessing names. */
  private describeParent(absolutePath: string): string {
    let directory = path.dirname(absolutePath);
    while (!fs.existsSync(directory) && directory.length > this.root.length) directory = path.dirname(directory);
    try {
      const entries = fs.readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.name !== '.git')
        .map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name);
      if (entries.length === 0) return `\nThe folder ${this.relative(directory)}/ is empty.`;
      return `\nThe folder ${this.relative(directory)}/ contains: ${entries.slice(0, 40).join(', ')}${entries.length > 40 ? `, ... (${entries.length - 40} more)` : ''}`;
    } catch {
      return '';
    }
  }

  private suggestSimilar(absolutePath: string): string {
    const directory = path.dirname(absolutePath);
    const base = path.basename(absolutePath, path.extname(absolutePath)).toLowerCase();
    try {
      return fs.readdirSync(directory)
        .filter((entry) => entry.toLowerCase().startsWith(base) || entry.toLowerCase().includes(base))
        .slice(0, 3)
        .map((entry) => this.relative(path.join(directory, entry)))
        .join(', ');
    } catch {
      return '';
    }
  }

  writeFile(filePath: string, content: unknown, append = false): ToolResult {
    if (typeof content !== 'string') return { success: false, output: '', error: 'content must be a string.' };
    const absolutePath = this.resolve(filePath);
    this.assertWritable(absolutePath);
    const existed = fs.existsSync(absolutePath);
    let oldContent = '';
    if (existed) {
      if (fs.statSync(absolutePath).isDirectory()) return { success: false, output: '', error: `${filePath} is a directory.` };
      const staleness = this.checkFreshRead(absolutePath);
      if (staleness) return { success: false, output: '', error: staleness, filePath };
      oldContent = this.readForChange(absolutePath);
    }
    const relative = this.relative(absolutePath);
    const continued = existed && !append && this.isNextPart(absolutePath, oldContent, content);
    if ((append || continued) && endsWithPart(oldContent, content)) {
      // The same part sent again (a retry after a cut or an error): adding it twice would duplicate code.
      return { success: true, output: `${relative} already ends with this content; nothing was added. It has ${lineTotal(oldContent)} lines and ends with:\n${lastLines(oldContent, 4)}`, filePath: relative };
    }
    const newContent = append || continued ? appendText(oldContent, content) : content;
    const firstNewFolder = fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, newContent, 'utf8');
    if (!existed) claimForAgent(absolutePath, firstNewFolder);
    this.writtenFiles.set(absolutePath, this.turn);
    this.rememberRead(absolutePath);
    const change: FileChange = { filePath: relative, oldContent, newContent, created: !existed };
    const lineCount = newContent.split(/\r?\n/).length;
    const added = content.split(/\r?\n/).length;
    return {
      success: true,
      output: continued
        ? `${relative} already had ${lineTotal(oldContent)} lines you wrote, starting with "${firstLine(oldContent).slice(0, 80)}", and this content starts differently ("${firstLine(content).slice(0, 80)}"), so it was added to the end as the next part (${added} lines): the file now has ${lineCount} lines and ends with:\n${lastLines(newContent, 6)}\n`
          + `Write the next part the same way. To replace the whole file instead, write a complete version that starts like a whole file (with its imports, <!DOCTYPE html> or the file's first line); there is no need to delete it first.`
        : append
          ? `Appended ${added} lines to ${relative}; it now has ${lineCount} lines and ends with:\n${lastLines(newContent, 6)}`
          : existed ? `The file ${relative} has been overwritten (${lineCount} lines).${syntaxWarning(absolutePath, oldContent, newContent, ' ')}` : `File created successfully at: ${relative}${syntaxWarning(absolutePath, '', newContent, '\n')}`,
      filePath: relative,
      change
    };
  }

  /**
   * A model writing a large file in parts often leaves out append: true (some never write that argument at
   * all), and each part would then replace the one before. A write_file to a file this agent wrote, whose
   * content does not start like the file does, is taken as the file's next part and added to its end. A
   * rewrite that starts like the file (a whole new version) replaces it as usual.
   */
  private isNextPart(absolutePath: string, oldContent: string, content: string): boolean {
    const writtenIn = this.writtenFiles.get(absolutePath);
    if (writtenIn === undefined) return false;
    const oldStart = firstLine(oldContent);
    if (!oldStart || oldStart === firstLine(content)) return false;
    // Content that opens like a whole file (its imports, <!DOCTYPE html>, a shebang…) is a new version of it.
    if (startsLikeWholeFile(content, absolutePath)) return false;
    // A file written for an earlier request is continued only while it is unfinished (a "continue" after the
    // run stopped mid-file); a finished one is being rewritten.
    return writtenIn === this.turn || looksUnfinished(oldContent, absolutePath);
  }

  /** Called when the agent starts on a new request: files written before it count as written earlier. */
  beginTurn(): void {
    this.turn++;
  }

  /**
   * Computes the change a write/edit call would make without touching the disk, so the approval prompt can
   * show a diff. Returns undefined when the call would fail anyway (the real execution reports the error).
   */
  previewChange(toolCall: ToolCall): FileChange | undefined {
    const p = toolCall.parameters || {};
    try {
      const absolutePath = this.resolve(this.pathParam(p));
      const relative = this.relative(absolutePath);
      const exists = fs.existsSync(absolutePath) && fs.statSync(absolutePath).isFile();
      const oldContent = exists ? this.readForChange(absolutePath) : '';
      switch (toolCall.name) {
        case 'write_file':
          if (typeof p.content !== 'string') return undefined;
          return { filePath: relative, oldContent, newContent: p.append === true || (exists && this.isNextPart(absolutePath, oldContent, p.content)) ? appendText(oldContent, p.content) : p.content, created: !exists };
        case 'delete_file':
          return exists ? { filePath: relative, oldContent, newContent: '', created: false } : undefined;
        case 'edit_file':
        case 'multi_replace_string_in_file': {
          const edits = toolCall.name === 'edit_file'
            ? [{ old_string: p.old_string, new_string: p.new_string, replace_all: p.replace_all === true }]
            : Array.isArray(p.edits) ? p.edits : [];
          if (!exists) {
            return edits.length === 1 && edits[0].old_string === '' && typeof edits[0].new_string === 'string'
              ? { filePath: relative, oldContent: '', newContent: edits[0].new_string, created: true }
              : undefined;
          }
          const computed = applyEdits(oldContent, edits);
          return 'error' in computed ? undefined : { filePath: relative, oldContent, newContent: computed.updated, created: false };
        }
        default:
          return undefined;
      }
    } catch {
      return undefined;
    }
  }

  /** Adds the AGENTS.md of the touched file's folder to a successful result, the first time it is touched. */
  withDirectoryInstructions(toolCall: ToolCall, result: ToolResult): ToolResult {
    if (!result.success || !['read_file', 'write_file', 'edit_file', 'multi_replace_string_in_file'].includes(toolCall.name) || !isProjectTrusted(this.root)) return result;
    try {
      const hints = this.directoryInstructions.forFile(this.resolve(this.pathParam(toolCall.parameters || {})));
      return hints ? { ...result, output: `${result.output}${hints}` } : result;
    } catch {
      return result;
    }
  }

  forgetDirectoryInstructions(): void {
    this.directoryInstructions.reset();
  }

  editFile(filePath: string, edits: Array<Record<string, any>>): ToolResult {
    if (edits.length === 0) return { success: false, output: '', error: 'edits must be a non-empty array.' };
    const absolutePath = this.resolve(filePath);
    this.assertWritable(absolutePath);
    const relative = this.relative(absolutePath);
    const exists = fs.existsSync(absolutePath);
    if (!exists) {
      // An empty old_string on a missing file creates it.
      if (edits.length === 1 && edits[0].old_string === '' && typeof edits[0].new_string === 'string') {
        return this.writeFile(filePath, edits[0].new_string);
      }
      return { success: false, output: '', error: `File does not exist: ${filePath}. Use write_file to create it.`, filePath };
    }
    const staleness = this.checkFreshRead(absolutePath);
    if (staleness) return { success: false, output: '', error: staleness, filePath };
    const original = this.readForChange(absolutePath);
    const computed = applyEdits(original, edits);
    if ('error' in computed) return { success: false, output: '', error: computed.error, filePath };
    const { updated, firstChangeIndex, notes } = computed;
    fs.writeFileSync(absolutePath, updated, 'utf8');
    this.rememberRead(absolutePath);
    const matched = notes.length ? `old_string did not match exactly, so it was matched ${notes.join('; ')}. Check the result. ` : '';
    return {
      success: true,
      output: `${matched}${syntaxWarning(absolutePath, original, updated)}The file ${relative} has been updated. Here's the result of running \`cat -n\` on a snippet of the edited file:\n${snippetAround(updated, firstChangeIndex)}`,
      filePath: relative,
      change: { filePath: relative, oldContent: original, newContent: updated, created: false }
    };
  }

  deleteFile(filePath: string): ToolResult {
    const absolutePath = this.resolve(filePath);
    this.assertWritable(absolutePath);
    if (!fs.existsSync(absolutePath)) return { success: false, output: '', error: `File does not exist: ${filePath}` };
    if (fs.statSync(absolutePath).isDirectory()) return { success: false, output: '', error: `${filePath} is a directory; delete_file only removes files.` };
    const oldContent = decodeUtf8(fs.readFileSync(absolutePath));
    fs.unlinkSync(absolutePath);
    this.readState.delete(absolutePath);
    const relative = this.relative(absolutePath);
    // Undo works on text: without the original bytes it would bring back a damaged file, so it is not offered.
    if (oldContent === undefined) return { success: true, output: `Deleted ${relative}. It was not UTF-8 text, so this deletion cannot be undone from the chat.`, filePath: relative };
    return { success: true, output: `Deleted ${relative}. The deletion can be undone from the chat.`, filePath: relative, change: { filePath: relative, oldContent, newContent: '', created: false } };
  }

  // ===== Scratchpad and skills =====

  /** Writes a scratch file in the agent's temp folder (outside the project, ~/.arzeno/temp by default); files older than 24 hours are removed. */
  private writeTempFile(filePath: unknown, content: unknown): ToolResult {
    if (typeof filePath !== 'string' || !filePath.trim()) return { success: false, output: '', error: 'file_path is required.' };
    if (typeof content !== 'string') return { success: false, output: '', error: 'content must be a string.' };
    const tempRoot = agentTempRoot();
    const safePath = path.resolve(tempRoot, filePath.trim());
    if (safePath !== tempRoot && !safePath.startsWith(tempRoot + path.sep)) return { success: false, output: '', error: `Path traversal detected: ${filePath}` };
    const firstNewFolder = fs.mkdirSync(path.dirname(safePath), { recursive: true });
    fs.writeFileSync(safePath, content, 'utf8');
    claimForAgent(safePath, firstNewFolder);
    return { success: true, output: `Successfully wrote temporary file ${safePath}`, filePath: safePath };
  }

  private listSkills(query?: unknown): ToolResult {
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const skills = this.skillStore.list().filter((skill) => !needle || skill.name.toLowerCase().includes(needle) || skill.description.toLowerCase().includes(needle));
    return {
      success: true,
      output: skills.length > 0
        ? `Installed skills:\n${skills.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n')}`
        : 'No skills found. Add a skill at .github/skills/<name>/SKILL.md, .arzeno/skills/<name>/SKILL.md, or ~/.arzeno/skills/<name>/SKILL.md.'
    };
  }

  private loadSkill(name: unknown): ToolResult {
    if (typeof name !== 'string' || !name.trim()) return { success: false, output: '', error: 'Skill name is required.' };
    const skill = this.skillStore.load(name);
    if (!skill) return { success: false, output: '', error: `Skill not found: ${name}. Use list_skills first.` };
    return { success: true, output: `Skill activated: ${skill.info.name}\nSource: ${skill.info.filePath}\n\n${skill.instructions}` };
  }

  private async searchSkills(query: unknown): Promise<ToolResult> {
    if (typeof query !== 'string' || query.trim().length < 2) return { success: false, output: '', error: 'Skill search requires at least 2 characters.' };
    try {
      const skills = await this.agentStore.search(query);
      return {
        success: true,
        output: skills.length > 0
          ? `Online skills matching "${query.trim()}":\n${skills.map((skill) => `- ${skill.id}: ${skill.name} — ${skill.description}`).join('\n')}\n\nChoose the most relevant result and call install_skill with its exact skill_id. The extension shows the user an approval card with the skill description; do not ask for a separate confirmation in chat.`
          : `No online skills matched "${query.trim()}". Try a shorter search with one or two concrete keywords.`
      };
    } catch (error: any) {
      return { success: false, output: '', error: `Could not search skills.sh: ${error?.message || error}` };
    }
  }

  private async installSkill(skillId: unknown): Promise<ToolResult> {
    if (typeof skillId !== 'string' || !skillId.trim()) return { success: false, output: '', error: 'skill_id is required. Use search_skills first.' };
    let id = skillId.trim();
    if (!id.startsWith('skills.sh:')) {
      if (!id.includes('/')) return { success: false, output: '', error: `Invalid skill_id "${id}". Call search_skills and use an id exactly as listed (e.g. skills.sh:owner/repo/skill).` };
      id = `skills.sh:${id}`;
    }
    try {
      const skill = await this.agentStore.install(id);
      const activated = this.skillStore.load(skill.fileName);
      return {
        success: true,
        output: activated
          ? `Skill installed and activated: ${skill.name}\nSource: ${activated.info.filePath}\n\n${activated.instructions}`
          : `Skill installed: ${skill.name}\nIt is available locally, but activation failed. Call load_skill with "${skill.fileName}".`
      };
    } catch (error: any) {
      return { success: false, output: '', error: `Could not install skill: ${error?.message || error}` };
    }
  }

  // ===== Search tools =====

  async glob(pattern: unknown, searchPath?: string, signal?: AbortSignal): Promise<ToolResult> {
    if (typeof pattern !== 'string' || !pattern.trim()) return { success: false, output: '', error: 'pattern is required.' };
    if (pattern.trim().startsWith('!')) return { success: false, output: '', error: 'Negated patterns are not supported. Dependency and build folders (node_modules, bin, obj, dist, .git...) are already skipped; pass a positive pattern such as "**/*.cs".' };
    const root = searchPath && searchPath !== 'undefined' ? this.resolve(searchPath, true) : this.root;
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return { success: false, output: '', error: `Directory does not exist: ${searchPath}` };
    let matches: string[] | undefined;
    if (getRipgrepPath()) {
      try {
        matches = await this.globWithRipgrep(root, pattern.trim(), signal);
      } catch (error: any) {
        if (signal?.aborted) throw error;
        matches = undefined;
      }
    }
    matches ??= globFiles(root, pattern.trim());
    if (matches.length === 0) return { success: true, output: 'No files found' };
    const shown = matches.slice(0, GLOB_RESULT_LIMIT).map((file) => this.relative(file));
    const note = matches.length > GLOB_RESULT_LIMIT ? `\n(Results are truncated: showing ${GLOB_RESULT_LIMIT} of ${matches.length}. Use a more specific path or pattern.)` : '';
    return { success: true, output: `${shown.join('\n')}${note}` };
  }

  /** Lists files with `rg --files` (gitignore-aware, hidden config folders included) and applies the same glob semantics as the JS walker. */
  private async globWithRipgrep(root: string, pattern: string, signal?: AbortSignal): Promise<string[]> {
    const normalized = pattern.replace(/\\/g, '/');
    const matcher = globToRegExp(normalized.includes('/') ? normalized : `**/${normalized}`);
    // A pattern that names an ignored folder (node_modules/**, dist/**, .vscode/**) searches it explicitly.
    const includeIgnored = /(^|\/)(\.|node_modules|dist|out|build|bin|obj|target|coverage)/.test(normalized);
    const args = ['--files', '--hidden', ...(includeIgnored ? ['--no-ignore', '--glob', '!**/.git/**'] : excludedDirGlobs())];
    const result = await runRipgrep(args, root, signal);
    if (result.code !== 0 && result.code !== 1) throw new Error(result.stderr || `rg exited with ${result.code}`);
    const files = result.stdout.split(/\r?\n/).filter(Boolean)
      .filter((file) => matcher.test(file.replace(/\\/g, '/').replace(/^\.\//, '')))
      .map((file) => path.join(root, file));
    return this.sortByMtime(files);
  }

  private async sortByMtime(files: string[]): Promise<string[]> {
    const stamped = await Promise.all(files.map(async (file) => {
      try {
        return { file, mtime: (await fs.promises.stat(file)).mtimeMs };
      } catch {
        return { file, mtime: 0 };
      }
    }));
    return stamped.sort((left, right) => right.mtime - left.mtime).map((entry) => entry.file);
  }

  async grep(p: Record<string, any>, signal?: AbortSignal): Promise<ToolResult> {
    const pattern = p.pattern;
    if (typeof pattern !== 'string' || !pattern) return { success: false, output: '', error: 'pattern is required.' };
    const caseInsensitive = p.case_insensitive === true || p['-i'] === true;
    const multiline = p.multiline === true;
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, `${caseInsensitive ? 'i' : ''}${multiline ? 'gms' : ''}`);
    } catch (error: any) {
      return { success: false, output: '', error: `Invalid regular expression: ${error.message}` };
    }
    const options: GrepOptions = {
      pattern,
      regex,
      caseInsensitive,
      multiline,
      mode: ['content', 'count'].includes(p.output_mode) ? p.output_mode : 'files_with_matches',
      showLineNumbers: (p.line_numbers ?? p['-n']) !== false,
      after: Number(p.context_after ?? p['-A']) || Number(p.context ?? p['-C']) || 0,
      before: Number(p.context_before ?? p['-B']) || Number(p.context ?? p['-C']) || 0,
      glob: typeof p.glob === 'string' && p.glob.trim() ? p.glob.trim().replace(/\\/g, '/') : undefined,
      extensions: typeof p.type === 'string' && p.type.trim() ? (TYPE_EXTENSIONS[p.type.trim().toLowerCase().replace(/^\./, '')] || [`.${p.type.trim().toLowerCase().replace(/^\./, '')}`]) : undefined
    };
    const headLimit = Number(p.head_limit) > 0 ? Number(p.head_limit) : GREP_DEFAULT_HEAD_LIMIT;
    const skip = Number(p.offset) > 0 ? Number(p.offset) : 0;

    const target = p.path && p.path !== 'undefined' ? this.resolve(p.path, true) : this.root;
    if (!fs.existsSync(target)) return { success: false, output: '', error: `Path does not exist: ${p.path}` };

    let found: GrepFindings | undefined;
    if (getRipgrepPath()) {
      try {
        found = await this.grepWithRipgrep(target, options, signal);
      } catch (error: any) {
        if (signal?.aborted) throw error;
        found = undefined;
      }
    }
    found ??= this.grepWithJs(target, options);

    const { results, totalMatches, fileCount } = found;
    if (results.length === 0) return { success: true, output: options.mode === 'files_with_matches' ? 'No files found' : 'No matches found' };
    const page = results.slice(skip, skip + headLimit);
    const header = options.mode === 'files_with_matches' ? `Found ${results.length} file${results.length === 1 ? '' : 's'}\n` : options.mode === 'count'
      ? `Found ${totalMatches} matches across ${fileCount} files\n`
      : '';
    const more = skip + headLimit < results.length ? `\n(Showing ${skip + 1}-${skip + page.length} of ${results.length}. Use offset=${skip + headLimit} for more, or narrow the search.)` : '';
    return { success: true, output: capOutput(`${header}${page.join('\n')}${more}`) };
  }

  /**
   * Runs the search with ripgrep. Returns undefined when rg cannot compile the pattern (JavaScript-only syntax
   * such as look-around), so the caller falls back to the JS engine.
   */
  private async grepWithRipgrep(target: string, o: GrepOptions, signal?: AbortSignal): Promise<GrepFindings | undefined> {
    const isFile = fs.statSync(target).isFile();
    const cwd = isFile ? path.dirname(target) : target;
    const args = ['--hidden', '--color', 'never', '--null', '--with-filename', '--no-heading', '--max-columns', String(READ_MAX_LINE_CHARS), '--max-columns-preview', '--max-filesize', '2M'];
    if (!isFile) args.push(...excludedDirGlobs());
    if (o.caseInsensitive) args.push('--ignore-case');
    if (o.multiline) args.push('--multiline', '--multiline-dotall');
    if (o.glob) args.push('--glob', o.glob);
    if (o.extensions) {
      for (const extension of o.extensions) args.push('--type-add', `arzeno:*${extension}`);
      args.push('--type', 'arzeno');
    }
    if (o.mode === 'files_with_matches') args.push('--files-with-matches');
    else if (o.mode === 'count') args.push('--count');
    else {
      args.push(o.showLineNumbers ? '--line-number' : '--no-line-number');
      if (o.after > 0) args.push('--after-context', String(o.after));
      if (o.before > 0) args.push('--before-context', String(o.before));
    }
    args.push('--regexp', o.pattern);
    if (isFile) args.push('--', path.basename(target));
    const result = await runRipgrep(args, cwd, signal);
    if (isRegexSyntaxError(result)) return undefined;
    if (result.code !== 0 && result.code !== 1 && !result.stdout) throw new Error(result.stderr || `rg exited with ${result.code}`);

    const toRelative = (file: string) => this.relative(path.join(cwd, file.replace(/^\.[\\/]/, '')));
    if (o.mode === 'files_with_matches') {
      // With --null, rg terminates each listed path with NUL instead of a newline.
      const listed = result.stdout.split(/\0|\r?\n/).filter((line) => line.length > 0);
      const files = await this.sortByMtime(listed.map((line) => path.join(cwd, line.replace(/^\.[\\/]/, ''))));
      return { results: files.map((file) => this.relative(file)), totalMatches: files.length, fileCount: files.length };
    }
    const lines = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    if (o.mode === 'count') {
      let total = 0;
      const results = lines.map((line) => {
        const [file, count] = line.split('\0');
        total += Number(count) || 0;
        return `${toRelative(file)}:${count}`;
      });
      return { results, totalMatches: total, fileCount: results.length };
    }
    const files = new Set<string>();
    const results = lines.map((line) => {
      if (line === '--') return line;
      const separator = line.indexOf('\0');
      if (separator < 0) return line;
      const file = toRelative(line.slice(0, separator));
      files.add(file);
      const rest = line.slice(separator + 1);
      // rg marks context lines as "12-text" and matches as "12:text"; keep that marker after the path too.
      const isContext = o.showLineNumbers && /^\d+-/.test(rest);
      return `${file}${isContext ? '-' : ':'}${rest}`;
    });
    if (result.truncated) results.push('(Output truncated: the search produced too much output. Narrow the pattern or path.)');
    return { results, totalMatches: results.length, fileCount: files.size };
  }

  /** Pure JavaScript fallback (no ripgrep, or a pattern rg cannot compile). */
  private grepWithJs(target: string, o: GrepOptions): GrepFindings {
    const { regex, mode, multiline, showLineNumbers, before, after } = o;
    const isFile = fs.statSync(target).isFile();
    const baseRoot = isFile ? path.dirname(target) : target;
    let files = isFile ? [target] : walkFiles(target);
    if (o.glob) {
      const matcher = globToRegExp(o.glob.includes('/') ? o.glob : `**/${o.glob}`);
      files = files.filter((file) => matcher.test(path.relative(baseRoot, file).replace(/\\/g, '/')));
    }
    if (o.extensions) {
      const extensions = o.extensions;
      files = files.filter((file) => extensions.includes(path.extname(file).toLowerCase()));
    }

    const entries: string[] = [];
    const matchedFiles: Array<{ file: string; count: number; mtime: number }> = [];
    for (const file of files) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (stat.size > GREP_MAX_FILE_BYTES) continue;
      let buffer: Buffer;
      try {
        buffer = fs.readFileSync(file);
      } catch {
        continue;
      }
      if (buffer.subarray(0, 8000).includes(0)) continue;
      const content = buffer.toString('utf8');
      const relative = this.relative(file);
      if (multiline) {
        const matches = [...content.matchAll(regex)];
        if (matches.length === 0) continue;
        matchedFiles.push({ file: relative, count: matches.length, mtime: stat.mtimeMs });
        if (mode === 'content') {
          for (const match of matches) {
            const lineNumber = content.slice(0, match.index).split('\n').length;
            entries.push(`${relative}:${showLineNumbers ? `${lineNumber}:` : ''}${match[0].replace(/\r/g, '')}`);
          }
        }
        continue;
      }
      const lines = content.split(/\r?\n/);
      const hits: number[] = [];
      for (let index = 0; index < lines.length; index++) if (regex.test(lines[index])) hits.push(index);
      if (hits.length === 0) continue;
      matchedFiles.push({ file: relative, count: hits.length, mtime: stat.mtimeMs });
      if (mode !== 'content') continue;
      if (before === 0 && after === 0) {
        for (const index of hits) entries.push(`${relative}:${showLineNumbers ? `${index + 1}:` : ''}${lines[index]}`);
        continue;
      }
      const hitSet = new Set(hits);
      let lastPrinted = -2;
      for (const index of hits) {
        const from = Math.max(0, index - before);
        const to = Math.min(lines.length - 1, index + after);
        if (lastPrinted >= 0 && from > lastPrinted + 1) entries.push('--');
        for (let line = Math.max(from, lastPrinted + 1); line <= to; line++) {
          const separator = hitSet.has(line) ? ':' : '-';
          entries.push(`${relative}${separator}${showLineNumbers ? `${line + 1}${separator}` : ''}${lines[line]}`);
        }
        lastPrinted = Math.max(lastPrinted, to);
      }
    }

    const totalMatches = matchedFiles.reduce((sum, entry) => sum + entry.count, 0);
    if (mode === 'files_with_matches') {
      return { results: matchedFiles.sort((left, right) => right.mtime - left.mtime).map((entry) => entry.file), totalMatches, fileCount: matchedFiles.length };
    }
    if (mode === 'count') return { results: matchedFiles.map((entry) => `${entry.file}:${entry.count}`), totalMatches, fileCount: matchedFiles.length };
    return { results: entries.map((line) => line.length > READ_MAX_LINE_CHARS ? `${line.slice(0, READ_MAX_LINE_CHARS)}...` : line), totalMatches, fileCount: matchedFiles.length };
  }

  listDirectory(dirPath: string): ToolResult {
    const absolutePath = this.resolve(dirPath, true);
    if (!fs.existsSync(absolutePath)) return { success: false, output: '', error: `Directory does not exist: ${dirPath}` };
    if (!fs.statSync(absolutePath).isDirectory()) return { success: false, output: '', error: `${dirPath} is a file. Use read_file instead.` };
    const entries = fs.readdirSync(absolutePath, { withFileTypes: true })
      .filter((entry) => entry.name !== '.git')
      .sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory()) || left.name.localeCompare(right.name));
    const shown = entries.slice(0, 500).map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name);
    const more = entries.length > 500 ? `\n(${entries.length - 500} more entries not shown)` : '';
    return { success: true, output: `${this.relative(absolutePath)}/\n${shown.map((name) => `  ${name}`).join('\n') || '  (empty)'}${more}` };
  }

  // ===== Shell =====

  private async runTerminal(p: Record<string, any>, signal?: AbortSignal): Promise<ToolResult> {
    const command = typeof p.command === 'string' ? p.command.trim() : '';
    if (!command) return { success: false, output: '', error: 'command is required.' };
    const assessment = assessCommand(command);
    if (assessment.critical && !this.takeCriticalApproval(command)) return { success: false, output: '', error: `Command refused for safety, the user has not approved it: ${assessment.reason}` };
    const cwd = this.resolve(typeof p.cwd === 'string' && p.cwd.trim() ? p.cwd : '.');
    const unavailable = sandboxUnavailableReason();
    if (unavailable) return { success: false, output: '', error: unavailable };
    if (p.run_in_background === true) {
      const shell = this.backgroundShells.start(command, cwd, this.options.shellOwner);
      return { success: true, output: `Command running in background with ID: ${shell.id}. Use shell_output to read its output and kill_shell to stop it.` };
    }
    const timeoutMs = Number(p.timeout_ms) > 0 ? Number(p.timeout_ms) : Number(p.timeout_seconds) > 0 ? Number(p.timeout_seconds) * 1000 : DEFAULT_SHELL_TIMEOUT_MS;
    // The whole output is kept (up to a limit): the agent saves a long one to a file instead of cutting its middle.
    const result = await runShell(command, cwd, timeoutMs, signal, 400000);
    const body = result.output.trim() || '(no output)';
    if (result.interrupted) return { success: false, output: body, error: `${body}\n[Command interrupted by the user]` };
    if (result.timedOut) return { success: false, output: body, error: `${body}\n[Command timed out after ${Math.round(timeoutMs / 1000)}s. For long-running processes use run_in_background.]` };
    if (result.exitCode !== 0) return { success: false, output: body, error: `${body}\n[Exit code: ${result.exitCode ?? 'unknown'}]` };
    return { success: true, output: body };
  }

  // ===== apply_patch =====

  applyPatch(patchText: unknown): ToolResult {
    if (typeof patchText !== 'string' || !patchText.trim()) return { success: false, output: '', error: 'patch is required.' };
    let operations;
    try { operations = parsePatch(patchText); } catch (error: any) { return { success: false, output: '', error: `Invalid patch: ${error.message}` }; }
    // Everything is computed in memory first: one part that does not match leaves every file untouched.
    interface Planned { absolute: string; relative: string; before: string; after: string | undefined; created: boolean; moveFrom?: string }
    const planned: Planned[] = [];
    const finalState = new Map<string, string | undefined>();
    const current = (absolute: string): string | undefined => {
      if (finalState.has(absolute)) return finalState.get(absolute);
      return fs.existsSync(absolute) && fs.statSync(absolute).isFile() ? this.readForChange(absolute) : undefined;
    };
    try {
      for (const operation of operations) {
        const absolute = this.resolve(operation.path);
        this.assertWritable(absolute);
        const relative = this.relative(absolute);
        if (operation.kind === 'add') {
          if (current(absolute) !== undefined) throw new Error(`${relative} already exists; use Update File.`);
          planned.push({ absolute, relative, before: '', after: operation.content, created: true });
          finalState.set(absolute, operation.content);
        } else if (operation.kind === 'delete') {
          const before = current(absolute);
          if (before === undefined) throw new Error(`${relative} does not exist, so it cannot be deleted.`);
          planned.push({ absolute, relative, before, after: undefined, created: false });
          finalState.set(absolute, undefined);
        } else {
          const before = current(absolute);
          if (before === undefined) throw new Error(`${relative} does not exist; use Add File.`);
          if (!finalState.has(absolute)) {
            const staleness = this.checkFreshRead(absolute);
            if (staleness) throw new Error(`${relative}: ${staleness}`);
          }
          const after = applyChunks(before, operation.chunks, relative);
          const target = operation.moveTo ? this.resolve(operation.moveTo) : absolute;
          // "Move to" the path it already has is a plain update: moving would delete the file just written.
          if (target !== absolute) {
            this.assertWritable(target);
            if (current(target) !== undefined) throw new Error(`${this.relative(target)} already exists; it cannot be the target of a move.`);
            planned.push({ absolute: target, relative: this.relative(target), before: '', after, created: true, moveFrom: absolute });
            planned.push({ absolute, relative, before, after: undefined, created: false });
            finalState.set(target, after);
            finalState.set(absolute, undefined);
          } else {
            planned.push({ absolute, relative, before, after, created: false });
            finalState.set(absolute, after);
          }
        }
      }
    } catch (error: any) {
      return { success: false, output: '', error: `${error.message}\nNothing was changed.` };
    }
    const changes: FileChange[] = [];
    const lines: string[] = [];
    for (const item of planned) {
      if (item.after === undefined) {
        fs.unlinkSync(item.absolute);
        this.readState.delete(item.absolute);
        changes.push({ filePath: item.relative, oldContent: item.before, newContent: '', created: false });
        lines.push(planned.some((other) => other.moveFrom === item.absolute) ? '' : `Deleted ${item.relative}`);
      } else {
        const firstNewFolder = fs.mkdirSync(path.dirname(item.absolute), { recursive: true });
        fs.writeFileSync(item.absolute, item.after, 'utf8');
        if (item.created) claimForAgent(item.absolute, firstNewFolder);
        this.rememberRead(item.absolute);
        changes.push({ filePath: item.relative, oldContent: item.before, newContent: item.after, created: item.created });
        lines.push(item.moveFrom ? `Moved ${this.relative(item.moveFrom)} to ${item.relative}` : `${item.created ? 'Created' : 'Updated'} ${item.relative}`);
      }
    }
    const summary = lines.filter(Boolean).join('\n');
    return { success: true, output: `Patch applied:\n${summary}`, filePath: changes[0]?.filePath, change: changes[0], changes };
  }

  // ===== Web search =====

  private async webSearch(query: unknown, signal?: AbortSignal): Promise<ToolResult> {
    if (typeof query !== 'string' || !query.trim()) return { success: false, output: '', error: 'query is required.' };
    try {
      return { success: true, output: await searchWeb(query.trim(), this.settings?.webSearch, signal) };
    } catch (error: any) {
      const detail = error?.response?.status ? `HTTP ${error.response.status}` : error?.message || String(error);
      return { success: false, output: '', error: `Search failed: ${detail}. A SearXNG, Brave or Tavily search can be set in settings.json (webSearch); meanwhile use web_fetch on a page you know.` };
    }
  }

  // ===== Persistent terminals =====

  private async terminal(p: Record<string, any>, signal?: AbortSignal): Promise<ToolResult> {
    const action = String(p.action || '');
    const id = String(p.id || '');
    const unavailable = ['open', 'send'].includes(action) ? sandboxUnavailableReason() : undefined;
    if (unavailable) return { success: false, output: '', error: unavailable };
    switch (action) {
      case 'open': {
        const cwd = this.resolve(typeof p.cwd === 'string' && p.cwd.trim() ? p.cwd : '.');
        const terminal = this.terminals.open(cwd, this.options.shellOwner);
        return { success: true, output: `Opened ${terminal.id} in ${this.relative(cwd)}. Use terminal with action "send" and this id.` };
      }
      case 'send': {
        const input = typeof p.input === 'string' ? p.input : '';
        if (!id || !input) return { success: false, output: '', error: 'id and input are required.' };
        const assessment = assessCommand(input);
        if (assessment.critical && !this.takeCriticalApproval(input.trim())) return { success: false, output: '', error: `Command refused for safety, the user has not approved it: ${assessment.reason}` };
        return { success: true, output: await this.terminals.send(id, input, Number(p.wait_ms) > 0 ? Number(p.wait_ms) : 1500, signal) };
      }
      case 'read':
        return { success: true, output: this.terminals.read(id) };
      case 'list':
        return { success: true, output: this.terminals.list() };
      case 'close':
        return { success: true, output: this.terminals.close(id) };
      default:
        return { success: false, output: '', error: 'action must be open, send, read, list or close.' };
    }
  }

  // ===== Worktrees =====

  private worktree(p: Record<string, any>): ToolResult {
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    try {
      switch (p.action) {
        case 'create': return { success: true, output: createWorktree(this.root, name, typeof p.base === 'string' && p.base.trim() ? p.base.trim() : undefined) };
        case 'list': return { success: true, output: listWorktrees(this.root) };
        case 'remove': return { success: true, output: removeWorktree(this.root, name, p.force === true) };
        default: return { success: false, output: '', error: 'action must be create, list or remove.' };
      }
    } catch (error: any) {
      const detail = String(error?.stderr || error?.message || error).trim();
      return { success: false, output: '', error: detail };
    }
  }

  // ===== Language servers =====

  private async lsp(p: Record<string, any>): Promise<ToolResult> {
    const action = String(p.action || '');
    const filePath = this.pathParam(p);
    const absolute = this.resolve(filePath, true);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return { success: false, output: '', error: `File does not exist: ${filePath}` };
    const found = serverForFile(absolute, this.settings?.lspServers);
    if (!found) return { success: false, output: '', error: `No language server is set up for ${path.extname(absolute) || 'this file type'} files. Install one (for example typescript-language-server, pyright, gopls, rust-analyzer) or add it to lspServers in settings.json. Use grep meanwhile.` };
    let client = this.lspClients.get(found.name);
    if (!client || client.exited) {
      client = new LspClient(found.config, this.root);
      this.lspClients.set(found.name, client);
    }
    try {
      const uri = await client.open(absolute);
      const position = { line: Math.max(0, Number(p.line || 1) - 1), character: Math.max(0, Number(p.character || 1) - 1) };
      const textDocument = { uri };
      switch (action) {
        case 'definition':
        case 'references':
        case 'hover': {
          if (!p.line) return { success: false, output: '', error: 'line and character are required.' };
          if (action === 'hover') {
            const text = hoverText(await client.request('textDocument/hover', { textDocument, position }));
            return { success: true, output: text || 'No information at that position.' };
          }
          const result = await client.request(action === 'definition' ? 'textDocument/definition' : 'textDocument/references', action === 'definition' ? { textDocument, position } : { textDocument, position, context: { includeDeclaration: true } });
          const list = (Array.isArray(result) ? result : result ? [result] : []).map((item: any) => locationText(this.root, item)).filter(Boolean);
          return { success: true, output: list.length ? list.slice(0, 100).join('\n') : `No ${action} found at that position.` };
        }
        case 'symbols': {
          const lines = symbolLines(this.root, await client.request('textDocument/documentSymbol', { textDocument }));
          return { success: true, output: lines.length ? lines.slice(0, 300).join('\n') : 'No symbols.' };
        }
        case 'workspace_symbols': {
          const lines = symbolLines(this.root, await client.request('workspace/symbol', { query: String(p.query || '') }));
          return { success: true, output: lines.length ? lines.slice(0, 100).join('\n') : 'No symbols match.' };
        }
        case 'diagnostics': {
          // Servers publish diagnostics a moment after the file is opened, often an empty syntax-only set first
          // and the type errors later: wait until something is reported, or nothing new has arrived for a while.
          const started = Date.now();
          while (Date.now() - started < 10000) {
            const key = LspClient.key(uri);
            const count = client.diagnostics.get(key)?.length ?? 0;
            const last = client.diagnosticsAt.get(key);
            if (count > 0 && last && Date.now() - last > 400) break;
            if (count === 0 && last && Date.now() - last > 2500) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          const lines = diagnosticLines(client.diagnostics.get(LspClient.key(uri)) || []);
          return { success: true, output: lines.length ? lines.join('\n') : 'No errors or warnings reported.' };
        }
        default:
          return { success: false, output: '', error: 'action must be definition, references, hover, symbols, workspace_symbols or diagnostics.' };
      }
    } catch (error: any) {
      return { success: false, output: '', error: `The language server (${found.config.command}) failed: ${error?.message || error}. Use grep instead.` };
    }
  }

  // ===== Goal and schedule =====

  private goalTool(p: Record<string, any>): ToolResult {
    switch (p.action) {
      case 'set': {
        const objective = typeof p.objective === 'string' ? p.objective.trim() : '';
        if (!objective) return { success: false, output: '', error: 'objective is required.' };
        this.goal = { objective, status: 'active' };
        return { success: true, output: `Goal set: ${objective}\nKeep working until it is met and verified, then call goal with action "complete". If you need something only the user can give, call it with "blocked".` };
      }
      case 'get':
        return { success: true, output: this.goal ? `Goal (${this.goal.status}): ${this.goal.objective}${this.goal.note ? `\nNote: ${this.goal.note}` : ''}` : 'No goal is set.' };
      case 'complete':
      case 'blocked':
      case 'pause': {
        if (!this.goal) return { success: false, output: '', error: 'No goal is set.' };
        if (p.action === 'complete' && !(typeof p.reason === 'string' && p.reason.trim())) {
          return { success: false, output: '', error: 'reason is required to complete a goal: state what you ran or checked (a test, build, command output) and what it showed. If you have not verified it yet, verify first.' };
        }
        this.goal = { ...this.goal, status: p.action === 'complete' ? 'complete' : p.action === 'blocked' ? 'blocked' : 'paused', note: typeof p.reason === 'string' ? p.reason : undefined };
        return { success: true, output: `Goal marked ${this.goal.status}.` };
      }
      default:
        return { success: false, output: '', error: 'action must be set, get, complete, blocked or pause.' };
    }
  }

  private scheduleTool(p: Record<string, any>): ToolResult {
    const store = new ScheduleStore(workspaceIdFor(this.root));
    try {
      switch (p.action) {
        case 'create': {
          const item = store.create({ prompt: String(p.prompt || ''), at: typeof p.at === 'string' ? p.at : undefined, everyMinutes: Number(p.every_minutes) > 0 ? Number(p.every_minutes) : undefined, dailyAt: typeof p.daily_at === 'string' ? p.daily_at : undefined });
          return { success: true, output: `Scheduled: ${describeSchedule(item)}\nIt runs only while Arzeno is open on this project.` };
        }
        case 'list': {
          const items = store.list();
          return { success: true, output: items.length ? items.map(describeSchedule).join('\n') : 'Nothing is scheduled.' };
        }
        case 'delete':
          return store.delete(String(p.id || '')) ? { success: true, output: `Deleted schedule ${p.id}.` } : { success: false, output: '', error: `No schedule with id ${p.id}.` };
        default:
          return { success: false, output: '', error: 'action must be create, list or delete.' };
      }
    } catch (error: any) {
      return { success: false, output: '', error: error?.message || String(error) };
    }
  }

  // ===== Session tools =====

  private todoWrite(todos: unknown): ToolResult {
    if (!Array.isArray(todos)) return { success: false, output: '', error: 'todos must be an array.' };
    const normalized: TodoItem[] = [];
    for (const [index, raw] of todos.entries()) {
      const content = typeof raw?.content === 'string' ? raw.content.trim() : '';
      const status = raw?.status;
      if (!content) return { success: false, output: '', error: `Todo ${index + 1} is missing content.` };
      if (!['pending', 'in_progress', 'completed'].includes(status)) return { success: false, output: '', error: `Todo ${index + 1} has invalid status "${status}". Use pending, in_progress, or completed.` };
      normalized.push({ content, status, activeForm: typeof raw?.activeForm === 'string' ? raw.activeForm : undefined });
    }
    const inProgress = normalized.filter((todo) => todo.status === 'in_progress').length;
    this.todos = normalized;
    const warning = inProgress > 1 ? '\nNote: keep exactly one task in_progress at a time.' : '';
    return { success: true, output: `Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable.${warning}` };
  }

  private async webFetch(url: unknown, prompt: unknown, signal?: AbortSignal): Promise<ToolResult> {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) return { success: false, output: '', error: 'url must be a fully-formed http(s) URL.' };
    const trimmed = url.trim();
    let hostname: string;
    try {
      hostname = new URL(trimmed).hostname.toLowerCase();
    } catch {
      return { success: false, output: '', error: 'url must be a fully-formed http(s) URL.' };
    }
    if (SSRF_BLOCKED_HOSTS.has(hostname) || SSRF_BLOCKED_IP_PREFIXES.some((prefix) => hostname.startsWith(prefix))) {
      return { success: false, output: '', error: `fetching ${hostname} is not allowed (SSRF protection).` };
    }
    const response = await axios.get(trimmed, {
      timeout: 30000,
      maxContentLength: 5 * 1024 * 1024,
      responseType: 'text',
      transformResponse: (data) => data,
      signal,
      headers: { 'User-Agent': 'Arzeno/1.0 (+web_fetch)', Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5' },
      validateStatus: () => true
    });
    const finalUrl = response.request?.res?.responseUrl || url;
    if (response.status >= 400) return { success: false, output: '', error: `HTTP ${response.status} fetching ${finalUrl}` };
    const contentType = String(response.headers?.['content-type'] || '');
    const raw = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
    const text = /html/i.test(contentType) || /^\s*</.test(raw) ? htmlToText(raw) : raw;
    let body = text;
    if (typeof prompt === 'string' && prompt.trim() && text.length > 12000 && this.options.summarize) {
      body = await this.options.summarize(text.slice(0, 200000), prompt.trim(), signal);
    }
    const redirectNote = finalUrl !== url ? `(Redirected to ${finalUrl})\n` : '';
    return { success: true, output: `${redirectNote}${capOutput(body, WEB_FETCH_MAX_CHARS)}` };
  }
}

/** The text of UTF-8 bytes, or undefined when they are not UTF-8 (they would not come back the same). */
function decodeUtf8(data: Buffer): string | undefined {
  const text = data.toString('utf8');
  return Buffer.from(text, 'utf8').equals(data) ? text : undefined;
}

/** Applies exact-string edits in order (all or nothing). Shared by editFile and previewChange. */
export function applyEdits(original: string, edits: Array<Record<string, any>>): { updated: string; firstChangeIndex: number; notes: string[] } | { error: string } {
  const notes: string[] = [];
  const usesCrlf = original.includes('\r\n');
  let updated = original;
  let firstChangeIndex = -1;
  for (let index = 0; index < edits.length; index++) {
    const edit = edits[index] || {};
    let oldString = edit.old_string ?? edit.oldString;
    let newString = edit.new_string ?? edit.newString;
    const label = edits.length > 1 ? ` (edit ${index + 1} of ${edits.length})` : '';
    if (typeof oldString !== 'string' || typeof newString !== 'string') return { error: `old_string and new_string must be strings${label}.` };
    if (oldString === newString) return { error: `No changes to make: old_string and new_string are exactly the same${label}.` };
    if (oldString === '') return { error: `old_string cannot be empty for an existing file${label}. Use write_file to replace the whole file.` };
    if (usesCrlf && !oldString.includes('\r\n') && oldString.includes('\n') && !updated.includes(oldString)) {
      oldString = oldString.replace(/\n/g, '\r\n');
    }
    // Keep a CRLF file CRLF even when a single-line old_string is replaced by several lines.
    if (usesCrlf && newString.includes('\n')) newString = newString.replace(/\r?\n/g, '\r\n');
    const occurrences = countOccurrences(updated, oldString);
    if (occurrences === 0) {
      const fuzzy = edit.replace_all === true ? undefined : findFuzzyMatch(updated, oldString, newString);
      if (!fuzzy) {
        return { error: `String to replace not found in file${label}. old_string must match exactly, including whitespace and indentation, and must not include read_file line-number prefixes. Re-read the relevant range if unsure. No changes were written.${closestLines(updated, oldString)}` };
      }
      if (firstChangeIndex < 0 || fuzzy.start < firstChangeIndex) firstChangeIndex = fuzzy.start;
      updated = `${updated.slice(0, fuzzy.start)}${fuzzy.replacement}${updated.slice(fuzzy.end)}`;
      notes.push(fuzzy.note);
      continue;
    }
    if (occurrences > 1 && edit.replace_all !== true) {
      return { error: `Found ${occurrences} matches of the string to replace${label}, but replace_all is false. Add more surrounding context to make old_string unique, or set replace_all: true. No changes were written.` };
    }
    const position = updated.indexOf(oldString);
    if (firstChangeIndex < 0 || position < firstChangeIndex) firstChangeIndex = position;
    updated = edit.replace_all === true ? updated.split(oldString).join(newString) : `${updated.slice(0, position)}${newString}${updated.slice(position + oldString.length)}`;
  }
  return { updated, firstChangeIndex, notes };
}

/** A warning when an edit leaves a JSON file unreadable. Files that did not parse before (comments) are left alone. */
function syntaxWarning(filePath: string, before: string, after: string, separator = ''): string {
  if (path.extname(filePath).toLowerCase() !== '.json' || !/[}\]]\s*$/.test(after)) return '';
  const parse = (text: string) => JSON.parse(text.replace(/^\uFEFF/, ''));
  try { if (before.trim()) parse(before); } catch { return ''; }
  try { parse(after); return ''; } catch (error: any) {
    const warning = `Warning: the file is no longer valid JSON (${error.message}). Fix it now.`;
    return separator ? `${separator}${warning}` : `${warning}\n`;
  }
}

const TEMP_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Real location of a path that may not exist yet: its deepest existing ancestor resolved on disk, plus the rest. */
function realPathOf(resolved: string): string | undefined {
  let existing = resolved;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  try {
    return path.join(fs.realpathSync.native(existing), path.relative(existing, resolved));
  } catch {
    return undefined;
  }
}

/** Removes scratch files older than 24 hours (best effort). */
function cleanupTemporaryFiles(): void {
  const TEMP_ROOT = agentTempRoot();
  if (!fs.existsSync(TEMP_ROOT)) return;
  const cutoff = Date.now() - TEMP_RETENTION_MS;
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
        if (fs.readdirSync(entryPath).length === 0) fs.rmdirSync(entryPath);
      } else if (fs.statSync(entryPath).mtimeMs < cutoff) {
        fs.unlinkSync(entryPath);
      }
    }
  };
  try { walk(TEMP_ROOT); } catch { /* best effort */ }
}

export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/** Appends a part to a file, starting it on a new line when the file does not end with one. */
export function appendText(existing: string, part: string): string {
  if (!existing) return part;
  return existing.endsWith('\n') || part.startsWith('\n') ? existing + part : `${existing}\n${part}`;
}

/** How many lines a file has, not counting the empty one after a final newline. */
function lineTotal(content: string): number {
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

/**
 * Whether the file already ends with this part (whitespace at the ends ignored), so adding it would repeat it.
 * Only a part of a few lines counts: a short one, such as a closing brace, can rightly be added again.
 */
function endsWithPart(existing: string, part: string): boolean {
  const tail = part.trim();
  return tail.length >= 80 && tail.split(/\r?\n/).length >= 3 && existing.trimEnd().endsWith(tail);
}

/** The first line that is not blank, trimmed. */
function firstLine(content: string): string {
  return content.split(/\r?\n/).find((line) => line.trim())?.trim() || '';
}

/** First lines that open a whole file, never the middle of one (they must start at column 0). */
const WHOLE_FILE_STARTS: RegExp[] = [
  /^<!doctype\b/i, /^<html\b/i, /^<\?xml\b/i, /^<svg\b/i,
  /^#!/, /^#include\b/, /^#pragma once\b/, /^@echo off\b/i,
  /^import\s+[\w*{'"]/, /^from\s+[\w.]+\s+import\b/,
  /^package\s+[\w.]+;?$/, /^using\s+[\w.]+;$/,
  /^['"]use strict['"];?$/, /^\/\/\/\s*<reference\b/,
  /^(?:const|let|var)\s+[\w{},\s]+=\s*require\(/
];

/**
 * Whether content opens like a whole file rather than like a later part of one: an import, a doctype, a
 * shebang, `{`/`[` at the top of a JSON file, a `# Title` at the top of a Markdown file…
 */
export function startsLikeWholeFile(content: string, filePath = ''): boolean {
  const first = content.split(/\r?\n/).find((line) => line.trim())?.trimEnd() || '';
  if (!first) return false;
  if (WHOLE_FILE_STARTS.some((pattern) => pattern.test(first))) return true;
  if (/\.jsonc?$/i.test(filePath)) return /^[{[]/.test(first);
  if (/\.(md|markdown)$/i.test(filePath)) return /^# /.test(first) || first === '---';
  if (/\.ya?ml$/i.test(filePath)) return first === '---';
  return false;
}

/**
 * Whether a file looks cut off: an HTML page without </html>, or more brackets opened than closed. Rough (it
 * also counts brackets in strings and comments), but enough to tell a stopped part from a finished file.
 */
export function looksUnfinished(content: string, filePath = ''): boolean {
  if (/\.html?$/i.test(filePath)) return !/<\/html>/i.test(content);
  const count = (char: string) => content.split(char).length - 1;
  return count('{') > count('}') || count('(') > count(')') || count('[') > count(']');
}

/** The last lines of a file, numbered like cat -n. */
export function lastLines(content: string, count: number): string {
  const lines = content.replace(/\r?\n$/, '').split(/\r?\n/);
  const start = Math.max(0, lines.length - count);
  return lines.slice(start).map((line, index) => `${String(start + index + 1).padStart(6)}\t${line}`).join('\n');
}

function snippetAround(content: string, characterIndex: number, contextLines = 4): string {
  const lines = content.split(/\r?\n/);
  const changedLine = Math.max(0, content.slice(0, Math.max(0, characterIndex)).split(/\r?\n/).length - 1);
  const from = Math.max(0, changedLine - contextLines);
  const to = Math.min(lines.length - 1, changedLine + contextLines + 4);
  const out: string[] = [];
  for (let index = from; index <= to; index++) out.push(`${String(index + 1).padStart(6)}\t${lines[index]}`);
  return out.join('\n');
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<h([1-6])[^>]*>/gi, (_m, level) => `\n\n${'#'.repeat(Number(level))} `)
    .replace(/<\/(h[1-6]|p|div|section|article|header|footer|tr|table|ul|ol|pre|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => `${label.replace(/<[^>]+>/g, '').trim()} (${href})`)
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}
