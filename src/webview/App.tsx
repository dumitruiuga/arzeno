import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { SettingsPanel } from './SettingsPanel';
import { ReasoningPicker } from './ReasoningPicker';
import { DiffViewer } from './DiffViewer';
import { ShellCard, ToolChip, ToolChipTone, copyText } from './ToolChip';
import { diffStats } from './diff';
import { ApprovalCard, ApprovalRequest, DiffBody, PlanCard, QuestionCard, QuestionRequest, diffCounts } from './Prompts';
import {
  BrandMark, IconAlert, IconArrowDown, IconArrowUp, IconBot, IconBranch, IconCheck, IconChecklist, IconChevronDown,
  IconChevronRight, IconCompress, IconCopy, IconDiff, IconExternal, IconEye, IconFile, IconFileMinus, IconFilePlus, IconFolder,
  IconGlobe, IconHistory, IconLayers, IconMaximize, IconMinimize, IconMonitor, IconMoon, IconMore, IconPaperclip, IconPencil, IconPointer,
  IconPlus, IconPuzzle, IconQuestion, IconRefresh, IconSearch, IconSettings, IconShield, IconSparkles, IconStop, IconSun, IconTerminal,
  IconTrash, IconUndo, IconX
} from './Icons';
import { ModeMenu } from './ModeMenu';
import { ConfirmModal, ConfirmRequest } from './ConfirmModal';
import { AppSettings, BackgroundShellInfo, ChatMode, Conversation, CustomAgentInfo, ExtensionMessage, FileChange, GenerationMetrics, InstalledItem, PromptAttachment, ReasoningMode, StoreItem, ToolCallProgress, UpdateInfo, WebviewMessage, WorkspaceFileEntry } from '../types';
import { useI18n, applyThemeToRoot } from './i18n';
import { DesktopInspector, DesktopProject, DesktopSidebar } from './DesktopChrome';
import { BackgroundTasksPanel, FloatingWindow, PopOut, ShellOutput, TaskAgent } from './BackgroundTasks';
import { ConversationSearchData, ConversationSearchPanel, ConversationSearchTab } from './ConversationSearch';
import { conversationToHtml, ExportItem } from './exportHtml';

const LARGE_PASTE_THRESHOLD = 4000;
/** Longest side of an image sent to the model: larger photos cost far more tokens and upload time for no gain. */
const MAX_IMAGE_SIDE = 1600;

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('unreadable file')));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Scales an image down to MAX_IMAGE_SIDE (JPEG); small images and GIFs are kept as they are. */
function shrinkImage(dataUrl: string): Promise<string> {
  if (/^data:image\/gif/i.test(dataUrl)) return Promise.resolve(dataUrl);
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
      if (scale === 1 && dataUrl.length < 1_500_000) { resolve(dataUrl); return; }
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(image.naturalWidth * scale);
      canvas.height = Math.round(image.naturalHeight * scale);
      const context = canvas.getContext('2d');
      if (!context) { resolve(dataUrl); return; }
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.88));
    };
    image.onerror = () => resolve(dataUrl);
    image.src = dataUrl;
  });
}
const FILE_EXTENSIONS = 'ts|tsx|js|jsx|mjs|cjs|json|md|mdx|cs|csproj|sln|py|go|rs|java|kt|swift|rb|php|c|h|cpp|hpp|css|scss|less|html|htm|xml|xaml|yml|yaml|toml|ini|sql|sh|ps1|bat|vue|svelte|txt|env|config|props|razor|cshtml';
const INLINE_PATH = new RegExp(`^((?:[A-Za-z]:[\\\\/])?[\\w@.\\-\\\\/]+\\.(?:${FILE_EXTENSIONS}))(?::(\\d+)(?:-\\d+)?)?$`, 'i');

const isExecutingPlaceholder = (content: string): boolean =>
  /^(?:FILE_PATH: [^\n]+\n)?\s*Executing\.\.\.\s*$/.test(content);
const containsToolMarkup = (content: string): boolean => /<tool_call\b|<function=[^>]+>/i.test(content);
const removeToolMarkup = (content: string): string => content
  .replace(/(?:<tool_call>\s*)?<function=[^>]+>[\s\S]*?<\/function>(?:\s*<\/tool_call>)?/gi, '')
  .replace(/<tool_call>\s*[\s\S]*?\s*<\/tool_call>/gi, '')
  .replace(/<\/?(?:tool_call|function(?:=[^>]+)?|parameter(?:=[^>]+)?)\s*>/gi, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim();
const sanitizeTimelineItem = (item: any): any | undefined => {
  if (item?.type !== 'message' || item.role !== 'agent') return item;
  const content = removeToolMarkup(String(item.content || ''));
  return content ? { ...item, content } : undefined;
};
const extractMarkdownDocument = (content: string): string | undefined => {
  const match = content.trim().match(/^```(?:md|markdown)\s*\n([\s\S]*?)\n```$/i);
  return match?.[1];
};
const baseName = (filePath: string): string => filePath.split(/[\\/]/).filter(Boolean).pop() || filePath;
const folderOf = (filePath: string): string => {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  parts.pop();
  return parts.slice(-3).join('/');
};
const formatTokens = (value: number): string => value >= 1000 ? `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}K` : String(value);
const formatDuration = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s` : `${(ms / 1000).toFixed(seconds < 10 ? 1 : 0)}s`;
};

export interface AppProps {
  onMessage: (msg: WebviewMessage) => void;
  /** Width the chat has when it shares the page (the web app's editor beside it); the window width otherwise. */
  layoutWidth?: number;
}

type TimelineItem =
  | { type: 'message'; role: string; content: string; streaming?: boolean; references?: PromptAttachment[]; metrics?: GenerationMetrics }
  | { type: 'tool'; tool: string; content: string }
  | { type: 'file-change'; change: FileChange; decision?: 'kept' | 'skipped' | 'undone' };

type OpenPath = (filePath: string, line?: number) => void;

const IconButton: React.FC<{ label: string; onClick?: () => void; children: React.ReactNode; className?: string; pressed?: boolean; expanded?: boolean; disabled?: boolean }> = ({ label, onClick, children, className, pressed, expanded, disabled }) => (
  <button type="button" className={`icon-btn${className ? ` ${className}` : ''}`} onClick={onClick} title={label} aria-label={label} aria-pressed={pressed} aria-expanded={expanded} disabled={disabled}>
    {children}
  </button>
);

const CopyButton: React.FC<{ text: string; className?: string }> = ({ text, className }) => {
  const [copied, setCopied] = useState(false);
  const { t } = useI18n();
  return (
    <IconButton className={`${className || ''}${copied ? ' icon-btn-success' : ''}`} label={copied ? t('tool.copied') : t('tool.copy')} onClick={() => void copyText(text, setCopied)}>
      {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
    </IconButton>
  );
};

const MessageActions: React.FC<{ role: string; content: string; onEdit: () => void; onRegenerate: () => void; onFork: () => void; onRewind: () => void; onDelete: () => void }> = ({ role, content, onEdit, onRegenerate, onFork, onRewind, onDelete }) => {
  const { t } = useI18n();
  return <div className="message-actions" aria-label={t('action.messageActions')}>
    <CopyButton text={content} />
    {role === 'user' && <IconButton label={t('action.editMessage')} onClick={onEdit}><IconPencil size={14} /></IconButton>}
    <IconButton label={t('action.regenerate')} onClick={onRegenerate}><IconRefresh size={14} /></IconButton>
    <IconButton label={t('action.forkConversation')} onClick={onFork}><IconBranch size={14} /></IconButton>
    {role === 'user' && <IconButton label={t('action.rewind')} onClick={onRewind}><IconUndo size={14} /></IconButton>}
    <IconButton className="icon-btn-danger" label={t('action.deleteMessage')} onClick={onDelete}><IconTrash size={14} /></IconButton>
  </div>;
};

const MessageMetrics: React.FC<{ metrics?: GenerationMetrics }> = ({ metrics }) => {
  const { t } = useI18n();
  if (!metrics) return null;
  return <div className="message-metrics" aria-label={t('metrics.generatedTokens')}>
    {metrics.promptTokens !== undefined && <span title={metrics.promptTokensEstimated ? `${t('metrics.promptTokens')} (estimated: the server did not report usage)` : t('metrics.promptTokens')}>{metrics.promptTokensEstimated ? '~' : ''}{formatTokens(metrics.promptTokens)} in</span>}
    <span title={t('metrics.generatedTokens')}>{formatTokens(metrics.tokens)} out</span>
    <span title={t('metrics.generationTime')}>{formatDuration(metrics.durationMs)}</span>
    <span title={t('metrics.generationSpeed')}>{metrics.tokensPerSecond.toFixed(1)} tok/s</span>
    {metrics.costUsd !== undefined && <span title={t('metrics.cost')}>${metrics.costUsd.toFixed(4)}</span>}
  </div>;
};

const MessageContent: React.FC<{ content: string; references?: PromptAttachment[]; onOpenReference: (path: string) => void; onOpenPath?: OpenPath; onOpenImage?: (image: PromptAttachment) => void; onOpenText?: (text: PromptAttachment) => void }> = ({ content, references, onOpenReference, onOpenPath, onOpenImage, onOpenText }) => {
  const { t } = useI18n();
  const markdownDocument = extractMarkdownDocument(content);
  const renderedContent = markdownDocument ?? content;
  return <>
    <div className={`message-content${markdownDocument !== undefined ? ' markdown-document' : ''}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre: ({ children }) => <div className="markdown-pre">{children}</div>,
          code: ({ className, children, ...props }) => {
            const value = String(children).replace(/\n$/, '');
            const isBlock = Boolean(className) || value.includes('\n');
            if (!isBlock) {
              const pathMatch = onOpenPath ? value.trim().match(INLINE_PATH) : null;
              if (pathMatch) {
                return <button type="button" className="inline-path" onClick={() => onOpenPath!(pathMatch[1], pathMatch[2] ? Number(pathMatch[2]) : undefined)} title={t('tool.openFile')}>{value}</button>;
              }
              return <code {...props}>{children}</code>;
            }
            return <div className="code-block">
              <div className="code-block-head">
                <span className="code-language">{className?.replace('language-', '') || 'text'}</span>
                <CopyButton text={value} />
              </div>
              <code {...props}>{value}</code>
            </div>;
          },
          a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
          table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>
        }}
      >
        {renderedContent}
      </ReactMarkdown>
    </div>
    {references && references.length > 0 && <div className="message-references" aria-label={t('reference.attachedReferences')}>
      {references.map((reference) => reference.kind === 'image' && reference.content ? (
        <button className="ref-chip ref-image" key={reference.path} onClick={() => onOpenImage?.(reference)} title={`View ${reference.path}`}>
          <img src={reference.content} alt={reference.path} />
        </button>
      ) : reference.kind === 'pasted-text' && reference.content ? (
        <button className="ref-chip" key={reference.path} onClick={() => onOpenText?.(reference)} title={t('reference.viewPastedText')}>
          <IconFile size={13} /><span>{t('reference.pastedText')}</span><small>{Math.round(reference.content.length / 1000)}K</small>
        </button>
      ) : reference.kind === 'element' && reference.content ? (
        <button className="ref-chip" key={reference.path} onClick={() => onOpenText?.(reference)} title={t('reference.viewElement')}>
          <IconPointer size={13} /><span>{reference.path}</span>
        </button>
      ) : <button className="ref-chip" key={reference.path} onClick={() => onOpenReference(reference.path)} title={`Open ${reference.path}`}>
        {reference.kind === 'folder' ? <IconFolder size={13} /> : <IconFile size={13} />}<span>{baseName(reference.path)}</span>
      </button>)}
    </div>}
  </>;
};

const ThinkingContent: React.FC<{ content: string; live: boolean }> = ({ content, live }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  // How long the reasoning is (estimated at ~4 characters a token), so a long one reads as something to open.
  const tokens = Math.ceil(content.length / 4);
  return <div className={`thinking${open ? ' thinking-open' : ''}${live ? ' thinking-live' : ''}`}>
    <button type="button" className="thinking-toggle" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
      <IconSparkles size={13} />
      <span className={live ? 'shimmer-text' : ''}>{t('thinking')}</span>
      <span className="thinking-preview">{content.replace(/\s+/g, ' ').slice(0, 120)}</span>
      {tokens >= 50 && <span className="thinking-size" title={t('thinking.open')}>{t('thinking.tokens', { count: formatTokens(tokens) })}</span>}
      <IconChevronRight size={13} className="thinking-chevron" />
    </button>
    {open && <div className="thinking-body"><MessageContent content={content} onOpenReference={() => undefined} /></div>}
  </div>;
};

