// pi backend — one long-lived `pi --mode rpc` child, with the duo tools reached over MCP
// (specs/sessions/agent-pi.md). Claude stays the default; this file is only used with `--agent pi`.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ReviewStore } from '../store.js';
import { CommandNotFoundError, run, which } from '../exec.js';
import { handoffMessage, kickoffPrompt, reviewSystemPrompt, wrapHumanMessage } from './prompts.js';
import { describeTool } from './toolSummary.js';
import { DUO_SERVER } from './tools.js';
import { DUO_MCP_INSTRUCTIONS } from './mcp.js';
import type { AgentRuntime } from './backend.js';
import { compact } from './usage.js';
import { EFFORT_LEVELS, type AgentAuthSummary, type AgentStatus, type ChatMessage, type EffortLevel, type ModelOption, type Phase } from '../../shared/types.js';

const DEBUG = Boolean(process.env['BACKCOURT_DUO_DEBUG']);
/** Kill switch for the context reset (specs/sessions/agent-session.md#コンテキストのリセット). */
const CONTEXT_RESET = !/^(0|off|false)$/i.test(process.env['BACKCOURT_DUO_CONTEXT_RESET'] ?? '');
/** Prompt size at which the conversation is dropped (same budget as the Claude backend). */
const RESET_AT_TOKENS = 60_000;
/** How long an RPC command may take to answer (a prompt answers once it is accepted, not when the turn ends). */
const RPC_TIMEOUT_MS = 60_000;

/** pi's built-in tools the review agent may use. */
export const PI_READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls'];
/** Removed after every other selection (`--exclude-tools`), so neither settings nor extensions can bring them back. */
export const PI_DENIED_TOOLS = ['bash', 'powershell', 'edit', 'write', 'codemode', 'tool_search'];
/** Conversations live here instead of ~/.pi/agent/sessions, so they stay out of the user's own pi history. */
export const PI_SESSION_DIR = join(homedir(), '.backcourt-duo', 'pi-sessions');
const PROMPT_FILE = 'review-system-prompt.md';
const EXTENSION_FILE = 'duo-mcp.mjs';

interface Progress {
  phase: Phase;
  reviewed: number;
}

export interface PiSessionOptions {
  model?: string | undefined;
  effort?: EffortLevel | undefined;
  /** Streamable HTTP MCP endpoint of this backcourt-duo server. */
  mcpUrl: string;
  /** Local server session token; sent as the bearer credential. */
  token: string;
  /** Overridable for tests. */
  sessionDir?: string | undefined;
}

/** The subset of pi's `Model` object we read (docs/rpc-commands.md#model-object). */
export interface PiModel {
  id: string;
  name?: string;
  provider: string;
  reasoning?: boolean;
  contextWindow?: number;
  thinkingLevelMap?: Record<string, string | null>;
}

interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

interface PiMessage {
  role?: string;
  content?: unknown;
  stopReason?: string;
  errorMessage?: string;
  usage?: PiUsage;
}

interface PiRecord {
  type: string;
  id?: string;
  command?: string;
  success?: boolean;
  error?: string;
  data?: unknown;
  message?: PiMessage;
  assistantMessageEvent?: { type: string; contentIndex?: number; delta?: string; content?: string };
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  isError?: boolean;
  aborted?: boolean;
  method?: string;
  notifyType?: string;
  attempt?: number;
  errorMessage?: string;
}

interface PiSessionStats {
  sessionId?: string;
  cost?: number;
  contextUsage?: { tokens: number | null; contextWindow: number };
}

