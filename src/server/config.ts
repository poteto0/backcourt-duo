// User settings: ~/.backcourt-duo/config.json, repository settings: <repo>/.backcourt-duo.json
// — specs/commands/start.md#設定ファイル. Never holds credentials (AGENTS.md principle 6).
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { AccountDisplay, AgentBackend, EffortLevel, ReviewMode } from '../shared/types.js';
import { canonicalLanguageTag, LANGUAGE_TAG_HINT, languageSetting, languageSettings, type LanguageSetting, type LanguageSettings } from '../shared/language.js';
import { AccountDisplaySchema, AgentBackendSchema, EffortSchema, LanguageTagSchema, ReviewModeSchema } from './schemas.js';
import { writeFileAtomic } from './fs.js';

/** A plain string sets both. */
const LanguageSchema = z.preprocess(
  (v) => (typeof v === 'string' ? { conversation: v, review: v } : v),
  z.looseObject({ conversation: LanguageTagSchema.optional(), review: LanguageTagSchema.optional() }),
);

/** Unknown keys are kept, so settings added by other features don't make the file invalid. */
const ConfigSchema = z.looseObject({
  privacy: z.looseObject({ account: AccountDisplaySchema.optional() }).optional(),
  agent: z
    .looseObject({
      backend: AgentBackendSchema.optional(),
      /** One model per backend: a Claude alias means nothing to OpenCode / pi and vice versa (#50). */
      models: z.looseObject({ claude: z.string().min(1).optional(), opencode: z.string().min(1).optional(), pi: z.string().min(1).optional() }).optional(),
      /** Legacy (before #50): one model shared by every backend. Read by `legacyModelFor`, moved into `models` on save. */
      model: z.string().min(1).optional(),
      effort: EffortSchema.optional(),
    })
    .optional(),
  language: LanguageSchema.optional(),
  reviewMode: ReviewModeSchema.optional(),
});
type Config = z.infer<typeof ConfigSchema>;

/** `<repo>/.backcourt-duo.json` only pins the review language (chat language is personal). */
const RepoConfigSchema = z.looseObject({ language: z.strictObject({ review: LanguageTagSchema.optional() }).optional() });
type RepoConfig = z.infer<typeof RepoConfigSchema>;

export const REPO_CONFIG_FILE = '.backcourt-duo.json';

/** Problems are returned as `warnings` (surfaced via `AgentAuthSummary.warnings`), never thrown. */
interface Loaded<T> {
  value: T;
  warnings: string[];
}

export const USER_CONFIG_PATH = join(homedir(), '.backcourt-duo', 'config.json');

/** A missing file is an empty config; a broken one is ignored with a warning. */
export function loadConfig(path = USER_CONFIG_PATH): Loaded<Config> {
  return loadJson(path, ConfigSchema);
}

function loadJson<T extends object>(path: string, schema: z.ZodType<T>): Loaded<T | Record<string, never>> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { value: {}, warnings: [] };
  }
  try {
    return { value: schema.parse(JSON.parse(text)), warnings: [] };
  } catch (err) {
    const why = err instanceof z.ZodError ? z.prettifyError(err) : (err as Error).message;
    return { value: {}, warnings: [`ignoring ${path}: ${why}`] };
  }
}

let cached: Loaded<Config> | undefined;
function userConfig(): Loaded<Config> {
  return (cached ??= loadConfig());
}

/** An enum-valued env var; a bad value is skipped with a warning. */
function envEnum<T extends string>(env: NodeJS.ProcessEnv, name: string, schema: z.ZodEnum<{ [K in T]: K }>, warnings: string[]): T | undefined {
  const raw = env[name];
  if (!raw) return undefined;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  warnings.push(`ignoring ${name}="${raw}" (expected ${schema.options.join(', ')})`);
  return undefined;
}