const toolMeta = (tool: string, t: (key: string) => string): { label: string; icon: React.ReactNode } => {
  const size = 14;
  if (['read_file', 'read_files', 'get_file_analysis', 'record_file_analysis'].includes(tool)) return { label: t('tool.label.read'), icon: <IconEye size={size} /> };
  if (['write_file', 'write_temp_file', 'create_directory'].includes(tool)) return { label: t('tool.label.write'), icon: <IconFilePlus size={size} /> };
  if (['edit_file', 'multi_replace_string_in_file'].includes(tool)) return { label: t('tool.label.edit'), icon: <IconPencil size={size} /> };
  if (tool === 'delete_file') return { label: t('tool.label.delete'), icon: <IconFileMinus size={size} /> };
  if (['glob', 'list_directory', 'get_project_structure', 'get_file_language'].includes(tool)) return { label: t('tool.label.files'), icon: <IconFolder size={size} /> };
  if (['grep', 'search_code', 'find_symbol_references'].includes(tool)) return { label: t('tool.label.search'), icon: <IconSearch size={size} /> };
  if (['run_terminal', 'run_commands', 'build_project', 'run_tests', 'install_package', 'git_status', 'git_diff', 'shell_output', 'kill_shell'].includes(tool)) return { label: t('tool.label.run'), icon: <IconTerminal size={size} /> };
  if (tool === 'task') return { label: t('tool.label.subagent'), icon: <IconBot size={size} /> };
  if (tool === 'web_fetch') return { label: t('tool.label.fetch'), icon: <IconGlobe size={size} /> };
  if (tool === 'browser') return { label: t('tool.label.browser'), icon: <IconGlobe size={size} /> };
  if (tool === 'ask_user') return { label: t('tool.label.question'), icon: <IconQuestion size={size} /> };
  if (tool === 'todo_write') return { label: t('tool.label.todos'), icon: <IconChecklist size={size} /> };
  if (tool === 'exit_plan_mode') return { label: t('tool.label.plan'), icon: <IconChecklist size={size} /> };
  if (tool.includes('skill')) return { label: t('tool.label.skill'), icon: <IconPuzzle size={size} /> };
  if (tool === 'guidance') return { label: t('tool.label.guidance'), icon: <IconSparkles size={size} /> };
  return { label: tool.replace(/_/g, ' '), icon: <IconLayers size={size} /> };
};

const parseTodos = (content: string): Array<{ status: 'done' | 'active' | 'pending'; text: string }> | undefined => {
  const lines = content.split('\n').map((line) => line.trim()).filter(Boolean);
  const items = lines.map((line) => {
    const match = line.match(/^\[(x|~| )\]\s+(.*)$/i);
    return match ? { status: match[1].toLowerCase() === 'x' ? 'done' as const : match[1] === '~' ? 'active' as const : 'pending' as const, text: match[2] } : undefined;
  });
  return items.length > 0 && items.every(Boolean) ? items as Array<{ status: 'done' | 'active' | 'pending'; text: string }> : undefined;
};

const TodoCard: React.FC<{ items: Array<{ status: 'done' | 'active' | 'pending'; text: string }> }> = ({ items }) => {
  const { t } = useI18n();
  const done = items.filter((item) => item.status === 'done').length;
  return <div className="todo-card">
    <div className="todo-head">
      <IconChecklist size={14} />
      <span>{t('todo.title')}</span>
      <span className="todo-count">{done}/{items.length}</span>
      <span className="todo-bar"><span style={{ width: `${items.length ? (done / items.length) * 100 : 0}%` }} /></span>
    </div>
    <ul className="todo-list">
      {items.map((item, index) => <li className={`todo-item todo-${item.status}`} key={`${index}-${item.text}`}>
        <span className="todo-check">{item.status === 'done' ? <IconCheck size={11} strokeWidth={2.5} /> : null}</span>
        <span className="todo-text">{item.text}</span>
      </li>)}
    </ul>
  </div>;
};

const ToolEntry: React.FC<{ tool: string; content: string; isLatestTodo: boolean; onOpenFile: OpenPath }> = ({ tool, content, isLatestTodo, onOpenFile }) => {
  const { t } = useI18n();
  let body = content;
  const fileMatch = body.match(/^FILE_PATH: ([^\n]+)\n/);
  const filePath = fileMatch?.[1];
  if (fileMatch) body = body.slice(fileMatch[0].length);
  let badge: string | undefined;
  const subAgent = body.match(/^\[sub-agent: ([^\]]+)\]\s*/);
  if (subAgent) { badge = t('tool.label.subagent'); body = body.slice(subAgent[0].length); }
  body = body.replace(/^🧩\s*(?:Skill workflow · )?/u, '').replace(/^Success:\s*/, '');

  const todos = tool === 'todo_write' ? parseTodos(body) : undefined;
  if (todos && isLatestTodo) return <div className="timeline-tool"><TodoCard items={todos} /></div>;

  const isError = /^(?:Error|ERROR)\b/.test(body.trim()) || tool.includes('error');
  const rangeMatch = body.match(/^\s*Lines (\d+)-(\d+) of (\d+)\s*\n/i);
  if (rangeMatch) body = body.slice(rangeMatch[0].length);
  const { label, icon } = toolMeta(tool, t);
  let detail: string;
  let subtitle: string | undefined;
  if (filePath) {
    detail = baseName(filePath);
    subtitle = [folderOf(filePath), rangeMatch ? `${rangeMatch[1]}-${rangeMatch[2]} / ${rangeMatch[3]}` : ''].filter(Boolean).join(' · ') || undefined;
  } else if (body.startsWith('$ ')) {
    // The command (one or more leading "$ " lines) and what it printed: shown together as a shell card.
    const all = body.split('\n');
    let count = 0;
    while (count < all.length && all[count].startsWith('$ ')) count++;
    return <div className="timeline-tool"><ShellCard icon={icon} name={label} command={all.slice(0, count).map((line) => line.slice(2)).join('\n')} output={all.slice(count).join('\n')} isError={isError} /></div>;
  } else if (todos) {
    detail = t('todo.updated', { done: todos.filter((item) => item.status === 'done').length, total: todos.length });
  } else {
    detail = body.split('\n').find((line) => line.trim())?.trim().replace(/^Error:\s*/, '').slice(0, 160) || '';
  }
  const tone: ToolChipTone = isError ? 'error' : 'success';
  return <div className="timeline-tool">
    <ToolChip
      icon={icon}
      name={label}
      detail={detail}
      subtitle={subtitle}
      badge={badge}
      content={body}
      tone={tone}
      lineStart={rangeMatch ? Number(rangeMatch[1]) : undefined}
      onOpenFile={filePath ? () => onOpenFile(filePath) : undefined}
      onOpenPath={onOpenFile}
    />
  </div>;
};

const SUBAGENT_PREFIX = /\[sub-agent: ([^\]]+)\]\s*/;
/** A sub-agent's own text between its tool calls (logged as this pseudo-tool by the agent). */
const SUBAGENT_MESSAGE = 'subagent_message';

/** A sub-agent's progress logs and final report, gathered under one card. */
interface AgentNode {
  kind: 'agent';
  index: number;
  label: string;
  agentType?: string;
  steps: Array<{ tool: string; content: string }>;
  report?: string;
  failed?: boolean;
}
type RenderNode = { kind: 'item'; item: TimelineItem; index: number } | AgentNode;

