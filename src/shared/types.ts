// Protocol types shared by the Node server and the SolidJS UI.
// Keep this file free of runtime dependencies (types + tiny pure helpers only).
import type { LanguageSettings } from './language.js';

export type Side = 'LEFT' | 'RIGHT';

export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied';

export type DiffLineKind = 'context' | 'add' | 'del';

export interface DiffLine {
  kind: DiffLineKind;
  /** Line number in the old file (absent for additions). */
  oldLine?: number;
  /** Line number in the new file (absent for deletions). */
  newLine?: number;
  text: string;
  /** "\ No newline at end of file" follows this line. */
  noNewline?: boolean;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  section: string;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldPath?: string | undefined;
  status: FileStatus;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export type ReviewState = 'unvisited' | 'in-progress' | 'reviewed';

export interface FileEntry {
  path: string;
  oldPath?: string | undefined;
  status: FileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  reviewState: ReviewState;
  reviewedBy?: Actor;
}

export type Actor = 'human' | 'agent';

export interface Cursor {
  path: string;
  startLine?: number | undefined;
  endLine?: number | undefined;
  side?: Side | undefined;
  note?: string | undefined;
  at: string;
}

export type CursorInput = Omit<Cursor, 'at'>;

export interface Presence {
  human: Cursor | null;
  agent: Cursor | null;
}

export type Priority = 'high' | 'medium' | 'low';

export interface PlanItem {
  path: string;
  priority: Priority;
  note: string;
}

export interface ReviewPlan {
  summary: string;
  files: PlanItem[];
  createdAt: string;
}

export type Phase = 'preparing' | 'walkthrough' | 'wrapup' | 'idle';

export interface PendingComment {
  id: string;
  path: string;
  side: Side;
  line: number;
  startLine?: number | undefined;
  body: string;
  author: Actor;
  editedByHuman?: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * A code change the agent proposes, shown inline in the diff. It is never applied to the working tree
 * (the agent is read-only); the human can stage it as a GitHub suggestion comment or dismiss it.
 */
export interface ChangeProposal {
  id: string;
  path: string;
  /** New-file (RIGHT) line range the proposal replaces; both ends in one diff hunk. */
  startLine: number;
  endLine: number;
  /** Current text of those lines, captured from the diff when proposed. */
  original: string[];
  /** Proposed lines (empty = delete the range). */
  replacement: string[];
  note: string;
  createdAt: string;
}

/**
 * A discussion point or memo that outlives the agent conversation (specs/architecture.md#論点メモ): concerns raised,
 * the human's decisions ("X is intentional"), things to compare later. Either side can write, edit and resolve it.
 */
export interface ReviewNote {
  id: string;
  text: string;
  /** Location the note is about, if any. */
  ref?: Ref | undefined;
  author: Actor;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestInfo {
  number: number;
  url: string;
  title: string;
  body: string;
  baseRef: string;
  headRef: string;
  headSha: string;
  author: string;
  draft: boolean;
}

export interface ReviewTarget {
  base: string;
  baseSha: string;
  head: string;
  headSha: string;
  mergeBaseSha: string;
  uncommitted: boolean;
  branch: string | null;
  repoRoot: string;
  repoName: string;
}

export type AgentAuthMode = 'claude-code' | 'api-key';
/**
 * Which agent runtime drives the review. Claude (Claude Agent SDK) is the default;
 * OpenCode and pi are driven through their CLIs + an MCP connection back to this server.
 */
export type AgentBackend = 'claude' | 'opencode' | 'pi';
/** How the Claude account email is shown (`privacy.account`). */
export type AccountDisplay = 'hide' | 'mask' | 'show';

export interface AgentAuthSummary {
  mode: AgentAuthMode | 'opencode' | 'pi';
  ready: boolean;
  method?: string;
  account?: string;
  subscription?: string;
  binary?: string;
  hint?: string;
  warnings: string[];
}

export interface GitHubAuthSummary {
  ready: boolean;
  source?: 'GH_TOKEN' | 'GITHUB_TOKEN' | 'gh';
  host: string;
  login?: string;
  hint?: string;
}

export type AgentStatus = 'disabled' | 'starting' | 'thinking' | 'waiting' | 'error' | 'stopped' | 'signed-out';

export interface AgentInfo {
  status: AgentStatus;
  /** Which backend is running this session (`claude` when unset, for state saved before #48). */
  backend?: AgentBackend | undefined;
  auth: AgentAuthSummary | null;
  error?: string;
  model?: string;
  /** Models the agent can switch to (from the SDK's `supportedModels()`), once the session is up. */
  models?: ModelOption[];
  /** Reasoning effort for the next turns; unset = the model's default. */
  effort?: EffortLevel | undefined;
  loginInProgress: boolean;
  /** What the agent has used / has left, refreshed every turn (specs/sessions/agent-session.md#残量の表示). */
  usage: AgentUsage;
}

export interface AgentUsage {
  /** Context window fill after the last turn. */
  context?: { used: number; max: number } | undefined;
  /** Plan rate-limit windows (Claude subscription only), one per window kind, in arrival order. */
  limits: RateLimitWindow[];
  /** Total cost of this agent session so far (USD); API-key auth only (a subscription is not billed per call). */
  costUSD?: number | undefined;
}

/** One plan rate-limit window, from the SDK's `rate_limit_event`. */
export interface RateLimitWindow {
  /** `five_hour`, `seven_day`, `seven_day_opus`, … (the SDK's `rateLimitType`). */
  kind: string;
  status: 'allowed' | 'allowed_warning' | 'rejected';
  /** Fraction of the window used, 0–1 (can run past 1). */
  utilization: number;
  /** When the window resets, epoch ms. */
  resetsAt?: number | undefined;
}

/** How hard the agent thinks (the SDK's `effort` / `/effort`). */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export interface ModelOption {
  /** What `setModel()` takes, e.g. an alias like `sonnet`. */
  value: string;
  /** The model id the alias resolves to (what the SDK reports after init). */
  resolvedModel?: string | undefined;
  displayName: string;
  description: string;
  /** Effort levels this model accepts; absent or empty = the model has no effort control. */
  supportedEffortLevels?: EffortLevel[] | undefined;
}

export interface Submission {
  url: string;
  at: string;
  count: number;
  event: ReviewEvent;
}

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

/** How the agent conducts the review: `copilot` focuses on risks/findings to save time; `teacher` explains changes carefully. */
export const REVIEW_MODES = ['copilot', 'teacher'] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];

/** The agent's suggested verdict and summary; the Submit dialog opens with it (specs/sessions/github.md). */
export interface ReviewRecommendation {
  event: ReviewEvent;
  body: string;
}

export interface Warning {
  code: string;
  message: string;
}

export interface GitHubContext {
  auth: GitHubAuthSummary | null;
  owner: string | null;
  repo: string | null;
}

export interface ReviewStateSnapshot {
  target: ReviewTarget;
  pr: PullRequestInfo | null;
  files: FileEntry[];
  plan: ReviewPlan | null;
  phase: Phase;
  presence: Presence;
  followAgent: boolean;
  pending: PendingComment[];
  proposals: ChangeProposal[];
  notes: ReviewNote[];
  agent: AgentInfo;
  github: GitHubContext;
  lastSubmission: Submission | null;
  recommendation: ReviewRecommendation | null;
  /** Chat and review (GitHub) languages; resolved at startup, switchable from the UI (specs/commands/start.md#言語). */
  language: LanguageSettings;
  /** Review mode; resolved at startup, switchable from the UI (specs/commands/start.md#レビューモード). */
  reviewMode: ReviewMode;
  warnings: Warning[];
}

// ---------------------------------------------------------------- chat

export type ChatRole = 'human' | 'agent' | 'system' | 'tool';

export interface ChatMessage {
  id: string;
  role: ChatRole;
  /** Markdown text (agent/human), or a one-line summary (tool/system). */
  text: string;
  at: string;
  /** Agent message still streaming. */
  streaming?: boolean;
  /** For tool rows: a one-line summary, optionally linking to a location. */
  tool?: { summary: string; ref?: Ref | undefined; isError?: boolean };
}

export type ChatEvent =
  | { type: 'append'; message: ChatMessage }
  | { type: 'delta'; id: string; text: string }
  | { type: 'update'; message: ChatMessage };

export interface HelloEvent {
  version: string;
  bootId: string;
}

// ---------------------------------------------------------------- references

/** `@path/to/file.ts#L10-L20` — the shared reference format for humans and the agent. */
export const REF_PATTERN = /@([A-Za-z0-9_][A-Za-z0-9_./\-]*[A-Za-z0-9_])(?:#L(\d+)(?:-L?(\d+))?)?/g;

export interface Ref {
  path: string;
  startLine?: number | undefined;
  endLine?: number | undefined;
}

/** The location a pending comment covers, as a shared reference. */
export function commentRef(c: Pick<PendingComment, 'path' | 'line' | 'startLine'>): Ref {
  return { path: c.path, startLine: c.startLine ?? c.line, endLine: c.line };
}

export function formatRef(ref: Ref): string {
  if (ref.startLine === undefined) return `@${ref.path}`;
  if (ref.endLine === undefined || ref.endLine === ref.startLine) return `@${ref.path}#L${ref.startLine}`;
  return `@${ref.path}#L${ref.startLine}-L${ref.endLine}`;
}

export function parseRefs(text: string): Array<{ index: number; length: number; ref: Ref }> {
  const out: Array<{ index: number; length: number; ref: Ref }> = [];
  for (const m of text.matchAll(REF_PATTERN)) {
    const path = m[1];
    if (path === undefined || !path.includes('.') && !path.includes('/')) continue;
    const ref: Ref = { path };
    if (m[2] !== undefined) ref.startLine = Number(m[2]);
    if (m[3] !== undefined) ref.endLine = Number(m[3]);
    out.push({ index: m.index, length: m[0].length, ref });
  }
  return out;
}