/** `pi --mode rpc` arguments: read-only tools, the review prompt, the duo MCP extension, a separate session store. */
export function piArgs(opts: {
  promptFile: string;
  extensionFile: string;
  sessionDir: string;
  model?: string | undefined;
  thinking?: EffortLevel | undefined;
  resume?: string | null | undefined;
}): string[] {
  const args = [
    '--mode',
    'rpc',
    // Project-local .pi settings / extensions / MCP servers of the repository under review are not trusted.
    '--no-approve',
    // Like the Claude backend (settingSources: []): no AGENTS.md / CLAUDE.md, skills or prompt templates.
    '--no-context-files',
    '--no-skills',
    '--no-prompt-templates',
    '--tools',
    [...PI_READ_ONLY_TOOLS, `mcp__${DUO_SERVER}__*`].join(','),
    '--exclude-tools',
    PI_DENIED_TOOLS.join(','),
    '--append-system-prompt',
    opts.promptFile,
    '--extension',
    opts.extensionFile,
    '--session-dir',
    opts.sessionDir,
  ];
  if (opts.model) args.push('--model', opts.model);
  if (opts.thinking) args.push('--thinking', opts.thinking);
  if (opts.resume) args.push('--session', opts.resume);
  return args;
}

/**
 * The pi extension that connects the duo MCP server for this process only (`pi.registerMcpServer`), so the
 * user's ~/.pi/agent/mcp.json is never touched. `direct` exposure declares the tools to the model like built-ins.
 * The file holds the session token: it is written with mode 0600 into a private temp directory.
 */
export function piExtensionSource(opts: { mcpUrl: string; token: string }): string {
  const config = {
    url: opts.mcpUrl,
    headers: { Authorization: `Bearer ${opts.token}` },
    exposure: 'direct',
    description: DUO_MCP_INSTRUCTIONS,
  };
  return `// Generated by backcourt-duo for one review session; deleted when it ends.\nexport default function (pi) {\n  pi.registerMcpServer(${JSON.stringify(DUO_SERVER)}, ${JSON.stringify(config)});\n}\n`;
}

/** Thinking levels pi offers for a model: off–high unless hidden (null), xhigh / max only when mapped (docs/models-configuration.md). */
export function piEffortLevels(model: PiModel): EffortLevel[] {
  if (!model.reasoning) return [];
  const map = model.thinkingLevelMap ?? {};
  return EFFORT_LEVELS.filter((level) => (level === 'xhigh' || level === 'max' ? typeof map[level] === 'string' : map[level] !== null));
}

export function toPiModelOption(model: PiModel): ModelOption {
  const value = `${model.provider}/${model.id}`;
  const levels = piEffortLevels(model);
  return {
    value,
    displayName: model.name || model.id,
    description: `pi model on ${model.provider}${model.contextWindow ? ` · ${compact(model.contextWindow)} context` : ''}`,
    supportedEffortLevels: levels.length > 0 ? levels : undefined,
  };
}

/** `pi --list-models` prints a table (`provider  model  context …`); one `provider/model` per row. */
export function parsePiModelList(stdout: string): ModelOption[] {
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  let header = false;
  for (const raw of stdout.split('\n')) {
    const cols = raw.trim().split(/\s+/);
    if (cols[0] === 'provider' && cols[1] === 'model') {
      header = true;
      continue;
    }
    if (!header || cols.length < 2 || !cols[0] || !cols[1]) continue;
    const value = `${cols[0]}/${cols[1]}`;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push({ value, displayName: cols[1], description: `pi model on ${cols[0]}` });
  }
  return out;
}

/** Split `provider/model` at the first slash (the model id itself may contain slashes). */
export function splitPiModel(value: string): { provider: string; modelId: string } | null {
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) return null;
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

/**
 * Strict JSONL framing: split on LF only (Node's readline also splits on U+2028 / U+2029, which are valid inside
 * JSON strings — docs/rpc.md#framing).
 */
export class JsonlSplitter {
  private decoder = new StringDecoder('utf8');
  private buffer = '';

  push(chunk: Buffer | string): string[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const lines: string[] = [];
    for (let nl = this.buffer.indexOf('\n'); nl !== -1; nl = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim()) lines.push(line);
    }
    return lines;
  }
}

export async function findPiBinary(): Promise<string | null> {
  return process.env['BACKCOURT_DUO_PI_PATH'] || (await which('pi'));
}

const PI_SIGN_IN_HINT = 'Run `pi auth login <provider>` (or `/login` inside pi), then restart the agent.';