/** BACKCOURT_DUO_ACCOUNT > config `privacy.account` > 'hide'. */
export function resolveAccountDisplay(env: NodeJS.ProcessEnv = process.env, config: Loaded<Config> = userConfig()): Loaded<AccountDisplay> {
  const warnings = [...config.warnings];
  return { value: envEnum(env, 'BACKCOURT_DUO_ACCOUNT', AccountDisplaySchema, warnings) ?? config.value.privacy?.account ?? 'hide', warnings };
}

/** --agent (validated by the CLI) > BACKCOURT_DUO_AGENT > config `agent.backend` > 'claude'. */
export function resolveBackend(cli: AgentBackend | undefined, env: NodeJS.ProcessEnv = process.env, config: Loaded<Config> = userConfig()): Loaded<AgentBackend> {
  const warnings = [...config.warnings];
  return { value: cli ?? envEnum(env, 'BACKCOURT_DUO_AGENT', AgentBackendSchema, warnings) ?? config.value.agent?.backend ?? 'claude', warnings };
}

/**
 * --model > BACKCOURT_DUO_MODEL > config `agent.models.<backend>` > legacy `agent.model` (when it fits the backend)
 * > undefined (the backend's default).
 */
export function resolveModel(
  backend: AgentBackend,
  cli: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  config: Loaded<Config> = userConfig(),
): string | undefined {
  const agent = config.value.agent;
  return cli || env['BACKCOURT_DUO_MODEL'] || agent?.models?.[backend] || (agent?.model && legacyModelFor(agent.model) === backend ? agent.model : undefined);
}

/**
 * Which backend a legacy shared `agent.model` was saved for: OpenCode ids are `provider/model`, Claude ids and aliases
 * have no slash. pi came after #50, so it never had a legacy model.
 */
export function legacyModelFor(model: string): AgentBackend {
  return model.includes('/') ? 'opencode' : 'claude';
}

/** BACKCOURT_DUO_REVIEW_MODE > config `reviewMode` > 'copilot'. */
export function resolveReviewMode(env: NodeJS.ProcessEnv = process.env, config: Loaded<Config> = userConfig()): Loaded<ReviewMode> {
  const warnings: string[] = [];
  return { value: envEnum(env, 'BACKCOURT_DUO_REVIEW_MODE', ReviewModeSchema, warnings) ?? config.value.reviewMode ?? 'copilot', warnings };
}

/** --effort (validated by the CLI) > BACKCOURT_DUO_EFFORT > config `agent.effort` > undefined (the model's default). */
export function resolveEffort(cli: EffortLevel | undefined, env: NodeJS.ProcessEnv = process.env, config: Loaded<Config> = userConfig()): Loaded<EffortLevel | undefined> {
  const warnings: string[] = [];
  const fromEnv = envEnum(env, 'BACKCOURT_DUO_EFFORT', EffortSchema, warnings);
  return { value: cli ?? fromEnv ?? config.value.agent?.effort, warnings };
}

export interface LanguageFlags {
  lang?: string | undefined;
  chatLang?: string | undefined;
  reviewLang?: string | undefined;
}

/**
 * CLI > env > repository config > user config > unset; within a level the specific option beats `--lang`.
 * The repository config only decides `review` (chat language is personal). An unset review follows chat.
 * CLI tags are validated by the CLI (usage error); bad env values are skipped with a warning.
 * The user config's own warnings are not repeated here (they already reach `AgentAuthSummary.warnings`).
 */
