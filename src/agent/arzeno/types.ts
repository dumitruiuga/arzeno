import { IModelProvider } from '../../providers/IModelProvider';
import { TelemetryLog } from '../TelemetryLog';
import { ChatMode, Conversation, FileChange, GenerationMetrics, ToolCall, ToolCallProgress, ToolDefinition } from '../../types';

/** Result of one tool call, as returned to the model and shown in the chat. */
export interface ToolResult {
  success: boolean;
  output: string;
  error?: string;
  change?: FileChange;
  /** Every file a multi-file change (apply_patch) touched; `change` is the first of them. */
  changes?: FileChange[];
  filePath?: string;
  /** Images for the model (data URLs), e.g. browser screenshots; sent only to models that accept images. */
  images?: Array<{ dataUrl: string; caption?: string }>;
}

/** How the agent talks to the host (chat panel or chat participant) while it runs. */
export interface AgentCallbacks {
  onAgentMessage?: (content: string, streaming?: boolean, metrics?: GenerationMetrics) => void;
  onMetrics?: (metrics: GenerationMetrics) => void;
  onThinking?: (content: string, streaming?: boolean) => void;
  /** The tool call the model is still writing (streaming), or undefined once the reply is complete. */
  onToolProgress?: (progress: ToolCallProgress | undefined) => void;
  /** The active goal (marathon mode or the goal tool) while the agent works on it, undefined once it ends or is completed. */
  onGoal?: (goal: string | undefined) => void;
  onToolLog?: (tool: string, content: string, filePath?: string) => void;
  onFileChange?: (change: FileChange) => void;
  onStatus?: (status: 'thinking' | 'tool' | 'idle' | 'error') => void;
  onToolApprovalNeeded?: (toolName: string, parameters: Record<string, any>, meta?: ToolApprovalMeta) => Promise<boolean>;
  /** Multiple-choice question to the user (ask_user). Resolves to the answer text, or undefined if dismissed. */
  onAskUser?: (question: string, options: Array<{ label: string; description?: string }>, multiSelect: boolean) => Promise<string | undefined>;
  onError?: (message: string) => void;
  /** Plan mode: shows the finished plan and resolves with the user's decision (exit_plan_mode). */
  onPlanApproval?: (plan: string) => Promise<{ approved: boolean; feedback?: string }>;
  /** The agent switched mode during a run (e.g. plan approved, now implementing in agent mode). */
  onModeChange?: (mode: ChatMode) => void;
}

export interface ToolApprovalMeta {
  /** The agent classified this call as read-only (no file changes, no state-changing command). */
  readOnly?: boolean;
  /** Human-readable summary of the action for the approval prompt. */
  description?: string;
  /** Proposed file change (computed without writing), so the user can review the diff before approving. */
  preview?: FileChange;
  /** Key for "allow for this session" (e.g. "edits", "run:npm test"); absent when the action must always be confirmed. */
  scopeKey?: string;
  /** Human-readable label for scopeKey, e.g. "`npm test` commands". */
  scopeLabel?: string;
  /** Access outside the workspace (another project, or any folder): always asked, auto-approve does not cover it. */
  crossProject?: boolean;
  /** A destructive command: asked every time, whatever auto-approve, allow rules and session grants say. */
  alwaysAsk?: boolean;
  /** With alwaysAsk: one of the worst commands; the user confirms twice. */
  critical?: boolean;
  /** With alwaysAsk: what makes the command dangerous. */
  riskReason?: string;
  /** Set by the approver when the user denies with instructions; the agent forwards it to the model. */
  feedback?: string;
}

export interface ArzenoAgentOptions {
  provider?: IModelProvider;
  /** Extra tools (MCP servers) and their executor. */
  additionalTools?: ToolDefinition[];
  additionalToolExecutor?: (toolCall: ToolCall) => Promise<ToolResult | undefined>;
  conversationId?: string;
  subagentType?: 'explore' | 'general-purpose';
  /** Where the agent runs (shown to the model), e.g. "VS Code" or "the Arzeno desktop app". */
  hostName?: string;
  /** Other projects open in the app; the agent may read them after the user approves. */
  otherProjects?: () => Array<{ name: string; path: string }>;
  /** This project's earlier conversations (without the current one); gives the model session_search. */
  pastConversations?: () => Conversation[];
  /** Owner of the background commands it starts: a sub-agent gets its parent's, so Stop ends them all. */
  shellOwner?: string;
  /** Ports the app's own server listens on (the web server): the agent must not start servers on them or open them. */
  reservedPorts?: number[];
  /** Told when values were hidden from the model (keys, tokens, personal data), so the user knows what was not sent. */
  onSensitiveNotice?: (message: string) => void;
  /** Append-only JSONL record of tool and model runs (latency, success, tokens, cost); defaults to ~/.arzeno/metrics/. */
  telemetry?: TelemetryLog;
}

/** Output budget for one model reply: a quarter of the context window, between 2K and 32K tokens. */
export function resolveOutputTokenBudget(contextTokens: number): number {
  return Math.min(Math.max(2048, Math.floor(contextTokens * 0.25)), 32768);
}

/**
 * The most lines the model is asked to write in one write_file call when it writes a large file in parts:
 * about 40% of its output budget at ~10 tokens a line (the rest is left for its reasoning and for long
 * lines), rounded to 50, between 150 and 1000 (a larger part loses more when it is cut off, and makes a
 * diff too long to review). 650 lines for a 16K budget (a 64K context).
 */
export function resolveFilePartLines(outputTokens: number): number {
  return Math.min(1000, Math.max(150, Math.round((outputTokens * 0.4) / 10 / 50) * 50));
}