/** Groups "[sub-agent: label]" tool logs (possibly interleaved, when sub-agents run in parallel) into one node per sub-agent. */
const buildRenderNodes = (timeline: TimelineItem[]): RenderNode[] => {
  const nodes: RenderNode[] = [];
  const open = new Map<string, AgentNode>();
  timeline.forEach((item, index) => {
    if (item.type === 'message' && item.role === 'user') open.clear();
    if (item.type === 'tool') {
      const match = item.content.match(SUBAGENT_PREFIX);
      const prefixOk = match && /^(?:FILE_PATH: [^\n]+\n)?\[sub-agent: /.test(item.content);
      if (match && prefixOk) {
        const label = match[1];
        let node = open.get(label);
        if (!node) {
          node = { kind: 'agent', index, label, steps: [] };
          open.set(label, node);
          nodes.push(node);
        }
        const content = item.content.replace(SUBAGENT_PREFIX, '');
        const started = content.match(/^Started \(([\w-]+)\)$/);
        if (started) node.agentType = started[1];
        else node.steps.push({ tool: item.tool, content });
        return;
      }
      if (item.tool === 'task') {
        const [first, ...rest] = item.content.split('\n');
        const node = open.get(first.trim());
        if (node) {
          node.report = rest.join('\n').trim();
          node.failed = /^Error\b/.test(node.report);
          // The sub-agent's last message is its report: shown once, as the report.
          const lastStep = node.steps[node.steps.length - 1];
          if (lastStep?.tool === SUBAGENT_MESSAGE && lastStep.content.trim() === node.report) node.steps.pop();
          open.delete(first.trim());
          return;
        }
      }
    }
    nodes.push({ kind: 'item', item, index });
  });
  return nodes;
};

const stepSummary = (step: { tool: string; content: string }, t: (key: string) => string): string => {
  if (step.tool === SUBAGENT_MESSAGE) return step.content.replace(/\s+/g, ' ').trim().slice(0, 140);
  const fileMatch = step.content.match(/^FILE_PATH: ([^\n]+)\n/);
  const body = fileMatch ? step.content.slice(fileMatch[0].length) : step.content;
  const detail = fileMatch ? baseName(fileMatch[1]) : (body.split('\n').find((line) => line.trim()) || '').replace(/^\$\s*/, '').replace(/^Error:\s*/, '').slice(0, 90);
  return `${toolMeta(step.tool, t).label} ${detail}`.trim();
};

const SubagentCard: React.FC<{ node: AgentNode; running: boolean; onOpenFile: OpenPath; onShowContext: (label: string) => void; renderMarkdown: (content: string) => React.ReactNode }> = ({ node, running, onOpenFile, onShowContext, renderMarkdown }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const state = node.report !== undefined ? (node.failed ? 'failed' : 'done') : running ? 'running' : 'stopped';
  const last = node.steps[node.steps.length - 1];
  const toolUses = node.steps.filter((step) => step.tool !== SUBAGENT_MESSAGE).length;
  const typeLabel = node.agentType === 'general-purpose' ? t('agent.general') : t('agent.explore');
  return <div className={`agent-card agent-${state}${open ? ' agent-open' : ''}`}>
    <button type="button" className="agent-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
      <span className="agent-icon"><IconBot size={14} /></span>
      <span className="agent-title">
        <strong>{node.label}</strong>
        <small>{typeLabel} · {t('agent.toolUses', { count: toolUses })}</small>
      </span>
      <span className={`agent-state agent-state-${state}`}>
        {state === 'running' ? <span className="agent-spinner" aria-hidden="true" /> : state === 'done' ? <IconCheck size={11} strokeWidth={2.6} /> : state === 'failed' ? <IconX size={11} strokeWidth={2.6} /> : null}
        <span>{t(`agent.${state}`)}</span>
      </span>
      <IconChevronRight size={13} className="agent-chevron" />
    </button>
    <button type="button" className="agent-context-btn" onClick={() => onShowContext(node.label)} title={t('agent.viewContext')} aria-label={t('agent.viewContext')}><IconEye size={13} /></button>
    {!open && state === 'running' && last && <div className="agent-last"><span className="shimmer-text">{stepSummary(last, t)}</span></div>}
    {open && <AgentBody node={node} onOpenFile={onOpenFile} renderMarkdown={renderMarkdown} />}
  </div>;
};

/** A sub-agent's messages, tool calls and report: in its card, in Background tasks and in a pop-out window. */
const AgentBody: React.FC<{ node: AgentNode; onOpenFile: OpenPath; renderMarkdown: (content: string) => React.ReactNode }> = ({ node, onOpenFile, renderMarkdown }) => {
  const { t } = useI18n();
  return <div className="agent-body">
    {node.steps.length > 0 && <div className="agent-steps">
      {node.steps.map((step, index) => step.tool === SUBAGENT_MESSAGE
        ? <div className="agent-message" key={index}>{renderMarkdown(step.content)}</div>
        : <ToolEntry key={index} tool={step.tool} content={step.content} isLatestTodo={false} onOpenFile={onOpenFile} />)}
    </div>}
    {node.report && <div className="agent-report">
      <small>{t('agent.report')}</small>
      {renderMarkdown(node.report.replace(/^Error:\s*/, ''))}
    </div>}
    {node.steps.length === 0 && !node.report && <span className="tasks-empty">{t('tasks.agentStarting')}</span>}
  </div>;
};

/** Tokens a second of a reply in progress; unknown (0) in its first second, when a single chunk would give an absurd figure. */
const liveSpeed = (tokens: number, sinceFirstTokenMs: number): number => (sinceFirstTokenMs >= 1000 ? tokens / (sinceFirstTokenMs / 1000) : 0);

const WorkingIndicator: React.FC<{ status: string; startedAt?: number; metrics?: GenerationMetrics; toolProgress?: ToolCallProgress }> = ({ status, startedAt, metrics, toolProgress }) => {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const elapsed = startedAt ? now - startedAt : metrics?.durationMs;
  // While the model writes a tool call (a whole file can take minutes), say what it is writing instead of "Thinking".
  const label = toolProgress
    ? toolProgress.target
      ? t('status.writingFile', { file: toolProgress.target.split(/[\\/]/).pop() || toolProgress.target })
      : t('status.writingTool', { tool: toolProgress.name })
    : status === 'tool' ? t('status.tool') : t('status.thinking');
  return <div className="working-indicator" role="status" aria-live="polite" title={toolProgress?.target}>
    <span className="working-orb" aria-hidden="true"><span /><span /><span /></span>
    <span className="shimmer-text">{label}</span>
    {toolProgress
      ? <span className="working-meta">{elapsed !== undefined && elapsed > 0 ? `${formatDuration(elapsed)} · ` : ''}{formatTokens(toolProgress.tokens)} tok{elapsed !== undefined && elapsed >= 2000 && toolProgress.tokens > 0 ? ` · ${(toolProgress.tokens / (elapsed / 1000)).toFixed(1)} tok/s` : ''}</span>
      : elapsed !== undefined && elapsed > 0 && <span className="working-meta">{formatDuration(elapsed)}{metrics && metrics.tokens > 0 ? ` · ${formatTokens(metrics.tokens)} tok` : ''}{metrics && metrics.tokens > 0 && metrics.tokensPerSecond > 0 ? ` · ${metrics.tokensPerSecond.toFixed(1)} tok/s` : ''}</span>}
  </div>;
};

const ContextRing: React.FC<{ used: number; max: number; onClick: () => void; label: string }> = ({ used, max, onClick, label }) => {
  const ratio = max > 0 ? Math.min(1, used / max) : 0;
  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  const tone = ratio > 0.85 ? 'context-ring-high' : ratio > 0.6 ? 'context-ring-mid' : '';
  return <button type="button" className={`context-ring ${tone}`} onClick={onClick} title={`${label} · ${Math.round(ratio * 100)}%`} aria-label={`${label} ${Math.round(ratio * 100)}%`}>
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <circle cx="9" cy="9" r={radius} className="context-ring-track" />
      <circle cx="9" cy="9" r={radius} className="context-ring-value" strokeDasharray={circumference} strokeDashoffset={circumference * (1 - ratio)} />
    </svg>
    <span>{Math.round(ratio * 100)}%</span>
  </button>;
};
export const App: React.FC<AppProps> = ({ onMessage, layoutWidth }) => {
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [status, setStatus] = useState<string>('idle');
  const [error, setError] = useState<string>('');
  const [showSettings, setShowSettings] = useState(false);
  /** When set, the settings panel opens directly on this category (the update badge asks for 'about'). */
  const [settingsCategory, setSettingsCategory] = useState<string | undefined>();
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [providerModels, setProviderModels] = useState<Record<string, Array<{ id: string; contextLength?: number }>>>({});
  const [input, setInput] = useState('');
  const [isEnhancingPrompt, setIsEnhancingPrompt] = useState(false);
  /** The model's guess at the next request, shown in the empty input once a run ends; Tab accepts it. */
  const [promptSuggestions, setPromptSuggestion] = useState<string[]>([]);
  const [mode, setMode] = useState<ChatMode>('agent');
  const [customAgents, setCustomAgents] = useState<CustomAgentInfo[]>([]);
  const [storeItems, setStoreItems] = useState<StoreItem[]>([]);
  const [installedItems, setInstalledItems] = useState<InstalledItem[]>([]);
  const [hostInfo, setHostInfo] = useState<{ kind: 'vscode' | 'desktop' | 'web'; workspace?: string }>({ kind: 'vscode' });
  const [innerWidth, setWindowWidth] = useState(window.innerWidth);
  const windowWidth = layoutWidth ?? innerWidth;
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | undefined>();
  const [providerStatus, setProviderStatus] = useState<Record<string, { state: 'loading' | 'ok' | 'error'; message: string }>>({});
  const [storeUpdates, setStoreUpdates] = useState<Record<string, boolean>>({});
  const [storeStatus, setStoreStatus] = useState<{ message: string; error?: boolean }>();
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const [previewImage, setPreviewImage] = useState<PromptAttachment>();
  const [previewText, setPreviewText] = useState<PromptAttachment>();
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [activeFile, setActiveFile] = useState<PromptAttachment | undefined>();
  const [showMentionMenu, setShowMentionMenu] = useState(false);
  const [changesCollapsed, setChangesCollapsed] = useState(true);
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFileEntry[]>([]);
  const [fileSearch, setFileSearch] = useState('');
  const [showWorkspaceSearch, setShowWorkspaceSearch] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const workspaceSearchRef = useRef<HTMLInputElement>(null);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const mentionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [showHistory, setShowHistory] = useState(false);
  /** Global conversation search (every project): which tab it opened on, and the latest answer. */
  const [conversationSearch, setConversationSearch] = useState<{ tab: ConversationSearchTab; project?: string } | undefined>();
  const [conversationSearchData, setConversationSearchData] = useState<ConversationSearchData | undefined>();
  const openConversationSearch = (tab: ConversationSearchTab = 'conversations', project?: string) => {
    setConversationSearch({ tab, project });
    setShowHistory(false);
    setShowHeaderMenu(false);
  };
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState<
    | { kind: 'conversation'; id: string; title: string }
    | { kind: 'message'; role: 'user' | 'agent' | 'thinking'; content: string }
    | null
  >(null);
  const [executionConfirmation, setExecutionConfirmation] = useState<{ title: string; message: string } | null>(null);
  const [conversations, setConversations] = useState<Array<Pick<Conversation, 'id' | 'title' | 'updatedAt'>>>([]);
  const [activeConversationId, setActiveConversationId] = useState('');
  const [workingMessage, setWorkingMessage] = useState<{ conversationId: string; messageIndex: number; startedAt?: number }>();
  const [pendingEdit, setPendingEdit] = useState<(Partial<ApprovalRequest> & { id: string; fileName: string; oldContent: string; newContent: string }) | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<QuestionRequest | null>(null);
  const [pendingPlan, setPendingPlan] = useState<{ id: string; plan: string } | null>(null);
  const [contextInfo, setContextInfo] = useState({ usedTokens: 0, maxTokens: 120000, reservedTokens: 4096, messagesTokens: 0, toolTokens: 0, systemTokens: 0 });
  const [showContext, setShowContext] = useState(false);
  const [modelVision, setModelVision] = useState<boolean | undefined>(undefined);
  const [reasoningLevels, setReasoningLevels] = useState<ReasoningMode[] | undefined>(undefined);
  const [dragOver, setDragOver] = useState(false);
  const [pickState, setPickState] = useState<'idle' | 'waiting' | 'error'>('idle');
  const [pickMessage, setPickMessage] = useState('');
  const [showBrowserOpen, setShowBrowserOpen] = useState(false);
  const [browserUrl, setBrowserUrl] = useState(() => {
    try { return localStorage.getItem('arzeno.browserUrl') || ''; } catch { return ''; }
  });
  const openBrowser = () => {
    const url = browserUrl.trim();
    try { localStorage.setItem('arzeno.browserUrl', url); } catch { /* per-viewer convenience only */ }
    onMessage({ type: 'browser-open', url: url || undefined });
    setShowBrowserOpen(false);
  };
  const [projects, setProjects] = useState<DesktopProject[]>([]);
  const [showTasks, setShowTasks] = useState(false);
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const [shells, setShells] = useState<BackgroundShellInfo[]>([]);
  const [popouts, setPopouts] = useState<Array<PopOut & { z: number }>>([]);
  const topZ = useRef(60);
  const [contextSnapshot, setContextSnapshot] = useState('');
  const [contextMasked, setContextMasked] = useState(false);
  const [contextRedacting, setContextRedacting] = useState(false);
  const [contextLive, setContextLive] = useState(true);
  /** Sub-agent whose context the panel shows (its card label); undefined for the main agent. */
  const [contextAgent, setContextAgent] = useState<string | undefined>(undefined);
  const contextAgentRef = useRef<string | undefined>(undefined);
  const [agentContextStats, setAgentContextStats] = useState<{ usedTokens: number; maxTokens: number; reservedTokens: number; messagesTokens: number; toolTokens: number; systemTokens: number } | undefined>(undefined);
  const [contextCopied, setContextCopied] = useState(false);
  const conversationRef = useRef<HTMLDivElement>(null);
  const shouldStickToBottom = useRef(true);
  const [showScrollToEnd, setShowScrollToEnd] = useState(false);
  const [completionNotice, setCompletionNotice] = useState(false);
  const previousStatus = useRef(status);
  // The message just sent, kept until the server confirms it. A weak connection can lose it silently; then the whole
  // text goes back to the textbox instead of the (older, partial) draft the server last received.
  const pendingSend = useRef<{ input: string; attachments: PromptAttachment[]; content: string } | undefined>(undefined);
  const inputRef = useRef('');
  const attachmentsRef = useRef<PromptAttachment[]>([]);
  const reconnected = useRef(false);
  const hadReady = useRef(false);
  const [liveMetrics, setLiveMetrics] = useState<GenerationMetrics>();
  const [toolProgress, setToolProgress] = useState<ToolCallProgress>();
  const liveStartedAt = useRef<number>();
  /** When the first token of the reply arrived: the speed is counted from there, not from the request (which includes reading the prompt). */
  const liveFirstTokenAt = useRef<number>();
  /** Characters of the reasoning of the request in progress, counted with the reply in the live token figure. */
  const liveThinkingChars = useRef(0);

  const { t, theme, setTheme } = useI18n();
  const headerMenuRef = useRef<HTMLDivElement>(null);
  const openPath: OpenPath = (filePath, line) => onMessage({ type: 'open-file', filePath, line });

  useEffect(() => {
    if (!showHeaderMenu) return;
    const close = (event: MouseEvent) => {
      if (headerMenuRef.current && !headerMenuRef.current.contains(event.target as Node)) setShowHeaderMenu(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [showHeaderMenu]);

  useEffect(() => {
    if (showWorkspaceSearch) window.setTimeout(() => workspaceSearchRef.current?.focus(), 0);
  }, [showWorkspaceSearch]);

  useLayoutEffect(() => {
    const textarea = composerInputRef.current;
    if (!textarea) return;
    const maxHeight = Math.max(38, Math.floor(window.innerHeight * 0.5));
    textarea.style.height = 'auto';
    const contentHeight = textarea.scrollHeight;
    const hasManyRows = input.split(/\r?\n/).length >= 4 || contentHeight >= 96;
    textarea.style.height = `${hasManyRows ? maxHeight : Math.min(contentHeight, maxHeight)}px`;
    textarea.style.overflowY = hasManyRows && contentHeight > maxHeight ? 'auto' : 'hidden';
  }, [input]);

  useEffect(() => {
    applyThemeToRoot(theme);
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemChange = () => {
      if (theme === 'system') applyThemeToRoot('system');
    };
    media.addEventListener('change', onSystemChange);
    const observer = new MutationObserver(onSystemChange);
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => { media.removeEventListener('change', onSystemChange); observer.disconnect(); };
  }, [theme]);

  useEffect(() => {
    if (!showContext || !contextLive) return;
    const refreshContext = () => onMessage({ type: 'context-snapshot-request', agent: contextAgentRef.current, masked: contextMasked });
    const timer = window.setInterval(refreshContext, 5000);
    return () => window.clearInterval(timer);
  }, [contextLive, contextMasked, onMessage, showContext]);

  useEffect(() => {
    if (!previewImage && !previewText) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setPreviewImage(undefined); setPreviewText(undefined); }
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [previewImage, previewText]);

  const refreshContextSnapshot = () => {
    setContextSnapshot('Loading current context...');
    onMessage({ type: 'context-snapshot-request', agent: contextAgentRef.current, masked: contextMasked });
  };

  const selectContextAgent = (agent: string | undefined) => {
    contextAgentRef.current = agent;
    setContextAgent(agent);
    setAgentContextStats(undefined);
  };

  // The account menu of the web page asks for the settings panel.
  useEffect(() => {
    const open = () => { setShowSettings(true); setShowHistory(false); setShowContext(false); setShowHeaderMenu(false); };
    window.addEventListener('arzeno-open-settings', open);
    return () => window.removeEventListener('arzeno-open-settings', open);
  }, []);

  const toggleContext = () => {
    if (showContext && !contextAgent) {
      setShowContext(false);
      return;
    }
    selectContextAgent(undefined);
    setShowSettings(false);
    setShowHistory(false);
    setContextLive(true);
    setShowContext(true);
    refreshContextSnapshot();
  };

  /** Opens the same context viewer on one sub-agent: its prompt, transcript and live reply. */
  const showAgentContext = (label: string) => {
    selectContextAgent(label);
    setShowSettings(false);
    setShowHistory(false);
    setContextLive(true);
    setShowContext(true);
    refreshContextSnapshot();
  };

  const copyContextSnapshot = async () => {
    try {
      await navigator.clipboard.writeText(contextSnapshot);
      setContextCopied(true);
      window.setTimeout(() => setContextCopied(false), 1400);
    } catch {
      setContextCopied(false);
    }
  };

  useEffect(() => {
    if (!liveStartedAt.current || status !== 'thinking') return;
    const timer = window.setInterval(() => {
      setLiveMetrics((current) => {
        if (!current || !liveStartedAt.current) return current;
        const durationMs = Date.now() - liveStartedAt.current;
        return { ...current, durationMs, tokensPerSecond: liveFirstTokenAt.current ? liveSpeed(current.tokens, Date.now() - liveFirstTokenAt.current) : 0 };
      });
    }, 250);
    return () => window.clearInterval(timer);
  }, [status]);

  useLayoutEffect(() => {
    const conversation = conversationRef.current;
    if (!conversation) return;
    if (shouldStickToBottom.current) {
      conversation.scrollTop = conversation.scrollHeight;
      setShowScrollToEnd(false);
    } else {
      setShowScrollToEnd(conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight > 80);
    }
  }, [timeline, pendingEdit, pendingQuestion, pendingPlan, error]);

  const handleConversationScroll = () => {
    const conversation = conversationRef.current;
    if (!conversation) return;
    const distanceFromEnd = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight;
    shouldStickToBottom.current = distanceFromEnd <= 80;
    setShowScrollToEnd(distanceFromEnd > 80);
  };

  const scrollToEnd = () => {
    const conversation = conversationRef.current;
    if (!conversation) return;
    shouldStickToBottom.current = true;
    conversation.scrollTo({ top: conversation.scrollHeight, behavior: 'smooth' });
    setShowScrollToEnd(false);
  };

  useEffect(() => {
    const handler = (event: MessageEvent) => {
      const msg = event.data as ExtensionMessage;
      if (!msg || !msg.type) return;

      switch (msg.type) {
        case 'ready':
          // The server sends this after every (re)connect; after the first one it means a reconnect.
          reconnected.current = hadReady.current;
          hadReady.current = true;
          break;
        case 'agent-message':
          if (msg.role === 'agent' && containsToolMarkup(String(msg.content || ''))) {
            const visibleContent = removeToolMarkup(String(msg.content || ''));
            if (visibleContent) {
              msg.content = visibleContent;
            } else {
              // Do not expose raw tool markup, but also do not leave an empty assistant row.
              setTimeline((prev) => {
                let lastStreamingIndex = -1;
                for (let index = prev.length - 1; index >= 0; index--) {
                  const item = prev[index];
                  if (item.type === 'message' && item.role === 'agent' && item.streaming) {
                    lastStreamingIndex = index;
                    break;
                  }
                }
                return lastStreamingIndex >= 0 ? [...prev.slice(0, lastStreamingIndex), ...prev.slice(lastStreamingIndex + 1)] : prev;
              });
              break;
            }
          }
          if (msg.role === 'agent' && msg.streaming) {
            liveStartedAt.current ??= Date.now();
            liveFirstTokenAt.current ??= Date.now();
            // An estimate (4 characters a token) that grows with the reply; the exact figures replace it at the end.
            const tokens = Math.max(1, Math.ceil((liveThinkingChars.current + String(msg.content || '').length) / 4));
            setLiveMetrics(() => {
              const now = Date.now();
              return { tokens, durationMs: now - liveStartedAt.current!, tokensPerSecond: liveSpeed(tokens, now - liveFirstTokenAt.current!) };
            });
          } else if (msg.role === 'agent' && !msg.streaming) {
            liveStartedAt.current = undefined;
            liveFirstTokenAt.current = undefined;
            liveThinkingChars.current = 0;
            setLiveMetrics(undefined);
          } else if (msg.role === 'thinking') {
            const now = Date.now();
            liveStartedAt.current ??= now;
            const chars = String(msg.content || '').length;
            liveThinkingChars.current = chars;
            if (chars > 0) liveFirstTokenAt.current ??= now;
            const tokens = Math.ceil(chars / 4);
            setLiveMetrics({ tokens, durationMs: now - liveStartedAt.current, tokensPerSecond: liveFirstTokenAt.current ? liveSpeed(tokens, now - liveFirstTokenAt.current) : 0 });
          }
          setTimeline((prev) => {
            // Keep the latest thinking entry visible after fast completions.
            const withoutStaleThinking = prev;
            const last = withoutStaleThinking[withoutStaleThinking.length - 1];
            if (msg.role === 'agent' && !msg.streaming && last?.type === 'message' && !last.streaming && last.role === 'agent' && last.content.trim() === String(msg.content).trim()) {
              return withoutStaleThinking;
            }
            if (msg.role === 'agent' && !msg.streaming) {
              for (let index = withoutStaleThinking.length - 1; index >= 0; index--) {
                const item = withoutStaleThinking[index];
                if (item.type === 'message' && item.role === 'agent' && item.streaming) {
                  return [...withoutStaleThinking.slice(0, index), { type: 'message', role: 'agent', content: msg.content, streaming: false, metrics: msg.metrics }, ...withoutStaleThinking.slice(index + 1)];
                }
              }
            }
            if (msg.role === 'thinking' && !msg.streaming) {
              // A final update closes the thinking entry still streaming: in place when it carries the same text
              // (the request ended), otherwise that entry is closed and the note is added after it.
              const open = withoutStaleThinking.map((item) => item.type === 'message' && item.role === 'thinking' && !!item.streaming).lastIndexOf(true);
              const openItem = open >= 0 ? withoutStaleThinking[open] : undefined;
              if (openItem?.type === 'message' && openItem.content === msg.content) {
                return [...withoutStaleThinking.slice(0, open), { ...openItem, streaming: false }, ...withoutStaleThinking.slice(open + 1)];
              }
              const closed = withoutStaleThinking.map((item) => item.type === 'message' && item.role === 'thinking' && item.streaming ? { ...item, streaming: false } : item);
              return [...closed, { type: 'message', role: 'thinking', content: msg.content, streaming: false }];
            }
            if (msg.streaming) {
              for (let index = withoutStaleThinking.length - 1; index >= 0; index--) {
                const item = withoutStaleThinking[index];
                if (item.type === 'message' && item.role === msg.role && item.streaming) {
                  return [...withoutStaleThinking.slice(0, index), { type: 'message', role: msg.role, content: msg.content, streaming: true, metrics: msg.metrics }, ...withoutStaleThinking.slice(index + 1)];
                }
              }
            }
            return [...withoutStaleThinking, { type: 'message', role: msg.role, content: msg.content, streaming: msg.streaming, metrics: msg.metrics }];
          });
          break;
        case 'generation-metrics':
          liveStartedAt.current = Date.now() - msg.metrics.durationMs;
          setLiveMetrics(msg.metrics);
          break;
        case 'tool-progress':
          setToolProgress(msg.progress);
          break;
        case 'tool-log':
          setTimeline((prev) => {
            if (isExecutingPlaceholder(String(msg.content || ''))) return prev;
            const withoutStaleThinking = prev.map((item) => item.type === 'message' && item.streaming
              ? { ...item, streaming: false }
              : item);
            const last = withoutStaleThinking[withoutStaleThinking.length - 1];
            if (last?.type === 'tool' && last.tool === msg.tool && last.content === msg.content) return withoutStaleThinking;
            if (last?.type === 'tool' && last.tool === msg.tool && /^\s*Executing\.\.\.\s*$/.test(last.content)) {
              return [...withoutStaleThinking.slice(0, -1), { type: 'tool', tool: msg.tool, content: msg.content }];
            }
            return [...withoutStaleThinking, { type: 'tool', tool: msg.tool, content: msg.content }];
          });
          break;
        case 'prompt-suggestion':
          setPromptSuggestion(Array.isArray(msg.suggestions) ? msg.suggestions.map(String).filter(Boolean).slice(0, 2) : []);
          break;
        case 'agent-status':
          if (msg.status !== 'idle' && msg.status !== 'error') { setPromptSuggestion([]); pendingSend.current = undefined; }
          if (msg.status === 'idle' || msg.status === 'error') {
            setTimeline((prev) => {
              const withoutStepThinking = prev;
              const lastFinalAgentIndex = withoutStepThinking.reduce((lastIndex, item, index) => (
                item.type === 'message' && item.role === 'agent' && !item.streaming ? index : lastIndex
              ), -1);
              if (lastFinalAgentIndex < 0) return withoutStepThinking;
              return withoutStepThinking;
            });
          }
          if (msg.status === 'idle' && (previousStatus.current === 'thinking' || previousStatus.current === 'tool')) {
            setCompletionNotice(true);
          }
          if (msg.status === 'error') setCompletionNotice(false);
          previousStatus.current = msg.status;
          setStatus(msg.status);
          if (msg.status !== 'thinking') setToolProgress(undefined);
          if (msg.status === 'thinking' || msg.status === 'tool') {
            setError('');
          }
          if (msg.status === 'tool') {
            liveStartedAt.current = undefined;
            liveFirstTokenAt.current = undefined;
            liveThinkingChars.current = 0;
            setLiveMetrics(undefined);
          }
          if (msg.status === 'idle' || msg.status === 'error') {
            setPendingEdit(null);
            setPendingQuestion(null);
            setPendingPlan(null);
          }
          break;
        case 'context-info':
          setContextInfo({
            usedTokens: msg.usedTokens,
            maxTokens: msg.maxTokens,
            reservedTokens: msg.reservedTokens,
            messagesTokens: msg.messagesTokens,
            toolTokens: msg.toolTokens,
            systemTokens: msg.systemTokens
          });
          setModelVision(msg.vision);
          setReasoningLevels(msg.reasoningLevels);
          break;
        case 'background-tasks':
          setShells(msg.shells || []);
          break;
        case 'projects':
          setProjects(msg.projects || []);
          break;
        case 'conversation-search-results':
          setConversationSearchData({ query: msg.query, results: msg.results || [], projects: msg.projects || [] });
          break;
        case 'browser-open-state':
          if (msg.state === 'error') { setPickState('error'); setPickMessage(msg.message || ''); }
          else { setPickState('idle'); setPickMessage(''); }
          break;
        case 'browser-pick-state':
          setPickState(msg.state === 'waiting' ? 'waiting' : msg.state === 'error' ? 'error' : 'idle');
          setPickMessage(msg.message || '');
          break;
        case 'context-snapshot':
          // A late answer for the other agent (main vs a sub-agent) must not replace what the panel shows.
          if ((msg.agent || undefined) !== contextAgentRef.current) break;
          setContextSnapshot(msg.content || '(Context is empty.)');
          setContextRedacting(Boolean(msg.redacting));
          if (msg.agent) setAgentContextStats(msg.stats);
          setShowContext(true);
          break;
        case 'approval-request':
          setPendingEdit({
            id: msg.id,
            fileName: msg.fileName,
            oldContent: msg.oldContent,
            newContent: msg.newContent,
            toolName: msg.toolName,
            description: msg.description,
            hasPreview: msg.hasPreview,
            created: msg.created,
            parameters: msg.parameters,
            scopeKey: msg.scopeKey,
            scopeLabel: msg.scopeLabel,
          });
          break;
        case 'question-request':
          setPendingQuestion({ id: msg.id, question: msg.question, options: msg.options || [], multiSelect: Boolean(msg.multiSelect) });
          break;
        case 'plan-request':
          setPendingPlan({ id: msg.id, plan: msg.plan || '' });
          break;
        case 'prompts-cancelled':
          setPendingEdit(null);
          setPendingQuestion(null);
          setPendingPlan(null);
          break;
        case 'error':
          setIsEnhancingPrompt(false);
          setError(msg.message);
          break;
        case 'confirmation-request':
          setExecutionConfirmation({ title: msg.title, message: msg.message });
          break;
        case 'settings':
          setSettings(msg.settings);
          break;
        case 'update-info':
          setUpdateInfo(msg.info);
          break;
        case 'selected-mode':
          setMode(msg.mode || 'agent');
          break;
        case 'provider-models':
          setProviderModels((previous) => ({ ...previous, [msg.providerId]: msg.models || [] }));
          break;
        case 'host-info':
          setHostInfo({ kind: msg.kind, workspace: msg.workspace });
          break;
        case 'provider-status':
          setProviderStatus((previous) => ({ ...previous, [msg.providerId]: { state: msg.state, message: msg.message } }));
          break;
        case 'conversation': {
          const pending = pendingSend.current;
          if (pending) {
            const lastUser = [...(msg.messages || [])].reverse().find((message: any) => message.role === 'user');
            if (lastUser && String(lastUser.content) === pending.content) pendingSend.current = undefined;
          }
          setPromptSuggestion([]);
          setTimeline((msg.events || (msg.messages || []).map((message: any) => ({ type: 'message', role: message.role, content: message.content, references: message.references, metrics: message.metrics })))
            .map(sanitizeTimelineItem)
            .filter((item: any): item is TimelineItem => Boolean(item)));
          if ((msg.messages || []).length === 0 && !(msg.events || []).length) {
            setContextInfo({ usedTokens: 0, maxTokens: 120000, reservedTokens: 4096, messagesTokens: 0, toolTokens: 0, systemTokens: 0 });
            setContextSnapshot('');
            setContextCopied(false);
            setShowContext(false);
          }
          break;
        }
        case 'draft': {
          const pending = pendingSend.current;
          if (pending) {
            // The server never got the message: put it back whole.
            pendingSend.current = undefined;
            reconnected.current = false;
            setInput(pending.input);
            setAttachments(pending.attachments);
            setDraftLoaded(true);
            onMessage({ type: 'draft-change', content: pending.input, attachments: pending.attachments });
            break;
          }
          if (reconnected.current) {
            // After a reconnect the server's draft can be older than what is on screen: the page is the newer side.
            reconnected.current = false;
            if (inputRef.current.trim()) {
              setDraftLoaded(true);
              onMessage({ type: 'draft-change', content: inputRef.current, attachments: attachmentsRef.current });
              break;
            }
          }
          setInput(msg.content || '');
          setAttachments(msg.attachments || []);
          setDraftLoaded(true);
          break;
        }
        case 'enhanced-prompt':
          setInput(msg.content || '');
          setIsEnhancingPrompt(false);
          break;
        case 'attachments':
          void Promise.all((msg.attachments || []).map(async (attachment: PromptAttachment) => attachment.kind === 'image' && attachment.content
            ? { ...attachment, content: await shrinkImage(attachment.content) }
            : attachment)).then((incoming) => setAttachments((prev) => {
            const next = [...prev, ...incoming];
            return next.filter((attachment, index) => next.findIndex((item) => item.path === attachment.path) === index).slice(-10);
          }));
          break;
        case 'active-file':
          setActiveFile(msg.attachment);
          break;
        case 'custom-agents':
          setCustomAgents(msg.agents || []);
          break;
        case 'store-items':
          setStoreItems(msg.items || []);
          break;
        case 'installed-items':
          setInstalledItems(msg.items || []);
          break;
        case 'store-status':
          setStoreStatus({ message: msg.message || '', error: msg.error });
          break;
        case 'store-update-status':
          setStoreUpdates((previous) => ({ ...previous, [msg.id]: Boolean(msg.updateAvailable) }));
          break;
        case 'workspace-files':
          setWorkspaceFiles(msg.entries || []);
          break;
        case 'conversation-list':
          setConversations(msg.conversations || []);
          setActiveConversationId(msg.activeId || '');
          break;
        case 'conversation-work':
          setWorkingMessage(msg.active
            ? { conversationId: msg.conversationId, messageIndex: msg.messageIndex, startedAt: msg.startedAt }
            : undefined);
          break;
        case 'file-change':
          setTimeline((prev) => [...prev, { type: 'file-change', change: msg.change }]);
          break;
      }
    };

    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, []);

  useEffect(() => {
    onMessage({ type: 'workspace-files-request' });
  }, []);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setConversationSearch((current) => current || { tab: 'conversations' });
        setShowHistory(false);
        setShowHeaderMenu(false);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        setShowWorkspaceSearch(true);
        workspaceSearchRef.current?.focus();
        onMessage({ type: 'workspace-files-request' });
      }
      if (event.key === 'Escape') {
        setShowHeaderMenu(false);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  useEffect(() => { inputRef.current = input; attachmentsRef.current = attachments; }, [input, attachments]);

  useEffect(() => {
    if (draftLoaded) onMessage({ type: 'draft-change', content: input, attachments });
  }, [draftLoaded, input, attachments, onMessage]);

  const handleSend = () => {
    if (!input.trim() && !attachments.some((attachment) => (attachment.kind === 'image' || attachment.kind === 'pasted-text') && attachment.content)) return;
    const pastedText = attachments
      .filter((attachment) => attachment.kind === 'pasted-text' && attachment.content)
      .map((attachment) => `--- ${attachment.path} ---\n${attachment.content}`)
      .join('\n\n');
    const pastedMarkers = attachments
      .filter((attachment) => attachment.kind === 'image' && attachment.content)
      .map((attachment) => attachment.path);
    const content = [input.trim(), pastedText, ...pastedMarkers].filter(Boolean).join('\n');
    setInput('');
    setPromptSuggestion([]);
    setCompletionNotice(false);
    if (status !== 'idle' && status !== 'error') {
      onMessage({ type: 'agent-guidance', content });
      setTimeline((prev) => [...prev, { type: 'message', role: 'user', content: `Suggestion: ${content}`, references: attachments }]);
      return;
    }
    setTimeline((prev) => [...prev, { type: 'message', role: 'user', content, references: attachments }]);
    pendingSend.current = { input, attachments, content };
    onMessage({ type: 'user-message', content, mode, attachments });
    setAttachments([]);
  };

  const handleEnhancePrompt = () => {
    const prompt = input.trim();
    if (!prompt || isEnhancingPrompt || status !== 'idle' && status !== 'error') return;
    setIsEnhancingPrompt(true);
    setError('');
    onMessage({ type: 'enhance-prompt', content: prompt });
  };

  const matchingFiles = workspaceFiles.filter((entry) => !fileSearch.trim() || entry.path.toLowerCase().includes(fileSearch.trim().toLowerCase())).slice(0, 80);

  useEffect(() => {
    if (!showMentionMenu || !matchingFiles.length) return;
    mentionRefs.current[mentionIndex]?.scrollIntoView({ block: 'nearest' });
  }, [mentionIndex, matchingFiles.length, showMentionMenu]);

  const attachWorkspaceEntry = (entry: WorkspaceFileEntry) => {
    onMessage({ type: 'attach-workspace-path', path: entry.path, kind: entry.kind });
    setAttachments((prev) => prev.some((attachment) => attachment.path === entry.path)
       ? prev
      : [...prev, { path: entry.path, kind: entry.kind }].slice(-10));
    setInput((value) => value.replace(/@[^\s]*$/, `@${entry.path}`));
    setFileSearch('');
    setShowMentionMenu(false);
  };

  const handleStop = () => {
    onMessage({ type: 'stop-agent' });
    setStatus('idle');
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const image = Array.from(event.clipboardData.items).find((item) => item.type.startsWith('image/'));
    if (image) {
      event.preventDefault();
      const file = image.getAsFile();
      if (!file) return;
      void readFileAsDataUrl(file).then(shrinkImage).then((content) => {
        const attachment: PromptAttachment = {
          path: `#pasted-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'image',
          content
        };
        setAttachments((prev) => [...prev, attachment].slice(-10));
      });
      return;
    }
    const pastedText = event.clipboardData.getData('text/plain');
    if (pastedText.length <= LARGE_PASTE_THRESHOLD) return;
    event.preventDefault();
    setAttachments((prev) => [...prev, {
      path: `#pasted-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      kind: 'pasted-text' as const,
      content: pastedText
    }].slice(-10));
  };

  /** Files dropped on the composer: images are attached here, other files go to the host to be read as text. */
  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    const files = Array.from(event.dataTransfer.files || []);
    if (files.length === 0) return;
    event.preventDefault();
    setDragOver(false);
    void (async () => {
      const others: Array<{ name: string; data: string }> = [];
      for (const file of files.slice(0, 10)) {
        const dataUrl = await readFileAsDataUrl(file);
        if (file.type.startsWith('image/') && !/svg/.test(file.type)) {
          const content = await shrinkImage(dataUrl);
          setAttachments((prev) => [...prev, { path: file.name, kind: 'image' as const, content }].slice(-10));
        } else {
          others.push({ name: file.name, data: dataUrl.slice(dataUrl.indexOf(',') + 1) });
        }
      }
      if (others.length > 0) onMessage({ type: 'attach-file-data', files: others });
    })();
  };

  const toggleAutoApprove = () => {
    if (!settings) return;
    const enabled = !settings.autoApproveTools;
    onMessage({ type: 'auto-approve-change', enabled });
    onMessage({ type: 'settings-change', settings: { ...settings, autoApproveTools: enabled } });
    setSettings({ ...settings, autoApproveTools: enabled });
  };

  const isAgentWorking = status === 'thinking' || status === 'tool';
  const modifiedFiles = timeline.reduce<Array<Extract<TimelineItem, { type: 'file-change' }>>>((files, item) => {
    if (item.type !== 'file-change') return files;
    const existingIndex = files.findIndex((entry) => entry.change.filePath === item.change.filePath);
    if (existingIndex >= 0) files[existingIndex] = item;
    else files.push(item);
    return files;
  }, []);
  const pendingModifiedFiles = modifiedFiles.filter((item) => !item.decision);
  const modifiedTotals = pendingModifiedFiles.reduce((totals, item) => {
    const stats = diffStats(item.change.oldContent, item.change.newContent);
    return { added: totals.added + stats.added, removed: totals.removed + stats.removed };
  }, { added: 0, removed: 0 });
  const canSend = Boolean(input.trim()) || attachments.some((attachment) => (attachment.kind === 'image' || attachment.kind === 'pasted-text') && Boolean(attachment.content));
  const statusLabel = status === 'thinking' ? t('status.thinking') : status === 'tool' ? t('status.tool') : status === 'error' ? t('status.error') : t('status.idle');
  const contextPercent = contextInfo.maxTokens > 0 ? Math.round((contextInfo.usedTokens / contextInfo.maxTokens) * 100) : 0;
  // The context panel shows the main agent's numbers, or the sub-agent's when one is selected.
  const panelInfo = contextAgent ? (agentContextStats || { usedTokens: 0, maxTokens: contextInfo.maxTokens, reservedTokens: 0, messagesTokens: 0, toolTokens: 0, systemTokens: 0 }) : contextInfo;
  const panelPercent = panelInfo.maxTokens > 0 ? Math.round((panelInfo.usedTokens / panelInfo.maxTokens) * 100) : 0;
  const renderNodes = useMemo(() => buildRenderNodes(timeline), [timeline]);

  /** Saves the conversation as one HTML page the browser downloads (after a warning: it can hold secrets). */
  const exportConversationHtml = () => {
    if (!window.confirm(t('menu.exportHtmlConfirm'))) return;
    const items: ExportItem[] = timeline.map((item) => item.type === 'message'
      ? { type: 'message', role: item.role, content: item.content }
      : item.type === 'tool'
        ? { type: 'tool', tool: item.tool, content: item.content }
        : { type: 'file-change', filePath: item.change.filePath, decision: item.decision, oldContent: item.change.oldContent, newContent: item.change.newContent });
    const firstRequest = timeline.find((item) => item.type === 'message' && item.role === 'user');
    const title = (firstRequest && firstRequest.type === 'message' ? firstRequest.content : 'Arzeno conversation').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Arzeno conversation';
    const html = conversationToHtml(title, items);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
    link.download = `${title.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'conversation'}.html`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  };
  // Background tasks: this conversation's sub-agents (latest per label) and the agent's background commands.
  const agentNodes = useMemo(() => {
    const byLabel = new Map<string, AgentNode>();
    for (const node of renderNodes) if (node.kind === 'agent') byLabel.set(node.label, node);
    return [...byLabel.values()];
  }, [renderNodes]);
  const agentState = (node: AgentNode): TaskAgent['state'] => node.report !== undefined ? (node.failed ? 'failed' : 'done') : isAgentWorking ? 'running' : 'stopped';
  const taskAgents: TaskAgent[] = agentNodes.map((node) => ({
    label: node.label,
    type: node.agentType === 'general-purpose' ? t('agent.general') : t('agent.explore'),
    state: agentState(node),
    toolUses: node.steps.filter((step) => step.tool !== SUBAGENT_MESSAGE).length,
    lastStep: node.steps.length > 0 ? stepSummary(node.steps[node.steps.length - 1], t) : undefined
  }));
  const runningTasks = taskAgents.filter((agent) => agent.state === 'running').length + shells.filter((shell) => shell.running).length;
  const renderAgentBody = (label: string) => {
    const node = agentNodes.find((item) => item.label === label);
    return node
      ? <AgentBody node={node} onOpenFile={openPath} renderMarkdown={(content) => <MessageContent content={content} onOpenReference={(filePath) => openPath(filePath)} onOpenPath={openPath} />} />
      : <span className="tasks-empty">{t('tasks.gone')}</span>;
  };
  const popOut = (task: PopOut) => {
    setPopouts((current) => current.some((item) => item.kind === task.kind && item.id === task.id)
      ? current.map((item) => item.kind === task.kind && item.id === task.id ? { ...item, z: topZ.current++ } : item)
      : [...current, { ...task, z: topZ.current++ }]);
  };
  // Background commands are polled while someone can see them (panel, pop-outs) or the agent is working.
  useEffect(() => {
    onMessage({ type: 'background-tasks-request' });
    if (!showTasks && popouts.length === 0 && !isAgentWorking) return;
    const timer = window.setInterval(() => onMessage({ type: 'background-tasks-request' }), 2000);
    return () => window.clearInterval(timer);
  }, [showTasks, popouts.length, isAgentWorking, onMessage]);
  const lastTodoIndex = timeline.reduce((last, item, index) => item.type === 'tool' && item.tool === 'todo_write' ? index : last, -1);
  const lastAgentMessageIndex = timeline.reduce((lastIndex, entry, entryIndex) => entry.type === 'message' && entry.role === 'agent' ? entryIndex : lastIndex, -1);
  const lastThinkingIndex = timeline.reduce((lastIndex, entry, entryIndex) => entry.type === 'message' && entry.role === 'thinking' ? entryIndex : lastIndex, -1);
  const previousUserContent = (index: number): string | undefined => {
    for (let cursor = index - 1; cursor >= 0; cursor--) {
      const entry = timeline[cursor];
      if (entry.type === 'message' && entry.role === 'user') return entry.content.replace(/^Suggestion: /, '');
    }
    return undefined;
  };
  const cycleTheme = () => setTheme(theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system');
  const ThemeIcon = theme === 'dark' ? IconMoon : theme === 'light' ? IconSun : IconMonitor;
  const decideAllModifiedFiles = (decision: 'kept' | 'undone') => {
    if (decision === 'undone') {
      pendingModifiedFiles.forEach((item) => onMessage({ type: 'undo-file-change', change: item.change }));
    } else {
      pendingModifiedFiles.forEach((item) => onMessage({ type: 'file-change-decision', change: item.change, decision: 'kept' }));
    }
    setTimeline((prev) => prev.map((item) => item.type === 'file-change' ? { ...item, decision } : item));
  };

  const chat = (
    <div className={`app-shell${isAgentWorking ? ' app-working' : ''}`}>
      <header className="app-header">
        <div className="brand">
          <BrandMark size={22} />
          <div className="brand-text">
            <span className="brand-name">Arzeno</span>
            <span className={`brand-status status-${status}`}><span className="status-dot" aria-hidden="true" />{statusLabel}</span>
          </div>
        </div>
        <div className="header-actions">
          <IconButton label={t('history.newChat')} onClick={() => onMessage({ type: 'new-conversation' })}><IconPlus /></IconButton>
          <IconButton label={t('action.history')} pressed={showHistory} onClick={() => { setShowHistory((open) => !open); setShowSettings(false); setShowContext(false); }}><IconHistory /></IconButton>
          <IconButton label={t('search.title')} pressed={showWorkspaceSearch} onClick={() => { setShowWorkspaceSearch((open) => !open); onMessage({ type: 'workspace-files-request' }); }}><IconSearch /></IconButton>
          {(taskAgents.length > 0 || shells.length > 0) && (
            <IconButton className="tasks-btn" label={t('tasks.title')} pressed={showTasks} onClick={() => { setShowTasks((open) => !open); setShowHistory(false); setShowSettings(false); }}>
              <IconLayers />{runningTasks > 0 && <span className="tasks-badge">{runningTasks}</span>}
            </IconButton>
          )}
          {updateInfo?.available && updateInfo.latest && (
            <IconButton
              className="update-btn"
              label={t('app.updateAvailable', { version: updateInfo.latest.version })}
              onClick={() => { setSettingsCategory('about'); setShowSettings(true); setShowHistory(false); setShowContext(false); setShowHeaderMenu(false); }}
            >
              <IconArrowUp size={15} />
              <span className="update-dot" aria-hidden="true" />
            </IconButton>
          )}
          <ContextRing used={contextInfo.usedTokens} max={contextInfo.maxTokens} onClick={toggleContext} label={t('action.viewContext')} />
          <div className="menu-anchor" ref={headerMenuRef}>
            <IconButton label={t('app.moreActions')} expanded={showHeaderMenu} pressed={showHeaderMenu} onClick={() => setShowHeaderMenu((open) => !open)}><IconMore /></IconButton>
            {showHeaderMenu && (
              <div className="menu-popover" role="menu">
                <button role="menuitem" onClick={() => { setShowSettings((open) => !open); setShowHistory(false); setShowContext(false); setShowHeaderMenu(false); }}><IconSettings size={15} /><span>{t('action.settings')}</span></button>
                <button role="menuitem" onClick={() => openConversationSearch()}><IconSearch size={15} /><span>{t('convsearch.menu')}</span><small>Ctrl ⇧ F</small></button>
                <button role="menuitem" onClick={() => { onMessage({ type: 'compress-context' }); setShowHeaderMenu(false); }}><IconCompress size={15} /><span>{t('action.compressContext')}</span><small>{contextPercent}%</small></button>
                <button role="menuitem" disabled={timeline.length === 0} onClick={() => { exportConversationHtml(); setShowHeaderMenu(false); }}><IconFile size={15} /><span>{t('menu.exportHtml')}</span><small>.html</small></button>
                <button role="menuitem" onClick={cycleTheme}><ThemeIcon size={15} /><span>{t('menu.theme')}</span><small>{t(`menu.theme.${theme}`)}</small></button>
              </div>
            )}
          </div>
        </div>
      </header>

      {showWorkspaceSearch && (
        <div className="search-bar">
          <IconSearch size={14} />
          <input
            ref={workspaceSearchRef}
            value={showMentionMenu ? '' : fileSearch}
            onChange={(event) => setFileSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') { setFileSearch(''); setShowWorkspaceSearch(false); }
              if (event.key === 'Enter' && matchingFiles[0]) { attachWorkspaceEntry(matchingFiles[0]); setShowWorkspaceSearch(false); }
            }}
            placeholder={t('search.placeholder')}
            aria-label={t('search.title')}
          />
          <kbd>Ctrl P</kbd>
          <IconButton label={t('app.closeSearch')} onClick={() => { setFileSearch(''); setShowWorkspaceSearch(false); }}><IconX size={14} /></IconButton>
        </div>
      )}

      {showWorkspaceSearch && !showMentionMenu && fileSearch && (
        <div className="floating-panel search-results">
          <div className="floating-panel-head"><span>{t('app.workspace')}</span><small>{matchingFiles.length} {t('app.matches')}</small></div>
          {matchingFiles.slice(0, 12).map((entry) => <div className="search-result" key={entry.path}>
            <button className="search-result-main" onClick={() => { attachWorkspaceEntry(entry); setShowWorkspaceSearch(false); }} title={t('mention.attachFile')}>
              {entry.kind === 'folder' ? <IconFolder size={14} /> : <IconFile size={14} />}
              <span className="search-result-name">{baseName(entry.path)}</span>
              <small>{folderOf(entry.path)}</small>
            </button>
            {entry.kind === 'file' && <IconButton label={t('tool.openFile')} onClick={() => openPath(entry.path)}><IconExternal size={13} /></IconButton>}
          </div>)}
          {matchingFiles.length === 0 && <div className="panel-empty">{t('app.noMatchingFiles')}</div>}
        </div>
      )}

      {showTasks && (
        <BackgroundTasksPanel
          agents={taskAgents}
          shells={shells}
          expanded={tasksExpanded}
          onToggleExpanded={() => setTasksExpanded((value) => !value)}
          onClose={() => setShowTasks(false)}
          onPopOut={popOut}
          onKillShell={(id) => onMessage({ type: 'background-shell-kill', id })}
          onShowContext={showAgentContext}
          renderAgent={renderAgentBody}
        />
      )}
      {popouts.map((item, index) => {
        const shell = item.kind === 'shell' ? shells.find((entry) => entry.id === item.id) : undefined;
        const close = () => setPopouts((current) => current.filter((entry) => !(entry.kind === item.kind && entry.id === item.id)));
        return <FloatingWindow
          key={`${item.kind}:${item.id}`}
          title={item.kind === 'agent' ? item.id : shell?.command || item.id}
          index={index}
          zIndex={item.z}
          onFocus={() => setPopouts((current) => current.map((entry) => entry === item ? { ...entry, z: topZ.current++ } : entry))}
          onClose={close}
          actions={item.kind === 'agent'
            ? <IconButton label={t('agent.viewContext')} onClick={() => showAgentContext(item.id)}><IconEye size={13} /></IconButton>
            : shell?.running ? <IconButton label={t('tasks.stop')} onClick={() => onMessage({ type: 'background-shell-kill', id: item.id })}><IconStop size={12} /></IconButton> : undefined}
        >
          {item.kind === 'agent' ? renderAgentBody(item.id) : shell ? <ShellOutput shell={shell} /> : <span className="tasks-empty">{t('tasks.gone')}</span>}
        </FloatingWindow>;
      })}
      {showContext && (
        <div className="floating-panel context-panel">
          <div className="floating-panel-head">
            <strong>{contextAgent ? t('context.agentTitle', { label: contextAgent }) : t('app.currentContext')}</strong>
            <div className="panel-actions">
              <IconButton label={t('app.refreshContext')} onClick={refreshContextSnapshot}><IconRefresh size={14} /></IconButton>
              {contextRedacting && <button className={`pill-toggle${contextMasked ? ' pill-toggle-on' : ''}`} title={t('context.sentViewHint')} aria-pressed={contextMasked} onClick={() => { const next = !contextMasked; setContextMasked(next); setContextSnapshot('Loading current context...'); onMessage({ type: 'context-snapshot-request', agent: contextAgentRef.current, masked: next }); }}>{t('context.sentView')}</button>}
              <button className={`pill-toggle${contextLive ? ' pill-toggle-on' : ''}`} onClick={() => setContextLive((live) => !live)}>{contextLive ? t('app.stopLive') : t('app.startLive')}</button>
              <IconButton label={t('app.closeContext')} onClick={() => setShowContext(false)}><IconX size={14} /></IconButton>
            </div>
          </div>
          <div className="context-total"><span>{(panelInfo.usedTokens / 1000).toFixed(1)}K / {(panelInfo.maxTokens / 1000).toFixed(0)}K tokens</span><b>{panelPercent}%</b></div>
          <div className="context-bar">
            <span className="context-bar-used" style={{ width: `${Math.min(100, panelInfo.usedTokens / panelInfo.maxTokens * 100)}%` }} />
            <span className="context-bar-reserved" style={{ left: `${Math.min(100, panelInfo.usedTokens / panelInfo.maxTokens * 100)}%`, width: `${Math.min(100, panelInfo.reservedTokens / panelInfo.maxTokens * 100)}%` }} />
          </div>
          <div className="context-legend">
            <span><i className="legend-system" />{t('app.system')} {Math.round(panelInfo.systemTokens / panelInfo.maxTokens * 100)}%</span>
            <span><i className="legend-messages" />{t('app.messages')} {Math.round(panelInfo.messagesTokens / panelInfo.maxTokens * 100)}%</span>
            <span><i className="legend-tools" />{t('app.toolResults')} {Math.round(panelInfo.toolTokens / panelInfo.maxTokens * 100)}%</span>
            <span><i className="legend-reserved" />{t('app.reservedResponse')} {(panelInfo.reservedTokens / 1000).toFixed(1)}K</span>
          </div>
          <pre className="context-snapshot">{contextSnapshot || t('context.loadPrompt')}</pre>
          <div className="context-footer">
            <span>{contextLive ? t('context.liveRefresh') : t('context.livePaused')}</span>
            <button className="btn btn-quiet" onClick={() => void copyContextSnapshot()} disabled={!contextSnapshot || contextSnapshot.startsWith('Loading ')}><IconCopy size={13} />{contextCopied ? t('context.copied') : t('context.copy')}</button>
          </div>
        </div>
      )}

      {showHistory && (
        <div className="floating-panel history-panel">
          <div className="floating-panel-head">
            <strong>{t('history.conversations')}</strong>
            <div className="panel-actions">
              <button className="btn btn-quiet" onClick={() => openConversationSearch()} title={t('convsearch.menu')}><IconSearch size={13} />{t('convsearch.searchAll')}</button>
              <button className="btn btn-quiet" onClick={() => { onMessage({ type: 'new-conversation' }); setShowHistory(false); }}><IconPlus size={13} />{t('history.newChat').replace(/^\+\s*/, '')}</button>
            </div>
          </div>
          <div className="history-items">
            {conversations.slice().reverse().map((conversation) => (
              <div className={`history-item${conversation.id === activeConversationId ? ' history-active' : ''}`} key={conversation.id}>
                <button className="history-select" onClick={() => { onMessage({ type: 'select-conversation', id: conversation.id }); setShowHistory(false); }}>
                  <strong>{conversation.title}</strong>
                  <span>{new Date(conversation.updatedAt).toLocaleString()}</span>
                </button>
                <IconButton className="icon-btn-danger history-delete" label={t('history.deleteConversationAria', { title: conversation.title })} onClick={() => setDeleteConfirmation({ kind: 'conversation', id: conversation.id, title: conversation.title })}><IconTrash size={14} /></IconButton>
              </div>
            ))}
            {conversations.length === 0 && <span className="panel-empty">{t('app.noConversations')}</span>}
          </div>
        </div>
      )}

      {conversationSearch && (
        <ConversationSearchPanel
          data={conversationSearchData}
          initialTab={conversationSearch.tab}
          initialProject={conversationSearch.project}
          activeConversationId={activeConversationId}
          onMessage={onMessage}
          onClose={() => setConversationSearch(undefined)}
        />
      )}

      <ConfirmModal request={confirmRequest} cancelLabel={t('app.cancel')} onClose={() => setConfirmRequest(null)} />
      {deleteConfirmation && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setDeleteConfirmation(null); }}>
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="delete-confirmation-title">
            <span className="modal-icon modal-icon-danger"><IconTrash size={16} /></span>
            <strong id="delete-confirmation-title">{deleteConfirmation.kind === 'conversation' ? t('app.deleteConversationQuestion') : t('app.deleteMessageQuestion')}</strong>
            <p>{deleteConfirmation.kind === 'conversation' ? deleteConfirmation.title : deleteConfirmation.content.slice(0, 160)}</p>
            <div className="modal-actions">
              <button className="btn" onClick={() => setDeleteConfirmation(null)}>{t('app.cancel')}</button>
              <button className="btn btn-danger" onClick={() => {
                if (deleteConfirmation.kind === 'conversation') {
                  onMessage({ type: 'delete-conversation', id: deleteConfirmation.id });
                } else {
                  onMessage({ type: 'message-action', action: 'delete', role: deleteConfirmation.role, content: deleteConfirmation.content });
                }
                setDeleteConfirmation(null);
              }}>{t('app.delete')}</button>
            </div>
          </div>
        </div>
      )}
      {executionConfirmation && (
        <div className="modal-backdrop" role="presentation">
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="execution-confirmation-title">
            <span className="modal-icon"><IconAlert size={16} /></span>
            <strong id="execution-confirmation-title">{executionConfirmation.title}</strong>
            <p>{executionConfirmation.message}</p>
            <div className="modal-actions">
              <button className="btn btn-primary" onClick={() => setExecutionConfirmation(null)}>OK</button>
            </div>
          </div>
        </div>
      )}

      {showSettings && <SettingsPanel initialCategory={settingsCategory} initialSettings={settings} providerModels={providerModels} storeItems={storeItems} installedItems={installedItems} providerStatus={providerStatus} storeUpdates={storeUpdates} storeStatus={storeStatus} updateInfo={updateInfo} onMessage={onMessage} onClose={() => setShowSettings(false)} />}

      <div className="conversation" ref={conversationRef} onScroll={handleConversationScroll}>
        {timeline.length === 0 && !error && (
          <div className="empty-state">
            <div className="empty-logo"><BrandMark size={44} /></div>
            <strong>{t('app.ready')}</strong>
            <span>{t('app.readyHint')}</span>
            <div className="suggestions">
              {['app.suggest.explain', 'app.suggest.bugs', 'app.suggest.tests'].map((key) => (
                <button key={key} className="suggestion" onClick={() => { setInput(t(key)); composerInputRef.current?.focus(); }}>
                  <IconSparkles size={13} /><span>{t(key)}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="timeline-list">
          {renderNodes.map((node) => node.kind === 'agent' ? (
            <SubagentCard
              key={`agent-${node.index}`}
              node={node}
              running={isAgentWorking}
              onShowContext={showAgentContext}
              onOpenFile={openPath}
              renderMarkdown={(content) => <MessageContent content={content} onOpenReference={(filePath) => openPath(filePath)} onOpenPath={openPath} />}
            />
          ) : ((item: TimelineItem, index: number) => item.type === 'tool' ? (
            <ToolEntry key={`${item.tool}-${index}`} tool={item.tool} content={item.content} isLatestTodo={index === lastTodoIndex} onOpenFile={openPath} />
          ) : item.type === 'file-change' ? (
            <FileChangeCard
              key={`file-change-${item.change.filePath}-${index}`}
              change={item.change}
              decision={item.decision}
              onOpen={() => openPath(item.change.filePath)}
              onOpenDiff={() => onMessage({ type: 'open-diff', change: item.change })}
              onUndo={() => {
                onMessage({ type: 'undo-file-change', change: item.change });
                setTimeline((prev) => prev.map((entry) => entry.type === 'file-change' && entry.change.filePath === item.change.filePath ? { ...entry, decision: 'undone' } : entry));
              }}
              onDecision={(decision) => {
                onMessage({ type: 'file-change-decision', change: item.change, decision });
                setTimeline((prev) => prev.map((entry) => entry.type === 'file-change' && entry.change.filePath === item.change.filePath ? { ...entry, decision } : entry));
              }}
            />
          ) : (() => {
            const messageIndex = timeline.slice(0, index).filter((entry) => entry.type === 'message' && entry.role === 'user').length;
            const isWorking = item.role === 'user'
              && workingMessage?.conversationId === activeConversationId
              && workingMessage.messageIndex === messageIndex;
            const isLastAgent = item.role === 'agent' && index === lastAgentMessageIndex;
            return (
              <div className={`message-row message-${item.role}${item.streaming ? ' message-streaming' : ''}${completionNotice && isLastAgent ? ' message-completed' : ''}`} key={`message-${index}`}>
                <div className="message-body">
                  {item.role === 'thinking'
                    ? <ThinkingContent content={item.content} live={isAgentWorking && index === lastThinkingIndex && index === timeline.length - 1} />
                    : <MessageContent content={item.content} references={item.references} onOpenReference={(filePath) => openPath(filePath)} onOpenPath={openPath} onOpenImage={setPreviewImage} onOpenText={setPreviewText} />}
                  {isWorking && <span className="message-working" role="status" aria-label={t('timeline.agentWorkingAria')} />}
                  {item.role !== 'thinking' && !item.streaming && (
                    <div className="message-footer">
                      {item.role === 'agent' && <MessageMetrics metrics={item.metrics} />}
                      <MessageActions
                        role={item.role}
                        content={item.content}
                        onEdit={() => { setInput(item.content.replace(/^Suggestion: /, '')); composerInputRef.current?.focus(); }}
                        onRegenerate={() => {
                          const prompt = item.role === 'user' ? item.content.replace(/^Suggestion: /, '') : previousUserContent(index);
                          if (!prompt || isAgentWorking) return;
                          setCompletionNotice(false);
                          setTimeline((prev) => [...prev, { type: 'message', role: 'user', content: prompt }]);
                          onMessage({ type: 'user-message', content: prompt, mode, attachments: [] });
                        }}
                        onFork={() => onMessage({ type: 'message-action', action: 'fork', role: item.role as 'user' | 'agent' | 'thinking', content: item.content })}
                        onRewind={() => onMessage({ type: 'message-action', action: 'rewind', role: item.role as 'user' | 'agent' | 'thinking', content: item.content })}
                        onDelete={() => setDeleteConfirmation({ kind: 'message', role: item.role as 'user' | 'agent' | 'thinking', content: item.content })}
                      />
                    </div>
                  )}
                </div>
              </div>
            );
          })())(node.item, node.index))}
        </div>

        {pendingEdit && (
          pendingEdit.toolName ? (
            <ApprovalCard
              key={pendingEdit.id}
              request={{ ...pendingEdit, toolName: pendingEdit.toolName }}
              onApprove={(scope) => { onMessage({ type: 'approve', id: pendingEdit.id, scope, scopeKey: pendingEdit.scopeKey }); setPendingEdit(null); }}
              onDeny={(feedback) => { onMessage({ type: 'reject', id: pendingEdit.id, feedback }); setPendingEdit(null); }}
              onDenyAll={() => { onMessage({ type: 'skip-all', id: pendingEdit.id }); setPendingEdit(null); }}
            />
          ) : (
            <DiffViewer
              fileName={pendingEdit.fileName}
              oldContent={pendingEdit.oldContent}
              newContent={pendingEdit.newContent}
              onApprove={() => { onMessage({ type: 'approve', id: pendingEdit.id }); setPendingEdit(null); }}
              onReject={() => { onMessage({ type: 'reject', id: pendingEdit.id }); setPendingEdit(null); }}
              onSkipAll={() => { onMessage({ type: 'skip-all', id: pendingEdit.id }); setPendingEdit(null); }}
            />
          )
        )}
        {pendingQuestion && (
          <QuestionCard
            key={pendingQuestion.id}
            request={pendingQuestion}
            onAnswer={(answer) => { onMessage({ type: 'question-answer', id: pendingQuestion.id, answer }); setPendingQuestion(null); }}
          />
        )}
        {pendingPlan && (
          <PlanCard
            key={pendingPlan.id}
            plan={pendingPlan.plan}
            renderMarkdown={(content) => <MessageContent content={content} onOpenReference={(filePath) => openPath(filePath)} onOpenPath={openPath} />}
            onDecision={(approved, feedback) => { onMessage({ type: 'plan-decision', id: pendingPlan.id, approved, feedback }); setPendingPlan(null); }}
          />
        )}

        {isAgentWorking && !pendingEdit && !pendingQuestion && !pendingPlan && <WorkingIndicator status={status} startedAt={workingMessage?.conversationId === activeConversationId ? workingMessage?.startedAt : undefined} metrics={liveMetrics} toolProgress={toolProgress} />}
        {error && <div className="error-card" role="alert"><IconAlert size={15} /><span>{error}</span><IconButton label={t('tool.close')} onClick={() => setError('')}><IconX size={13} /></IconButton></div>}
        {completionNotice && !isAgentWorking && <div className="completion-notice" role="status"><IconCheck size={13} strokeWidth={2.4} />{t('composer.completed')}</div>}
        <div className="conversation-end" aria-hidden="true" />
      </div>

      <div className="composer-wrap">
        {showScrollToEnd && (
          <button className="scroll-to-end" onClick={scrollToEnd} title={t('composer.scrollToLatest')}>
            <IconArrowDown size={13} /><span>{t('composer.latest')}</span>
          </button>
        )}
        {pendingModifiedFiles.length > 0 && (
          <div className={`changes-bar${changesCollapsed ? '' : ' changes-bar-open'}`}>
            <div className="changes-bar-head">
              <button className="changes-toggle" onClick={() => setChangesCollapsed((value) => !value)} aria-expanded={!changesCollapsed}>
                <IconChevronRight size={13} className="changes-chevron" />
                <span>{t('changes.filesChanged', { count: pendingModifiedFiles.length })}</span>
                <span className="diff-stat"><b>+{modifiedTotals.added}</b><i>−{modifiedTotals.removed}</i></span>
              </button>
              <button className="btn btn-quiet btn-small" onClick={() => setConfirmRequest({ title: t('confirm.undoAllTitle'), detail: t('confirm.undoAllDetail'), confirmLabel: t('changes.undoAll'), onConfirm: () => decideAllModifiedFiles('undone') })}><IconUndo size={13} />{t('changes.undoAll')}</button>
              <button className="btn btn-primary btn-small" onClick={() => decideAllModifiedFiles('kept')}><IconCheck size={13} />{t('changes.keepAll')}</button>
            </div>
            {!changesCollapsed && (
              <div className="changes-list">
                {pendingModifiedFiles.map((item) => {
                  const stats = diffStats(item.change.oldContent, item.change.newContent);
                  return <button key={item.change.filePath} className="changes-file" onClick={() => onMessage({ type: 'open-diff', change: item.change })} title={item.change.filePath}>
                    <FileBadge name={item.change.filePath} />
                    <span className="changes-file-name">{baseName(item.change.filePath)}</span>
                    <small>{folderOf(item.change.filePath)}</small>
                    <span className="diff-stat"><b>+{stats.added}</b><i>−{stats.removed}</i></span>
                  </button>;
                })}
              </div>
            )}
          </div>
        )}
        {showMentionMenu && (
          <div className="floating-panel mention-menu">
            <div className="floating-panel-head"><span>{t('mention.workspaceFiles')}</span><small>{matchingFiles.length} {t('mention.results')}</small></div>
            {matchingFiles.map((entry, index) => <button ref={(element) => { mentionRefs.current[index] = element; }} className={`search-result-main${index === mentionIndex ? ' mention-active' : ''}`} key={entry.path} onClick={() => attachWorkspaceEntry(entry)}>
              {entry.kind === 'folder' ? <IconFolder size={14} /> : <IconFile size={14} />}
              <span className="search-result-name">{baseName(entry.path)}</span>
              <small>{folderOf(entry.path)}</small>
            </button>)}
            {matchingFiles.length === 0 && <span className="panel-empty">{t('mention.empty')}</span>}
          </div>
        )}
        <div
          className={`composer${isAgentWorking ? ' composer-busy' : ''}${dragOver ? ' composer-drop' : ''}`}
          onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragOver(true); } }}
          onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragOver(false); }}
          onDrop={handleDrop}
        >
          {(activeFile || attachments.length > 0) && (
            <div className="composer-chips">
              {activeFile && (
                <span className="chip chip-active" title={`${t('composer.alwaysIncluded')}: ${activeFile.path}`}>
                  <IconEye size={12} /><span>{baseName(activeFile.path)}</span>
                </span>
              )}
              {attachments.map((attachment, index) => (
                <span className="chip" key={`${attachment.path}-${index}`}>
                  {attachment.kind === 'image' ? (
                    <button className="chip-image" onClick={() => setPreviewImage(attachment)} title="View image"><img src={attachment.content} alt="Pasted image" /></button>
                  ) : attachment.kind === 'element' ? (
                    <button className="chip-main" onClick={() => setPreviewText(attachment)} title={t('reference.viewElement')}><IconPointer size={12} /><span>{attachment.path}</span></button>
                  ) : attachment.kind === 'pasted-text' ? (
                    <button className="chip-main" onClick={() => setPreviewText(attachment)} title="View pasted text"><IconFile size={12} /><span>{t('reference.pastedText')}</span></button>
                  ) : (
                    <span className="chip-main" title={attachment.path}>{attachment.kind === 'folder' ? <IconFolder size={12} /> : <IconFile size={12} />}<span>{baseName(attachment.path)}</span></span>
                  )}
                  <button className="chip-remove" onClick={() => setAttachments((prev) => prev.filter((_, itemIndex) => itemIndex !== index))} aria-label={`Remove ${attachment.path}`}><IconX size={11} /></button>
                </span>
              ))}
            </div>
          )}
          {showBrowserOpen && (
            <form className="browser-open-bar" onSubmit={(event) => { event.preventDefault(); openBrowser(); }}>
              <IconGlobe size={14} />
              <input
                autoFocus
                value={browserUrl}
                onChange={(event) => setBrowserUrl(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Escape') setShowBrowserOpen(false); }}
                placeholder={t('browser.urlPlaceholder')}
                aria-label={t('browser.url')}
                spellCheck={false}
              />
              <button type="submit" className="btn btn-quiet">{t('browser.go')}</button>
              <IconButton label={t('app.cancel')} onClick={() => setShowBrowserOpen(false)}><IconX size={12} /></IconButton>
            </form>
          )}
          {pickState === 'waiting' && (
            <div className="composer-notice" role="status">
              <IconPointer size={13} /><span>{t('composer.pickWaiting')}</span>
              <button type="button" onClick={() => onMessage({ type: 'browser-pick-cancel' })}>{t('app.cancel')}</button>
            </div>
          )}
          {pickState === 'error' && pickMessage && (
            <div className="composer-warning" role="status">{pickMessage}</div>
          )}
          {modelVision === false && attachments.some((attachment) => attachment.kind === 'image') && (
            <div className="composer-warning" role="status">{t('composer.noVision')}</div>
          )}
          {promptSuggestions.length > 0 && !input && (status === 'idle' || status === 'error') && (
            <div className="composer-suggestions">
              {promptSuggestions.map((suggestion, index) => (
                <button key={suggestion} type="button" className="composer-suggestion" title={t('composer.useSuggestion')} onClick={() => { setInput(suggestion); setPromptSuggestion([]); composerInputRef.current?.focus(); }}>
                  <IconSparkles size={12} /><span>{suggestion}</span>{index === 0 && <kbd>Tab</kbd>}
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={composerInputRef}
            value={input}
            onChange={(e) => {
              const value = e.target.value;
              setInput(value);
              const mention = value.match(/@([^\s]*)$/);
              setFileSearch(mention ? mention[1] : '');
              setShowMentionMenu(Boolean(mention));
              if (mention) onMessage({ type: 'workspace-files-request' });
              setMentionIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Tab' && !e.shiftKey && !input && promptSuggestions.length > 0 && (status === 'idle' || status === 'error')) {
                e.preventDefault();
                setInput(promptSuggestions[0]);
                setPromptSuggestion([]);
                return;
              }
              if (e.key === 'Escape') { setPromptSuggestion([]); setShowMentionMenu(false); setFileSearch(''); }
              if (showMentionMenu && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                e.preventDefault();
                setMentionIndex((index) => Math.max(0, Math.min(matchingFiles.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1))));
              }
              if (showMentionMenu && e.key === 'Enter' && !e.shiftKey && matchingFiles[mentionIndex]) {
                e.preventDefault();
                attachWorkspaceEntry(matchingFiles[mentionIndex]);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            onPaste={handlePaste}
            placeholder={status === 'idle' || status === 'error' ? t('composer.placeholderIdle') : t('composer.placeholderBusy')}
            className="composer-input"
            rows={1}
          />
          <div className="composer-bar">
            <div className="composer-left">
              <IconButton label={t('attach.addFile')} onClick={() => onMessage({ type: 'pick-files' })}><IconPaperclip size={15} /></IconButton>
              <IconButton label={t('attach.addFolder')} onClick={() => onMessage({ type: 'pick-folder' })}><IconFolder size={15} /></IconButton>
              <IconButton label={t('browser.open')} pressed={showBrowserOpen} onClick={() => setShowBrowserOpen((open) => !open)}><IconGlobe size={15} /></IconButton>
              <IconButton label={t('attach.pickElement')} onClick={() => onMessage({ type: 'browser-pick' })} disabled={pickState === 'waiting'}><IconPointer size={15} /></IconButton>
              <ModeMenu value={mode} label={t('app.agentMode')} specialistsLabel={t('app.specialists')}
                main={[
                  { id: 'agent', name: t('mode.agent'), description: t('mode.agentHint') },
                  { id: 'ask', name: t('mode.ask'), description: t('mode.askHint') },
                  { id: 'plan', name: t('mode.plan'), description: t('mode.planHint') }
                ]}
                specialists={customAgents.map((agent) => ({ id: agent.id, name: agent.name, description: agent.description }))}
                onChange={(nextMode) => {
                  setMode(nextMode as ChatMode);
                  onMessage({ type: 'mode-change', mode: nextMode as ChatMode });
                }} />
              <label className="pill-select pill-model" title={t('app.configureModel')}>
                <select
                  value={settings?.activeProviderId || ''}
                  disabled={!settings || settings.providers.length === 0}
                  onChange={(event) => {
                    if (!settings) return;
                    onMessage({ type: 'settings-change', settings: { ...settings, activeProviderId: event.target.value } });
                  }}
                  aria-label={t('app.configureModel')}
                >
                  {settings?.providers.map((provider) => (
                    <option key={provider.id} value={provider.id}>{provider.model || t('app.noModel')} · {provider.name}</option>
                  ))}
                  {!settings?.providers.length && <option value="">{t('app.configureModel')}</option>}
                </select>
                <IconChevronDown size={12} />
              </label>
              <ReasoningPicker
                value={settings?.reasoning || 'auto'}
                levels={reasoningLevels}
                disabled={!settings}
                onChange={(reasoning) => {
                  if (!settings) return;
                  onMessage({ type: 'settings-change', settings: { ...settings, reasoning } });
                  setSettings({ ...settings, reasoning });
                }}
              />
            </div>
            <div className="composer-right">
              <button
                type="button"
                className={`approve-toggle${settings?.autoApproveTools ? ' approve-toggle-on' : ''}`}
                onClick={toggleAutoApprove}
                title={t('composer.autoApproveTitle')}
                aria-label={t('composer.autoApproveTitle')}
                aria-pressed={Boolean(settings?.autoApproveTools)}
              >
                <IconShield size={14} /><span className="approve-switch" aria-hidden="true"><span /></span>
              </button>
              {(status === 'idle' || status === 'error') && (
                <IconButton className={isEnhancingPrompt ? 'icon-btn-spinning' : ''} label={isEnhancingPrompt ? t('composer.enhancingPrompt') : t('composer.enhancePrompt')} onClick={handleEnhancePrompt} disabled={!input.trim() || isEnhancingPrompt}>
                  <IconSparkles size={15} />
                </IconButton>
              )}
              {status === 'idle' || status === 'error' ? (
                <button
                  onClick={handleSend}
                  className="send-button"
                  disabled={!canSend}
                  title={t('composer.send')}
                  aria-label={t('composer.send')}
                >
                  <IconArrowUp size={16} strokeWidth={2.2} />
                </button>
              ) : (
                <button onClick={handleStop} className="stop-button" title={t('composer.stop')} aria-label={t('composer.stop')}>
                  <IconStop size={14} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {previewImage?.content && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setPreviewImage(undefined); }}>
          <div className="preview-dialog" role="dialog" aria-modal="true" aria-label="Image preview">
            <IconButton className="preview-close" label="Close image preview" onClick={() => setPreviewImage(undefined)}><IconX size={14} /></IconButton>
            <img src={previewImage.content} alt="Pasted image preview" />
          </div>
        </div>
      )}
      {previewText?.content && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setPreviewText(undefined); }}>
          <div className="preview-dialog preview-text" role="dialog" aria-modal="true" aria-label="Pasted text preview">
            <IconButton className="preview-close" label="Close pasted text preview" onClick={() => setPreviewText(undefined)}><IconX size={14} /></IconButton>
            <pre>{previewText.content}</pre>
          </div>
        </div>
      )}
    </div>
  );

  // Desktop app (or the server in a browser) in a wide window: project and conversations on the left, environment,
  // context and changes on the right. VS Code has its own explorer and shows only the chat.
  if (hostInfo.kind === 'vscode' || windowWidth < 960) return chat;
  const activeProvider = settings?.providers.find((provider) => provider.id === settings.activeProviderId) || settings?.providers[0];
  return <div className={`desk-layout${windowWidth < 1250 ? ' desk-layout-compact' : ''}`}>
    <DesktopSidebar
      workspace={hostInfo.workspace}
      conversations={conversations}
      activeId={activeConversationId}
      workingId={isAgentWorking ? workingMessage?.conversationId || activeConversationId : undefined}
      onNew={() => onMessage({ type: 'new-conversation' })}
      onSelect={(id) => onMessage({ type: 'select-conversation', id })}
      onDelete={(id, title) => setDeleteConfirmation({ kind: 'conversation', id, title })}
      onOpenFolder={() => onMessage({ type: 'open-folder' })}
      projects={projects}
      activeWorking={isAgentWorking}
      onSwitchProject={(projectPath) => onMessage({ type: 'project-switch', path: projectPath })}
      onRemoveProject={(projectPath) => setConfirmRequest({ title: t('confirm.removeProjectTitle', { name: projectPath.split(/[\\/]/).filter(Boolean).pop() || projectPath }), detail: t('confirm.removeProjectDetail'), confirmLabel: t('settings.remove'), onConfirm: () => onMessage({ type: 'project-remove', path: projectPath }) })}
      onSearch={() => openConversationSearch()}
      onManageProjects={() => openConversationSearch('projects')}
    />
    <main className="desk-main">{chat}</main>
    {windowWidth >= 1250 && <DesktopInspector
      workspace={hostInfo.workspace}
      model={activeProvider ? `${activeProvider.model || '?'} · ${activeProvider.name}` : undefined}
      context={contextInfo}
      changes={pendingModifiedFiles.map((item) => ({ filePath: item.change.filePath, ...diffStats(item.change.oldContent, item.change.newContent) }))}
      onOpenChange={(filePath) => {
        const item = pendingModifiedFiles.find((entry) => entry.change.filePath === filePath);
        if (item) onMessage({ type: 'open-diff', change: item.change });
      }}
      onShowContext={toggleContext}
      onCompress={() => onMessage({ type: 'compress-context' })}
    />}
  </div>;
};

const FileBadge: React.FC<{ name: string }> = ({ name }) => {
  const extension = (name.split('.').pop() || '').toLowerCase();
  const family = /^(ts|tsx|mts|cts)$/.test(extension) ? 'ts' : /^(js|jsx|mjs|cjs)$/.test(extension) ? 'js' : /^(cs|csproj|sln|razor|cshtml)$/.test(extension) ? 'cs'
    : /^(json|yml|yaml|toml|xml|config|props)$/.test(extension) ? 'data' : /^(css|scss|less|html|htm|vue|svelte)$/.test(extension) ? 'web' : /^(md|mdx|txt)$/.test(extension) ? 'doc' : /^(py)$/.test(extension) ? 'py' : 'other';
  return <span className={`file-badge file-badge-${family}`} aria-hidden="true">{extension.slice(0, 4) || 'file'}</span>;
};

interface FileChangeCardProps {
  change: FileChange;
  decision?: 'kept' | 'skipped' | 'undone';
  onOpen: () => void;
  onOpenDiff: () => void;
  onUndo: () => void;
  onDecision: (decision: 'kept' | 'skipped') => void;
}

const FileChangeCard: React.FC<FileChangeCardProps> = ({ change, decision, onOpen, onOpenDiff, onUndo, onDecision }) => {
  const { t } = useI18n();
  const { added, removed } = useMemo(() => diffCounts(change.oldContent, change.newContent), [change.oldContent, change.newContent]);
  const [showDiff, setShowDiff] = useState(added + removed <= 60);
  const [maximizeDiff, setMaximizeDiff] = useState(false);
  const fileName = baseName(change.filePath);
  const folderName = folderOf(change.filePath);
  return (
    <div className={`change-card${decision ? ` change-decided change-${decision}` : ''}`}>
      <div className="change-head">
        <button className="change-file" onClick={onOpen} title={t('settings.openFile')}>
          <FileBadge name={fileName} />
          <span className="change-path"><strong>{fileName}</strong><small>{folderName || t('settings.workspaceRoot')}</small></span>
        </button>
        <span className="diff-stat"><b>+{added}</b><i>−{removed}</i></span>
        <div className="change-tools">
          <IconButton label={t('settings.openFile')} onClick={onOpen}><IconExternal size={14} /></IconButton>
          <IconButton label={t('change.openDiff')} onClick={onOpenDiff}><IconDiff size={14} /></IconButton>
          {showDiff && <IconButton label={t('settings.maximizeDiff')} onClick={() => setMaximizeDiff(true)}><IconMaximize size={13} /></IconButton>}
          <IconButton label={showDiff ? t('settings.hideDiff') : t('settings.showDiff')} onClick={() => setShowDiff((value) => !value)} pressed={showDiff}><IconChevronDown size={14} className={showDiff ? 'rotate-180' : ''} /></IconButton>
        </div>
      </div>
      {showDiff && (
        <div className={`diff-view diff-compact${maximizeDiff ? ' diff-maximized' : ''}`}>
          {maximizeDiff && (
            <div className="diff-maximized-head">
              <FileBadge name={fileName} /><strong>{fileName}</strong><span className="diff-stat"><b>+{added}</b><i>−{removed}</i></span>
              <IconButton label={t('settings.restoreDiff')} onClick={() => setMaximizeDiff(false)}><IconMinimize size={14} /></IconButton>
            </div>
          )}
          <DiffBody oldContent={change.oldContent} newContent={change.newContent} limit={maximizeDiff ? 2000 : 160} />
        </div>
      )}
      <div className="change-foot">
        <span className="change-summary">{change.created ? t('settings.newFileCreated') : change.newContent === '' ? t('change.deleted') : t('settings.fileUpdated')}</span>
        {!decision ? (
          <div className="change-decisions">
            <button className="btn btn-quiet btn-small" onClick={onUndo} title={t('change.undoTitle')}><IconUndo size={13} />{t('change.undo')}</button>
            <button className="btn btn-quiet btn-small" onClick={() => onDecision('skipped')} title={t('change.dismissTitle')}>{t('change.dismiss')}</button>
            <button className="btn btn-primary btn-small" onClick={() => onDecision('kept')}><IconCheck size={13} />{t('change.keep')}</button>
          </div>
        ) : (
          <div className="change-decisions">
            <span className={`decision-pill decision-${decision}`}>{t(`change.decision.${decision}`)}</span>
            {decision === 'undone' && <button className="btn btn-quiet btn-small" onClick={onOpen}>{t('settings.openRestoredFile')}</button>}
          </div>
        )}
      </div>
    </div>
  );
};
