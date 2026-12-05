// ReviewStore — the single source of truth (specs/architecture.md).
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from './fs.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isCommentable, isCommentableRange, rightLineTexts } from './diff.js';
import type {
  Actor,
  AgentBackend,
  AgentInfo,
  AgentStatus,
  ChangeProposal,
  ChatEvent,
  ChatMessage,
  CursorInput,
  DiffFile,
  FileEntry,
  GitHubContext,
  PendingComment,
  Phase,
  Presence,
  PullRequestInfo,
  ReviewPlan,
  ReviewRecommendation,
  ReviewState,
  ReviewStateSnapshot,
  ReviewNote,
  ReviewMode,
  ReviewTarget,
  Side,
  Submission,
  Warning,
} from '../shared/types.js';
import { commentRef, formatRef } from '../shared/types.js';
import { describeLanguage, languageSetting, languageSettings, looksLikeOtherLanguage, type LanguageSettings } from '../shared/language.js';
import { languageInstructions, reviewModeInstructions } from './agent/prompts.js';
import { truncate } from '../shared/text.js';

const LANGUAGE_NOTE = 'language settings changed';
const REVIEW_MODE_NOTE = 'review mode changed';

type LanguageTags = { conversation: string | null; review: string | null };

interface Persisted {
  version: 1;
  headSha: string;
  mergeBaseSha: string;
  pending: PendingComment[];
  proposals?: ChangeProposal[];
  notes?: ReviewNote[];
  reviewStates: Record<string, { state: ReviewState; by?: Actor }>;
  plan: ReviewPlan | null;
  phase: Phase;
  chat: ChatMessage[];
  agentSessionId: string | null;
  /** Backend that created agentSessionId (absent in state written before #48 → claude). */
  agentSessionBackend?: AgentBackend;
  lastSubmission: Submission | null;
  recommendation?: ReviewRecommendation | null;
  /** Language tags the agent conversation was last instructed with. */
  language?: LanguageTags;
  /** Review mode the agent conversation was last instructed with. */
  reviewMode?: ReviewMode;
}

export class StoreError extends Error {}

const now = () => new Date().toISOString();

/** Open notes are re-sent after every context reset, so the agent's are capped; resolved ones are trimmed oldest first. */
export const MAX_OPEN_NOTES = 30;
const MAX_RESOLVED_NOTES = 20;

/** Events carry pre-serialised JSON so N SSE clients cost one JSON.stringify. */
export class ReviewStore extends EventEmitter<{ state: [string]; chat: [string] }> {
  readonly diffByPath = new Map<string, DiffFile>();
  files: FileEntry[];
  pr: PullRequestInfo | null = null;
  plan: ReviewPlan | null = null;
  phase: Phase = 'preparing';
  presence: Presence = { human: null, agent: null };
  followAgent = true;
  pending: PendingComment[] = [];
  proposals: ChangeProposal[] = [];
  notes: ReviewNote[] = [];
  agent: AgentInfo = { status: 'starting', auth: null, loginInProgress: false, usage: { limits: [] } };
  github: GitHubContext = { auth: null, owner: null, repo: null };
  lastSubmission: Submission | null = null;
  recommendation: ReviewRecommendation | null = null;
  chat: ChatMessage[] = [];
  agentSessionId: string | null = null;
  /** Which backend agentSessionId belongs to (a Claude UUID and an OpenCode `ses_…` are not interchangeable). */
  agentSessionBackend: AgentBackend | null = null;
  /** Human actions since the agent's last turn (specs/sessions/agent-session.md). */
  private activity: string[] = [];
  private emitTimer: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private seq = 0;