/** pi keeps its own credentials; we only check that it is installed and has a model it can use. */
export async function resolvePiAuth(): Promise<{ auth: AgentAuthSummary; models: ModelOption[]; binary: string | null }> {
  const binary = await findPiBinary();
  if (!binary) {
    return {
      binary,
      models: [],
      auth: { mode: 'pi', ready: false, hint: 'pi is not installed. Install it (https://pi.dev) or set BACKCOURT_DUO_PI_PATH.', warnings: [] },
    };
  }
  try {
    const r = await run(binary, ['--offline', '--list-models'], { timeoutMs: 60_000 });
    const models = parsePiModelList(r.stdout);
    if (models.length === 0) {
      return { binary, models, auth: { mode: 'pi', ready: false, binary, method: 'pi', hint: `pi has no models with credentials. ${PI_SIGN_IN_HINT}`, warnings: [] } };
    }
    return { binary, models, auth: { mode: 'pi', ready: true, binary, method: 'pi', warnings: [] } };
  } catch (err) {
    return {
      binary,
      models: [],
      auth: { mode: 'pi', ready: false, binary, hint: err instanceof CommandNotFoundError ? err.message : `pi --list-models failed: ${(err as Error).message}`, warnings: [] },
    };
  }
}

class PiExitError extends Error {}