export function resolveLanguage(
  flags: LanguageFlags,
  env: NodeJS.ProcessEnv = process.env,
  repo: Loaded<RepoConfig> = { value: {}, warnings: [] },
  config: Loaded<Config> = userConfig(),
): Loaded<LanguageSettings> {
  const warnings = [...repo.warnings];
  /** Env values are the only unvalidated input here: CLI flags and config files arrive canonical. */
  const fromEnv = (name: string): string | undefined => {
    const raw = env[name];
    const tag = raw ? canonicalLanguageTag(raw) : null;
    if (raw && !tag) warnings.push(`ignoring ${name}="${raw}" (${LANGUAGE_TAG_HINT})`);
    return tag ?? undefined;
  };
  const pick = (candidates: Array<[string | undefined, string]>): LanguageSetting | null => {
    const hit = candidates.find(([tag]) => tag);
    return hit ? languageSetting(hit[0]!, hit[1]) : null;
  };
  const user = config.value.language ?? {};
  const envBoth = fromEnv('BACKCOURT_DUO_LANG');
  const conversation = pick([[flags.chatLang, '--chat-lang'], [flags.lang, '--lang'], [fromEnv('BACKCOURT_DUO_CHAT_LANG'), 'BACKCOURT_DUO_CHAT_LANG'], [envBoth, 'BACKCOURT_DUO_LANG'], [user.conversation, 'config']]);
  const review = pick([[flags.reviewLang, '--review-lang'], [flags.lang, '--lang'], [fromEnv('BACKCOURT_DUO_REVIEW_LANG'), 'BACKCOURT_DUO_REVIEW_LANG'], [envBoth, 'BACKCOURT_DUO_LANG'], [repo.value.language?.review, REPO_CONFIG_FILE], [user.review, 'config']]);
  return { value: languageSettings(conversation, review), warnings };
}

/** resolveLanguage with the repository's `.backcourt-duo.json` (when the repo root is known). */
export function loadLanguage(flags: LanguageFlags, repoRoot: string | null): Loaded<LanguageSettings> {
  return resolveLanguage(flags, process.env, repoRoot ? loadJson(join(repoRoot, REPO_CONFIG_FILE), RepoConfigSchema) : undefined);
}

/** Settings the UI changes; `null` removes the key (back to the default). */
export interface SettingsPatch {
  agent?: {
    backend?: AgentBackend | null | undefined;
    models?: { [K in AgentBackend]?: string | null | undefined };
    effort?: EffortLevel | null | undefined;
  };
  language?: { conversation?: string | null | undefined; review?: string | null | undefined };
  reviewMode?: ReviewMode | null | undefined;
}

let saving: Promise<void> = Promise.resolve();

/**
 * Write UI-changed settings into the user config (specs/commands/start.md#設定ファイル), keeping every other key.
 * Writes are serialised and atomic. A file that is not a JSON object is left alone (throws) rather than overwritten.
 */
export function saveUserConfig(patch: SettingsPatch, path = USER_CONFIG_PATH): Promise<void> {
  const run = saving.then(async () => {
    let raw: unknown = {};
    try {
      raw = JSON.parse(await readFile(path, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`not saving to ${path}: ${(err as Error).message}`);
    }
    if (!isObject(raw)) throw new Error(`not saving to ${path}: not a JSON object`);
    // `"language": "ja"` sets both; expand it so one side can change.
    if (typeof raw['language'] === 'string') raw['language'] = { conversation: raw['language'], review: raw['language'] };
    // A legacy shared `agent.model` moves under `agent.models` for the backend it fits, unless that one is already set.
    const agent = raw['agent'];
    if (patch.agent?.models && isObject(agent) && typeof agent['model'] === 'string') {
      const models = isObject(agent['models']) ? agent['models'] : (agent['models'] = {});
      models[legacyModelFor(agent['model'])] ??= agent['model'];
      delete agent['model'];
    }
    merge(raw, patch as Patch);
    await writeFileAtomic(path, `${JSON.stringify(raw, null, 2)}\n`);
    if (path === USER_CONFIG_PATH) cached = undefined;
  });
  saving = run.catch(() => undefined);
  return run;
}

type Patch = { [key: string]: string | null | undefined | Patch };

/** Deep-merge `patch` into `target`: `null` deletes a key, `undefined` leaves it alone. */
function merge(target: Record<string, unknown>, patch: Patch): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete target[key];
    else if (typeof value === 'object') merge(isObject(target[key]) ? target[key] : (target[key] = {}), value);
    else if (value !== undefined) target[key] = value;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