  constructor(
    readonly target: ReviewTarget,
    readonly diff: DiffFile[],
    private readonly statePath: string | null,
    /** Resolved at startup; the UI can change it (specs/commands/start.md#言語). */
    public language: LanguageSettings = { conversation: null, review: null },
    /** Resolved at startup; the UI can change it (specs/commands/start.md#レビューモード). */
    public reviewMode: ReviewMode = 'copilot',
  ) {
    super();
    for (const f of diff) this.diffByPath.set(f.path, f);
    this.files = diff.map((f) => {
      return { path: f.path, oldPath: f.oldPath, status: f.status, additions: f.additions, deletions: f.deletions, binary: f.binary, reviewState: 'unvisited' } satisfies FileEntry;
    });
  }

  static statePathFor(gitDir: string, branch: string | null, headSha: string): string {
    const name = (branch ?? `detached-${headSha.slice(0, 12)}`).replace(/[^\w.-]+/g, '_');
    return join(gitDir, 'backcourt-duo', `${name}.json`);
  }

  // ------------------------------------------------------------ snapshot / events

  get warnings(): Warning[] {
    const w: Warning[] = [];
    if (this.pr) {
      if (this.pr.headSha !== this.target.headSha) {
        w.push({ code: 'head-mismatch', message: `PR #${this.pr.number} head is ${this.pr.headSha.slice(0, 7)} but local head is ${this.target.headSha.slice(0, 7)} — push your branch, or comments may land on the wrong lines.` });
      }
      const base = this.target.base.replace(/^origin\//, '');
      if (this.pr.baseRef !== base) {
        w.push({ code: 'base-mismatch', message: `PR #${this.pr.number} targets ${this.pr.baseRef}, but this diff is against ${this.target.base}. Restart with --base origin/${this.pr.baseRef} to match GitHub.` });
      }
    } else if (this.github.auth?.ready) {
      w.push({ code: 'no-pr', message: 'No open pull request found for this branch — Submit is disabled. Create one (gh pr create) or pass --pr <number>.' });
    }
    const review = this.language.review;
    const off = review ? this.pending.filter((c) => looksLikeOtherLanguage(c.body, review.tag)) : [];
    if (review && off.length) w.push({ code: 'review-language', message: `${off.length} pending comment${off.length === 1 ? ' seems' : 's seem'} not to be in ${review.name}, the review language (${off.map((c) => c.id).join(', ')}).` });
    if (this.target.uncommitted) w.push({ code: 'uncommitted', message: 'Including uncommitted changes: comments on those lines cannot be posted.' });
    return w;
  }

  snapshot(): ReviewStateSnapshot {
    return {
      target: this.target,
      pr: this.pr,
      files: this.files,
      plan: this.plan,
      phase: this.phase,
      presence: this.presence,
      followAgent: this.followAgent,
      pending: this.pending,
      proposals: this.proposals,
      notes: this.notes,
      agent: this.agent,
      github: this.github,
      lastSubmission: this.lastSubmission,
      recommendation: this.recommendation,
      language: this.language,
      reviewMode: this.reviewMode,
      warnings: this.warnings,
    };
  }

  /** Coalesce state broadcasts (presence updates can be chatty). */
  changed(opts: { persist?: boolean } = {}): void {
    if (!this.emitTimer) {
      this.emitTimer = setTimeout(() => {
        this.emitTimer = null;
        this.emit('state', JSON.stringify(this.snapshot()));
      }, 30);
    }
    if (opts.persist !== false) this.scheduleSave();
  }

  // ------------------------------------------------------------ persistence

  async load(): Promise<boolean> {
    if (!this.statePath) return false;
    let data: Persisted;
    try {
      data = JSON.parse(await readFile(this.statePath, 'utf8')) as Persisted;
    } catch {
      return false;
    }
    if (data.version !== 1) return false;
    // Pending comments survive only if their lines still exist in this diff.
    this.pending = data.pending.filter((c) => this.validateLocation(c.path, c.side, c.line, c.startLine) === null);
    // Proposals survive only if the lines they replace are unchanged.
    this.proposals = (data.proposals ?? []).filter(
      (p) => this.validateLocation(p.path, 'RIGHT', p.endLine, p.startLine) === null && rightLineTexts(this.diffByPath.get(p.path)!, p.startLine, p.endLine).join('\n') === p.original.join('\n'),
    );
    // Notes are conversation memory, not line anchors: they survive a branch change as they are.
    this.notes = data.notes ?? [];
    for (const f of this.files) {
      const rs = data.reviewStates[f.path];
      if (rs) {
        f.reviewState = rs.state;
        if (rs.by) f.reviewedBy = rs.by;
      }
    }
    this.plan = data.plan;
    this.phase = data.phase;
    this.chat = data.chat.map((m) => (m.streaming ? { ...m, streaming: false } : m));
    this.lastSubmission = data.lastSubmission;
    // The agent conversation and its verdict only carry over if the code under review is unchanged.
    const sameCode = data.headSha === this.target.headSha && data.mergeBaseSha === this.target.mergeBaseSha;
    this.agentSessionId = sameCode ? data.agentSessionId : null;
    this.agentSessionBackend = sameCode && data.agentSessionId ? (data.agentSessionBackend ?? 'claude') : null;
    this.recommendation = sameCode ? (data.recommendation ?? null) : null;
    // A resumed conversation may have been held in other languages: tell the agent once, on its next turn.
    const was = data.language ?? { conversation: null, review: null };
    const tags = this.languageTags();
    if (this.agentSessionId && (was.conversation !== tags.conversation || was.review !== tags.review)) {
      this.logActivity(`${LANGUAGE_NOTE} since this conversation started (${describeLanguage(this.language)}); follow the Language section of your instructions from now on`);
    }
    if (this.agentSessionId && data.reviewMode && data.reviewMode !== this.reviewMode) {
      this.logActivity(`${REVIEW_MODE_NOTE} since this conversation started (${this.reviewMode}); follow the Review Mode section of your instructions from now on`);
    }
    if (!this.agentSessionId && this.chat.length) {
      this.chat.push(this.makeMessage('system', 'The branch changed since the last session; the agent starts a fresh conversation (pending comments were kept where lines still match).'));
    }
    return true;
  }

  private scheduleSave(): void {
    if (!this.statePath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, 500);
  }

  async save(): Promise<void> {
    if (!this.statePath) return;
    const data: Persisted = {
      version: 1,
      headSha: this.target.headSha,
      mergeBaseSha: this.target.mergeBaseSha,
      pending: this.pending,
      proposals: this.proposals,
      notes: this.notes,
      reviewStates: Object.fromEntries(
        this.files.filter((f) => f.reviewState !== 'unvisited').map((f) => [f.path, f.reviewedBy ? { state: f.reviewState, by: f.reviewedBy } : { state: f.reviewState }]),
      ),
      plan: this.plan,
      phase: this.phase,
      chat: this.chat.slice(-500),
      agentSessionId: this.agentSessionId,
      ...(this.agentSessionBackend ? { agentSessionBackend: this.agentSessionBackend } : {}),
      lastSubmission: this.lastSubmission,
      recommendation: this.recommendation,
      language: this.languageTags(),
      reviewMode: this.reviewMode,
    };
    await writeFileAtomic(this.statePath, JSON.stringify(data));
  }

  /**
   * Switch languages from the UI; `undefined` keeps a side, `null` unsets it (review then follows chat).
   * The running agent's system prompt keeps the old Language section until a restart, so the new one reaches it
   * via the activity log — one note, replacing any earlier one not yet delivered.
   */
  setLanguage(patch: { conversation?: string | null | undefined; review?: string | null | undefined }): void {
    const cur = this.language;
    const conversation = patch.conversation === undefined ? (cur.conversation?.tag ?? null) : patch.conversation;
    const review = patch.review === undefined ? (cur.review && cur.review.source !== 'chat' ? cur.review.tag : null) : patch.review;
    this.language = languageSettings(conversation ? languageSetting(conversation, 'ui') : null, review ? languageSetting(review, 'ui') : null);
    this.activity = this.activity.filter((l) => !l.startsWith(LANGUAGE_NOTE));
    this.logActivity(`${LANGUAGE_NOTE} (${describeLanguage(this.language)}); follow this instead of the Language section of your instructions:\n${languageInstructions(this.language)}`);
    this.system(`🌐 Language switched: ${describeLanguage(this.language)}.`);
    this.changed();
  }

  private languageTags(): LanguageTags {
    return { conversation: this.language.conversation?.tag ?? null, review: this.language.review?.tag ?? null };
  }

  /**
   * Switch the review mode from the UI.
   * The running agent's system prompt keeps the old Review Mode section until a restart, so the new one reaches it
   * via the activity log — one note, replacing any earlier one not yet delivered.
   */
  setReviewMode(mode: ReviewMode): void {
    if (mode === this.reviewMode) return;
    this.reviewMode = mode;
    this.activity = this.activity.filter((l) => !l.startsWith(REVIEW_MODE_NOTE));
    this.logActivity(`${REVIEW_MODE_NOTE} (${mode}); follow this instead of the Review Mode section of your instructions:\n${reviewModeInstructions(mode)}`);
    this.system(`🧭 Review mode switched: ${mode}.`);
    this.changed();
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.save();
  }

  // ------------------------------------------------------------ activity log for the agent

  logActivity(line: string): void {
    this.activity.push(line);
    if (this.activity.length > 50) this.activity.splice(0, this.activity.length - 50);
  }

  drainActivity(): string[] {
    const a = this.activity;
    this.activity = [];
    return a;
  }

  // ------------------------------------------------------------ files / presence

  requireFile(path: string): FileEntry {
    const f = this.files.find((x) => x.path === path);
    if (!f) throw new StoreError(`"${path}" is not part of this diff. Changed files: ${this.files.map((x) => x.path).join(', ')}`);
    return f;
  }

  setReviewState(path: string, state: ReviewState, by: Actor): void {
    const f = this.requireFile(path);
    if (f.reviewState === state) return;
    f.reviewState = state;
    if (state === 'reviewed') f.reviewedBy = by;
    else delete f.reviewedBy;
    if (by === 'human') this.logActivity(`marked ${formatRef({ path })} as ${state}`);
    this.changed();
  }

  setCursor(who: Actor, cursor: CursorInput | null): void {
    const prev = this.presence[who];
    if (cursor) {
      const f = this.requireFile(cursor.path);
      if (who === 'agent' && f.reviewState === 'unvisited') f.reviewState = 'in-progress';
      if (who === 'human' && prev?.path !== cursor.path) this.logActivity(`opened ${formatRef({ path: cursor.path })}`);
    }
    // A single start line means a one-line range, whoever sets it.
    const next = cursor ? { ...cursor, endLine: cursor.endLine ?? cursor.startLine, at: now() } : null;
    this.presence = { ...this.presence, [who]: next };
    // Presence is not persisted; only the agent's in-progress promotion is.
    this.changed({ persist: who === 'agent' && prev?.path !== cursor?.path });
  }

  setFollowAgent(v: boolean): void {
    this.followAgent = v;
    this.changed({ persist: false });
  }

  setPlan(plan: Omit<ReviewPlan, 'createdAt'>): ReviewPlan {
    const known = new Set(this.files.map((f) => f.path));
    const unknown = plan.files.filter((p) => !known.has(p.path)).map((p) => p.path);
    if (unknown.length) throw new StoreError(`unknown paths in plan: ${unknown.join(', ')}`);
    const listed = new Set(plan.files.map((p) => p.path));
    // Files the agent left out are appended as low priority so nothing is silently skipped.
    const rest = this.files.filter((f) => !listed.has(f.path)).map((f) => ({ path: f.path, priority: 'low' as const, note: '(not prioritised by the agent)' }));
    this.plan = { summary: plan.summary, files: [...plan.files, ...rest], createdAt: now() };
    if (this.phase === 'preparing') this.phase = 'walkthrough';
    this.changed();
    return this.plan;
  }

  setPhase(phase: Phase): void {
    this.phase = phase;
    this.changed();
  }

  /** Status transitions replace the error: it is set exactly when given. */
  setAgentStatus(status: AgentStatus, error?: string): void {
    const { error: _old, ...rest } = this.agent;
    this.agent = error === undefined ? { ...rest, status } : { ...rest, status, error };
    this.changed({ persist: false });
  }

  setAgent(patch: Partial<Omit<AgentInfo, 'status' | 'error'>>): void {
    this.agent = { ...this.agent, ...patch };
    this.changed({ persist: false });
  }

  // ------------------------------------------------------------ pending comments

  /** Returns an error message, or null when the location is commentable on GitHub. */
  validateLocation(path: string, side: Side, line: number, startLine?: number): string | null {
    const file = this.diffByPath.get(path);
    if (!file) return `"${path}" is not part of this diff`;
    if (file.binary) return `"${path}" is binary`;
    if (!Number.isInteger(line) || line < 1) return 'line must be a positive integer';
    if (startLine !== undefined) {
      if (startLine > line) return 'startLine must be <= line';
      if (!isCommentableRange(file, side, startLine, line)) return `lines ${startLine}-${line} (${side}) are not both inside the same diff hunk of ${path}`;
      return null;
    }
    if (!isCommentable(file, side, line)) {
      return `line ${line} (${side}) of ${path} is not inside a diff hunk; GitHub only accepts comments on changed lines and their surrounding context. Use get_file_diff to pick a line.`;
    }
    return null;
  }

  addPending(input: { path: string; side?: Side | undefined; line: number; startLine?: number | undefined; body: string; author: Actor }): PendingComment {
    const side = input.side ?? 'RIGHT';
    const body = requireText(input.body, 'comment body');
    const err = this.validateLocation(input.path, side, input.line, input.startLine);
    if (err) throw new StoreError(err);
    const startLine = input.startLine !== undefined && input.startLine !== input.line ? input.startLine : undefined;
    const c: PendingComment = { id: `c_${++this.seq}_${randomUUID().slice(0, 6)}`, path: input.path, side, line: input.line, startLine, body, author: input.author, createdAt: now(), updatedAt: now() };
    this.pending = [...this.pending, c];
    if (input.author === 'human') this.logActivity(`added pending comment ${c.id} on ${formatRef(commentRef(c))}: "${truncate(body, 120)}"`);
    this.changed();
    return c;
  }

  updatePending(id: string, body: string, by: Actor): PendingComment {
    const c = this.pending.find((x) => x.id === id);
    if (!c) throw new StoreError(`no pending comment ${id}`);
    const text = requireText(body, 'comment body');
    const next: PendingComment = { ...c, body: text, updatedAt: now() };
    if (by === 'human' && c.author === 'agent') next.editedByHuman = true;
    this.pending = this.pending.map((x) => (x.id === id ? next : x));
    if (by === 'human') this.logActivity(`edited pending comment ${id}: "${truncate(text, 120)}"`);
    this.changed();
    return next;
  }

  deletePending(id: string, by: Actor): PendingComment {
    const c = this.pending.find((x) => x.id === id);
    if (!c) throw new StoreError(`no pending comment ${id}`);
    this.pending = this.pending.filter((x) => x.id !== id);
    if (by === 'human') this.logActivity(`deleted pending comment ${id} (${c.author}) on ${formatRef(commentRef(c))}`);
    this.changed();
    return c;
  }

  // ------------------------------------------------------------ change proposals (never applied to files)

  addProposal(input: { path: string; startLine: number; endLine?: number | undefined; replacement: string; note: string }): ChangeProposal {
    const endLine = input.endLine ?? input.startLine;
    const err = this.validateLocation(input.path, 'RIGHT', endLine, input.startLine);
    if (err) throw new StoreError(`${err} (proposals use new-file R line numbers)`);
    const original = rightLineTexts(this.diffByPath.get(input.path)!, input.startLine, endLine);
    const replacement = input.replacement === '' ? [] : input.replacement.replace(/\n$/, '').split('\n');
    const p: ChangeProposal = { id: `p_${++this.seq}_${randomUUID().slice(0, 6)}`, path: input.path, startLine: input.startLine, endLine, original, replacement, note: input.note.trim(), createdAt: now() };
    this.proposals = [...this.proposals, p];
    this.changed();
    return p;
  }

  private takeProposal(id: string): ChangeProposal {
    const p = this.proposals.find((x) => x.id === id);
    if (!p) throw new StoreError(`no change proposal ${id}`);
    this.proposals = this.proposals.filter((x) => x.id !== id);
    return p;
  }

  removeProposal(id: string, by: Actor): ChangeProposal {
    const p = this.takeProposal(id);
    if (by === 'human') this.logActivity(`dismissed change proposal ${id} on ${formatRef(p)}`);
    this.changed();
    return p;
  }

  /** Turn a proposal into a pending comment with a GitHub suggestion block (the human's call). */
  stageProposal(id: string): PendingComment {
    const p = this.proposals.find((x) => x.id === id);
    if (!p) throw new StoreError(`no change proposal ${id}`);
    const code = p.replacement.join('\n');
    const fence = '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    const c = this.addPending({ path: p.path, line: p.endLine, startLine: p.startLine, body: `${p.note}\n\n${fence}suggestion\n${code}${code ? '\n' : ''}${fence}`, author: 'agent' });
    this.takeProposal(id); // addPending already broadcast; this rides the same coalesced emit
    this.logActivity(`staged change proposal ${id} as pending comment ${c.id}`);
    return c;
  }

  // ------------------------------------------------------------ notes (論点メモ)

  get openNotes(): ReviewNote[] {
    return this.notes.filter((n) => !n.resolved);
  }

  private requireNote(id: string): ReviewNote {
    const n = this.notes.find((x) => x.id === id);
    if (!n) throw new StoreError(`no note ${id}`);
    return n;
  }

  addNote(input: { text: string; path?: string | undefined; startLine?: number | undefined; endLine?: number | undefined; author: Actor }): ReviewNote {
    const text = requireText(input.text, 'note');
    // Caps the agent's note-taking; the human's notes are never refused.
    if (input.author === 'agent' && this.openNotes.length >= MAX_OPEN_NOTES) {
      throw new StoreError(`${MAX_OPEN_NOTES} notes are open; resolve or delete some first`);
    }
    if (input.path !== undefined) this.requireFile(input.path);
    const ref = input.path === undefined ? undefined : { path: input.path, startLine: input.startLine, endLine: input.endLine ?? input.startLine };
    const at = now();
    const n: ReviewNote = { id: `n_${++this.seq}_${randomUUID().slice(0, 6)}`, text, ref, author: input.author, resolved: false, createdAt: at, updatedAt: at };
    this.notes = [...this.notes, n];
    if (input.author === 'human') this.logActivity(`added note ${n.id}${ref ? ` on ${formatRef(ref)}` : ''}: "${truncate(text, 120)}"`);
    this.changed();
    return n;
  }

  updateNote(id: string, patch: { text?: string | undefined; resolved?: boolean | undefined }, by: Actor): ReviewNote {
    const n = this.requireNote(id);
    const next: ReviewNote = {
      ...n,
      ...(patch.text !== undefined ? { text: requireText(patch.text, 'note') } : {}),
      ...(patch.resolved !== undefined ? { resolved: patch.resolved } : {}),
      updatedAt: now(),
    };
    const notes = this.notes.map((x) => (x.id === id ? next : x));
    this.notes = next.resolved && !n.resolved ? trimResolved(notes) : notes;
    if (by === 'human') {
      if (patch.text !== undefined) this.logActivity(`edited note ${id}: "${truncate(next.text, 120)}"`);
      if (patch.resolved !== undefined && patch.resolved !== n.resolved) this.logActivity(`${patch.resolved ? 'resolved' : 'reopened'} note ${id}`);
    }
    this.changed();
    return next;
  }

  deleteNote(id: string, by: Actor): ReviewNote {
    const n = this.requireNote(id);
    this.notes = this.notes.filter((x) => x.id !== id);
    if (by === 'human') this.logActivity(`deleted note ${id}: "${truncate(n.text, 80)}"`);
    this.changed();
    return n;
  }

  // ------------------------------------------------------------ recommendation / submit

  setRecommendation(input: ReviewRecommendation): void {
    this.recommendation = { event: input.event, body: requireText(input.body, 'summary body') };
    this.changed();
  }

  /** The submission-completed transition: everything scoped to one review round is reset here. */
  completeSubmission(sub: Submission): void {
    this.pending = [];
    this.recommendation = null;
    this.lastSubmission = sub;
    this.phase = 'idle';
    this.changed();
  }

  // ------------------------------------------------------------ chat

  makeMessage(role: ChatMessage['role'], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    return { id: `m_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`, role, text, at: now(), ...extra };
  }

  appendChat(msg: ChatMessage): ChatMessage {
    this.chat.push(msg);
    if (this.chat.length > 2000) this.chat.splice(0, this.chat.length - 2000);
    this.emitChat({ type: 'append', message: msg });
    if (!msg.streaming) this.scheduleSave();
    return msg;
  }

  /** A system line in the chat (shown to the human, not sent to the agent). */
  system(text: string): ChatMessage {
    return this.appendChat(this.makeMessage('system', text));
  }

  /** Streaming targets are almost always the newest messages: search from the end. */
  private chatIndex(id: string): number {
    return this.chat.findLastIndex((m) => m.id === id);
  }

  chatDelta(id: string, text: string): void {
    const m = this.chat[this.chatIndex(id)];
    if (!m) return;
    m.text += text;
    this.emitChat({ type: 'delta', id, text });
  }

  updateChat(id: string, patch: Partial<ChatMessage>): void {
    const idx = this.chatIndex(id);
    if (idx < 0) return;
    const m = { ...this.chat[idx]!, ...patch };
    this.chat[idx] = m;
    this.emitChat({ type: 'update', message: m });
    this.scheduleSave();
  }

  private emitChat(e: ChatEvent): void {
    this.emit('chat', JSON.stringify(e));
  }

  get reviewedCount(): number {
    return this.files.filter((f) => f.reviewState === 'reviewed').length;
  }

  setAgentSessionId(id: string | null, backend: AgentBackend = 'claude'): void {
    const nextBackend = id ? backend : null;
    if (this.agentSessionId === id && this.agentSessionBackend === nextBackend) return;
    this.agentSessionId = id;
    this.agentSessionBackend = nextBackend;
    this.scheduleSave();
  }

  /** The saved conversation id, only for the backend that created it. */
  resumeIdFor(backend: AgentBackend): string | null {
    return this.agentSessionBackend === backend ? this.agentSessionId : null;
  }
}

/** Resolved notes are history: keep only the latest MAX_RESOLVED_NOTES (by when they were resolved). */
function trimResolved(notes: ReviewNote[]): ReviewNote[] {
  const resolved = notes.filter((n) => n.resolved).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  if (resolved.length <= MAX_RESOLVED_NOTES) return notes;
  const drop = new Set(resolved.slice(0, resolved.length - MAX_RESOLVED_NOTES).map((n) => n.id));
  return notes.filter((n) => !drop.has(n.id));
}

function requireText(s: string, what: string): string {
  const text = s.trim();
  if (!text) throw new StoreError(`${what} is empty`);
  return text;
}