export class PiSession implements AgentRuntime {
  private child: ChildProcess | null = null;
  private generation = 0;
  private ready = false;
  /** A prompt was sent and pi has not reported `agent_settled` yet. */
  private busy = false;
  private nextId = 0;
  private pending = new Map<string, { resolve: (data: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private stderr = '';
  private tempDir: string | null = null;
  private binary: string | null = null;
  private model: string | undefined;
  /** pi's own thinking level (what `null` effort goes back to); known when pi was started without --thinking. */
  private defaultThinking: string | null = null;
  /** Set by a reset; the next human message opens with the handoff. */
  private handoffReason: string | null = null;
  private progress: Progress = { phase: 'preparing', reviewed: 0 };
  private contextTokens = 0;
  /** Cost of the pi sessions dropped by resets, so the meter keeps the review total. */
  private costBase = 0;
  /** content-block index → chat row of the assistant message being streamed. */
  private blockRows = new Map<number, string>();
  private streamedMessage = false;
  private toolRows = new Map<string, ChatMessage>();
  private turnError: string | null = null;
  /** A prompt went out while the end of the previous run was being booked: that new run owns `busy`. */
  private sentWhileSettling = false;

  constructor(private readonly store: ReviewStore, private readonly opts: PiSessionOptions) {
    this.model = opts.model;
    if (opts.effort) store.setAgent({ effort: opts.effort });
  }

  get running(): boolean {
    return this.ready && this.child !== null;
  }

  async start(): Promise<void> {
    const gen = ++this.generation;
    this.store.setAgent({ backend: 'pi' });
    this.store.setAgentStatus('starting');
    this.binary = await findPiBinary();
    if (gen !== this.generation) return;
    if (!this.binary) {
      const auth: AgentAuthSummary = { mode: 'pi', ready: false, hint: 'pi is not installed. Install it (https://pi.dev) or set BACKCOURT_DUO_PI_PATH.', warnings: [] };
      this.store.setAgent({ auth });
      this.store.setAgentStatus('signed-out', auth.hint);
      return;
    }

    let resume = this.store.resumeIdFor('pi');
    let state: Record<string, unknown>;
    try {
      state = await this.openAndProbe(gen, resume);
    } catch (err) {
      if (gen !== this.generation) return;
      // The saved conversation can be gone (sessions deleted, another HOME): start a new one instead.
      if (resume && /no session found/i.test(this.stderr)) {
        this.store.setAgentSessionId(null, 'pi');
        this.store.system('💭 The previous pi conversation is gone; starting a new one (the review state is intact).');
        resume = null;
        try {
          state = await this.openAndProbe(gen, null);
        } catch (again) {
          if (gen === this.generation) this.fail((again as Error).message, true);
          return;
        }
      } else {
        this.fail((err as Error).message, true);
        return;
      }
    }
    if (gen !== this.generation) return;

    const models = await this.request<{ models?: PiModel[] }>({ type: 'get_available_models' })
      .then((d) => (d.models ?? []).map(toPiModelOption))
      .catch(() => [] as ModelOption[]);
    if (gen !== this.generation) return;
    const current = state['model'] as PiModel | undefined;
    if (!current || current.provider === 'unknown' || models.length === 0) {
      const auth: AgentAuthSummary = { mode: 'pi', ready: false, binary: this.binary, method: 'pi', hint: `pi has no models with credentials. ${PI_SIGN_IN_HINT}`, warnings: [] };
      this.store.setAgent({ auth, models });
      await this.closeChild();
      this.store.setAgentStatus('signed-out', auth.hint);
      return;
    }
    this.store.setAgent({ auth: { mode: 'pi', ready: true, binary: this.binary, method: `pi (${current.provider})`, warnings: [] }, models });
    this.model = `${current.provider}/${current.id}`;
    this.publishModel();
    if (!this.store.agent.effort && typeof state['thinkingLevel'] === 'string') this.defaultThinking = state['thinkingLevel'];
    this.ready = true;
    this.costBase = 0;
    this.handoffReason = null;
    this.store.setAgent({ usage: { limits: [] } });
    if (resume) {
      this.store.setAgentStatus('waiting');
      this.store.system('🏀 Resumed the previous pi conversation.');
    } else {
      if (!this.store.plan) this.store.setPhase('preparing');
      this.store.system('🏀 pi is preparing the review…');
      this.send(kickoffPrompt(this.store.language));
    }
  }

  /** Spawn pi and wait for its first answer, so a bad flag / missing session fails here instead of mid-turn. */
  private async openAndProbe(gen: number, resume: string | null): Promise<Record<string, unknown>> {
    await this.open(gen, resume);
    return this.request<Record<string, unknown>>({ type: 'get_state' });
  }

  /** Write the per-process files and spawn `pi --mode rpc` for generation `gen`. */
  private async open(gen: number, resume: string | null): Promise<void> {
    const dir = (this.tempDir ??= await mkdtemp(join(tmpdir(), 'backcourt-duo-pi-')));
    const promptFile = join(dir, PROMPT_FILE);
    const extensionFile = join(dir, EXTENSION_FILE);
    // Rewritten on every spawn: the prompt follows the current language, like a fresh Claude query().
    await writeFile(promptFile, reviewSystemPrompt(this.store.language, 'pi', this.store.reviewMode), { mode: 0o600 });
    await writeFile(extensionFile, piExtensionSource({ mcpUrl: this.opts.mcpUrl, token: this.opts.token }), { mode: 0o600 });
    const sessionDir = this.opts.sessionDir ?? PI_SESSION_DIR;
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    const args = piArgs({ promptFile, extensionFile, sessionDir, model: this.model, thinking: this.store.agent.effort, resume });
    if (DEBUG) process.stderr.write(`[pi] spawn ${this.binary} ${args.join(' ')}\n`);

    this.stderr = '';
    this.contextTokens = 0;
    this.progress = this.currentProgress();
    const child = spawn(this.binary ?? 'pi', args, { cwd: this.store.target.repoRoot, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    const splitter = new JsonlSplitter();
    child.stdout?.on('data', (chunk: Buffer) => {
      if (gen !== this.generation) return;
      for (const line of splitter.push(chunk)) this.onLine(line);
    });
    child.stderr?.on('data', (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-8_000);
      if (DEBUG) process.stderr.write(`[pi] ${d.toString()}`);
    });
    child.stdin?.on('error', () => undefined);
    child.on('error', (err: NodeJS.ErrnoException) => this.onExit(child, gen, err.code === 'ENOENT' ? `pi not found at ${this.binary}` : err.message));
    child.on('close', (code) => this.onExit(child, gen, `pi exited with code ${code ?? 'null'}`));
  }

  private onExit(child: ChildProcess, gen: number, why: string): void {
    if (this.child !== child) return;
    this.child = null;
    const detail = this.stderr.trim().split('\n').find((l) => l.trim() && !/^\s*(Warning|\/)/.test(l)) ?? '';
    const message = detail ? `${why}: ${detail.trim().slice(0, 300)}` : why;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new PiExitError(message));
    }
    this.pending.clear();
    if (gen !== this.generation || !this.ready) return;
    this.ready = false;
    this.busy = false;
    this.endTurn();
    this.fail(message, true);
  }

  /** Send one RPC command and resolve with its `data`. */
  private request<T>(command: Record<string, unknown>): Promise<T> {
    const child = this.child;
    if (!child?.stdin?.writable) return Promise.reject(new Error('pi is not running'));
    const id = `bd-${++this.nextId}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi did not answer ${String(command['type'])} in time`));
      }, RPC_TIMEOUT_MS);
      this.pending.set(id, { resolve: (d) => resolve(d as T), reject, timer });
      child.stdin!.write(`${JSON.stringify({ ...command, id })}\n`);
    });
  }

  private write(record: Record<string, unknown>): void {
    if (this.child?.stdin?.writable) this.child.stdin.write(`${JSON.stringify(record)}\n`);
  }

  sendHuman(text: string): ChatMessage {
    // Built before the message joins the chat, so "your last message" is the agent's.
    const handoff = this.handoffReason ? `${handoffMessage(this.store, this.handoffReason)}\n\n` : '';
    const msg = this.store.appendChat(this.store.makeMessage('human', text));
    this.send(handoff + wrapHumanMessage(this.store, text));
    this.handoffReason = null;
    return msg;
  }

  private send(text: string): void {
    if (!this.running) throw new Error('the agent is not running');
    // A message sent while pi is working steers the running turn (delivered before its next model call).
    const steer = this.busy;
    this.busy = true;
    this.sentWhileSettling = true;
    this.store.setAgentStatus('thinking');
    this.request({ type: 'prompt', message: text, ...(steer ? { streamingBehavior: 'steer' } : {}) }).catch((err: Error) => {
      if (err instanceof PiExitError) return;
      this.busy = false;
      this.fail(err.message, false);
    });
  }

  // ------------------------------------------------------------------ events

  private onLine(line: string): void {
    if (DEBUG && !line.includes('"message_update"')) process.stderr.write(`[pi event] ${line.slice(0, 200)}\n`);
    let record: PiRecord;
    try {
      record = JSON.parse(line) as PiRecord;
    } catch {
      return;
    }
    if (record.type === 'response') {
      const p = record.id ? this.pending.get(record.id) : undefined;
      if (!p || !record.id) return;
      this.pending.delete(record.id);
      clearTimeout(p.timer);
      if (record.success) p.resolve(record.data ?? {});
      else p.reject(new Error(record.error ?? `${record.command ?? 'command'} failed`));
      return;
    }
    this.handleEvent(record);
  }

  private handleEvent(e: PiRecord): void {
    switch (e.type) {
      case 'agent_start':
        this.busy = true;
        this.store.setAgentStatus('thinking');
        return;
      case 'message_start':
        if (e.message?.role === 'assistant') {
          this.blockRows.clear();
          this.streamedMessage = false;
        }
        return;
      case 'message_update':
        this.onAssistantUpdate(e.assistantMessageEvent);
        return;
      case 'message_end':
        if (e.message?.role === 'assistant') this.onAssistantEnd(e.message);
        return;
      case 'tool_execution_start': {
        if (!e.toolCallId || !e.toolName) return;
        const row = this.store.appendChat(this.store.makeMessage('tool', '', { tool: describeTool(e.toolName, e.args ?? {}, this.store.target.repoRoot) }));
        this.toolRows.set(e.toolCallId, row);
        return;
      }
      case 'tool_execution_end': {
        const row = e.toolCallId ? this.toolRows.get(e.toolCallId) : undefined;
        if (row?.tool && e.isError) this.store.updateChat(row.id, { tool: { ...row.tool, isError: true } });
        return;
      }
      case 'auto_retry_start':
        this.store.system(`⏳ pi is retrying (attempt ${e.attempt ?? '?'}): ${(e.errorMessage ?? '').slice(0, 200)}`);
        return;
      case 'extension_ui_request':
        this.onExtensionUi(e);
        return;
      case 'agent_settled':
        void this.onSettled(e.aborted === true);
        return;
      default:
        return;
    }
  }

  private onAssistantUpdate(ev: PiRecord['assistantMessageEvent']): void {
    if (!ev || ev.contentIndex === undefined) return;
    if (ev.type === 'text_start') {
      const row = this.store.appendChat(this.store.makeMessage('agent', '', { streaming: true }));
      this.blockRows.set(ev.contentIndex, row.id);
      this.streamedMessage = true;
    } else if (ev.type === 'text_delta' && ev.delta) {
      const id = this.blockRows.get(ev.contentIndex);
      if (id) this.store.chatDelta(id, ev.delta);
    } else if (ev.type === 'text_end') {
      const id = this.blockRows.get(ev.contentIndex);
      if (!id) return;
      // text_end carries the authoritative block text.
      this.store.updateChat(id, { ...(typeof ev.content === 'string' ? { text: ev.content } : {}), streaming: false });
      this.blockRows.delete(ev.contentIndex);
    }
  }

  private onAssistantEnd(m: PiMessage): void {
    for (const id of this.blockRows.values()) this.store.updateChat(id, { streaming: false });
    this.blockRows.clear();
    // A provider that does not stream text still delivers it here.
    if (!this.streamedMessage && Array.isArray(m.content)) {
      for (const block of m.content as Array<{ type?: string; text?: string }>) {
        if (block.type === 'text' && block.text?.trim()) this.store.appendChat(this.store.makeMessage('agent', block.text));
      }
    }
    const u = m.usage;
    if (u) {
      const tokens = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      if (tokens > 0) this.contextTokens = tokens;
    }
    if (m.stopReason === 'error') this.turnError = m.errorMessage ?? 'the model request failed';
  }

  /** Dialogs cannot be shown here: answer them as cancelled so pi never blocks. Duo-related warnings reach the chat. */
  private onExtensionUi(e: PiRecord): void {
    if (e.method === 'select' || e.method === 'confirm' || e.method === 'input' || e.method === 'editor') {
      if (e.id) this.write({ type: 'extension_ui_response', id: e.id, cancelled: true });
      return;
    }
    const raw: unknown = e.message;
    const text = typeof raw === 'string' ? raw : '';
    if (e.method === 'notify' && (e.notifyType === 'warning' || e.notifyType === 'error') && new RegExp(`\\b${DUO_SERVER}\\b`).test(text)) {
      this.store.system(`⚠️ pi: ${text.split('\n').slice(0, 2).join(' ').slice(0, 300)}`);
    }
  }

  /** End of a session-level run: save the conversation id, refresh usage, maybe reset, report errors. */
  private async onSettled(aborted: boolean): Promise<void> {
    const gen = this.generation;
    this.endTurn();
    const error = this.turnError;
    this.turnError = null;
    this.sentWhileSettling = false;
    const [state, stats] = await Promise.all([
      this.request<{ sessionId?: string }>({ type: 'get_state' }).catch(() => null),
      this.request<PiSessionStats>({ type: 'get_session_stats' }).catch(() => null),
    ]);
    if (gen !== this.generation) return;
    // A message sent meanwhile already started the next run: it reports its own end.
    const next = this.sentWhileSettling;
    if (!next) this.busy = false;
    // Saved once a run settles: a restart then never resumes a run that did not finish.
    if (state?.sessionId) this.store.setAgentSessionId(state.sessionId, 'pi');
    const cost = stats?.cost ?? 0;
    const ctx = stats?.contextUsage;
    if (typeof ctx?.tokens === 'number') this.contextTokens = ctx.tokens;
    this.store.setAgent({
      usage: {
        ...this.store.agent.usage,
        ...(ctx && typeof ctx.tokens === 'number' && ctx.contextWindow > 0 ? { context: { used: ctx.tokens, max: ctx.contextWindow } } : {}),
        ...(this.costBase + cost > 0 ? { costUSD: this.costBase + cost } : {}),
      },
    });

    if (aborted) this.store.system('⏹ Stopped the current pi turn.');
    else if (error && next) this.store.system(`⚠️ Turn ended with an error: ${error.split('\n')[0]?.slice(0, 300) ?? ''}`);
    else if (error) this.fail(error, false);
    if (next) return;
    if (aborted || !error) this.store.setAgentStatus('waiting');
    if (!aborted) await this.afterTurn(cost);
  }

  private endTurn(): void {
    for (const id of this.blockRows.values()) this.store.updateChat(id, { streaming: false });
    this.blockRows.clear();
    this.toolRows.clear();
  }

  private currentProgress(): Progress {
    return { phase: this.store.phase, reviewed: this.store.reviewedCount };
  }

  private resetReason(was: Progress, now: Progress): string | null {
    if (now.phase !== was.phase) return `phase → ${now.phase}`;
    if (now.reviewed > was.reviewed) return 'file reviewed';
    if (this.contextTokens >= RESET_AT_TOKENS) return `context reached ${compact(this.contextTokens)} tokens`;
    return null;
  }

  /** Drop the conversation at a boundary by starting a fresh pi process; the store is the memory that carries over. */
  private async afterTurn(cost: number): Promise<void> {
    if (!CONTEXT_RESET || this.busy) return;
    const now = this.currentProgress();
    const reason = this.resetReason(this.progress, now);
    this.progress = now;
    if (!reason) return;
    const gen = ++this.generation;
    await this.closeChild();
    this.costBase += cost;
    this.store.setAgentSessionId(null, 'pi');
    this.store.setAgent({ usage: { ...this.store.agent.usage, context: undefined } });
    try {
      await this.open(gen, null);
    } catch (err) {
      if (gen === this.generation) {
        this.ready = false;
        this.fail((err as Error).message, true);
      }
      return;
    }
    this.handoffReason = reason;
    this.store.system(`🧹 Agent context reset (${reason}); it continues from the shared review state.`);
  }

  private fail(text: string, fatal: boolean): void {
    const firstLine = text.split('\n')[0] ?? text;
    const signIn = /not (logged in|authenticated)|no api key|api key|unauthori[sz]ed|\b401\b|credential|\/login/i.test(text);
    const status: AgentStatus = signIn ? 'signed-out' : fatal ? 'error' : 'waiting';
    this.store.setAgentStatus(status, signIn ? `pi needs credentials. ${PI_SIGN_IN_HINT}` : fatal ? firstLine : undefined);
    this.store.system(signIn ? `🔐 pi needs you to sign in (${firstLine.slice(0, 200)}). ${PI_SIGN_IN_HINT}` : `${fatal ? '❌ Agent stopped' : '⚠️ Turn ended with an error'}: ${firstLine.slice(0, 300)}`);
  }

  async setModel(model: string): Promise<void> {
    const parts = splitPiModel(model);
    if (!parts) throw new Error(`pi models are provider/model, got "${model}"`);
    if (this.running) await this.request({ type: 'set_model', ...parts });
    this.model = model;
    this.publishModel();
    this.store.system(`🔁 Model switched to \`${model}\`.`);
  }

  /** pi's thinking level; null goes back to the level pi starts with. */
  async setEffort(effort: EffortLevel | null): Promise<void> {
    const level = effort ?? this.defaultThinking ?? 'medium';
    if (this.running) await this.request({ type: 'set_thinking_level', level });
    this.store.setAgent({ effort: effort ?? undefined });
    this.store.system(`🧠 Effort switched to \`${effort ?? 'default'}\`.`);
  }

  private publishModel(): void {
    if (this.model) this.store.setAgent({ model: this.model });
  }

  async interrupt(): Promise<void> {
    if (!this.busy) return;
    await this.request({ type: 'abort' }).catch(() => undefined);
  }

  /** Close stdin (pi's orderly shutdown) and SIGTERM; a second signal is never needed for an idle pi. */
  private async closeChild(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.stdin?.end();
    child.kill('SIGTERM');
  }

  async stop(): Promise<void> {
    this.ready = false;
    this.busy = false;
    ++this.generation;
    await this.closeChild();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new PiExitError('pi stopped'));
    }
    this.pending.clear();
    this.endTurn();
    const dir = this.tempDir;
    this.tempDir = null;
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async signIn(): Promise<void> {
    throw new Error(`pi uses its own credentials. ${PI_SIGN_IN_HINT}`);
  }
}
