// CLI dispatch — specs/commands/README.md
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { VERSION } from './version.js';
import { canonicalLanguageTag, LANGUAGE_TAG_HINT } from '../shared/language.js';
import { EFFORT_LEVELS, type AgentBackend, type EffortLevel } from '../shared/types.js';

const HELP = `🏀 backcourt-duo v${VERSION} — pair-review a PR with an AI agent, locally.

Usage
  backcourt-duo [start] [options]      start the review server (http://localhost:1200)
  backcourt-duo auth status [--json] [--show-account] [--agent <name>]
                                       show agent + GitHub auth
  backcourt-duo auth login [--github] [--console] [--agent <name>] [<provider>]
                                       sign in (default: the selected backend;
                                       pi needs the provider, e.g. anthropic)
  backcourt-duo auth logout [--agent <name>] [--yes]
                                       log the selected backend out
  backcourt-duo doctor [--json]        preflight checks

Start options
  --base <ref>         compare against (default: the default branch)
  --head <ref>         head ref (default: HEAD)
  --pr <number>        review this PR: fetch its head from origin, diff against its
                       base (default: the current branch and its PR)
  --uncommitted        include working-tree changes
  --port <n>           default 1200 (BACKCOURT_DUO_PORT)
  --host <addr>        loopback only (default 127.0.0.1)
  --auth <mode>        Claude auth: claude-code (default) | api-key
                       (BACKCOURT_DUO_AUTH; ignored with --agent opencode / pi)
  --agent <name>       review agent runtime: claude (default) | opencode | pi
                       (BACKCOURT_DUO_AGENT, config agent.backend);
                       passing it once saves it as the new default
  --model <id>         agent model (BACKCOURT_DUO_MODEL, config agent.models.<agent>);
                       switchable from the chat header
  --effort <level>     agent reasoning effort: low | medium | high | xhigh | max
                       (BACKCOURT_DUO_EFFORT, config agent.effort);
                       switchable from the chat header
  --lang <tag>         chat + review language, BCP 47 (BACKCOURT_DUO_LANG)
  --chat-lang <tag>    language the agent talks in (BACKCOURT_DUO_CHAT_LANG)
  --review-lang <tag>  language of comments posted to GitHub
                       (BACKCOURT_DUO_REVIEW_LANG)
  --no-open            do not open the browser
  --no-agent           diff + comments only
  --fresh              discard saved state for this branch
  -C, --cwd <dir>      repository directory

Settings (~/.backcourt-duo/config.json)
  privacy.account      Claude account email: hide (default) | mask | show
                       (BACKCOURT_DUO_ACCOUNT)
  agent.backend        review agent runtime: claude (default) | opencode | pi
                       (--agent / BACKCOURT_DUO_AGENT win)
  agent.models         default model per agent, e.g. { "claude": "sonnet", "opencode": "opencode/free",
                       "pi": "anthropic/claude-sonnet-5-5" }
                       (--model / BACKCOURT_DUO_MODEL win)
  agent.effort         default reasoning effort, e.g. "high" (--effort / BACKCOURT_DUO_EFFORT win)
  language             "ja" (both) or { "conversation": "ja", "review": "en" };
                       <repo>/.backcourt-duo.json can pin language.review per repository
  reviewMode           review mode: copilot (default) | teacher
                       (BACKCOURT_DUO_REVIEW_MODE; switchable from the chat header)
`;

const OPTIONS = {
  base: { type: 'string' },
  head: { type: 'string' },
  pr: { type: 'string' },
  uncommitted: { type: 'boolean', default: false },
  port: { type: 'string' },
  host: { type: 'string', default: '127.0.0.1' },
  auth: { type: 'string' },
  agent: { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
  lang: { type: 'string' },
  'chat-lang': { type: 'string' },
  'review-lang': { type: 'string' },
  'no-open': { type: 'boolean', default: false },
  'no-agent': { type: 'boolean', default: false },
  fresh: { type: 'boolean', default: false },
  cwd: { type: 'string', short: 'C' },
  json: { type: 'boolean', default: false },
  claude: { type: 'boolean', default: false },
  github: { type: 'boolean', default: false },
  console: { type: 'boolean', default: false },
  yes: { type: 'boolean', short: 'y', default: false },
  'show-account': { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
} as const;

function intOption(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--${name} must be a positive integer`);
  return n;
}

function langOption(name: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const tag = canonicalLanguageTag(raw);
  if (!tag) throw new UsageError(`--${name} "${raw}" is ${LANGUAGE_TAG_HINT}`);
  return tag;
}

function effortOption(raw: string | undefined): EffortLevel | undefined {
  if (raw === undefined) return undefined;
  const level = EFFORT_LEVELS.find((l) => l === raw);
  if (!level) throw new UsageError(`--effort must be one of ${EFFORT_LEVELS.join(', ')}`);
  return level;
}

function agentOption(raw: string | undefined): AgentBackend | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'claude' || raw === 'claude-code') return 'claude';
  if (raw === 'opencode') return 'opencode';
  if (raw === 'pi') return 'pi';
  throw new UsageError(`--agent must be claude, opencode or pi`);
}

class UsageError extends Error {}

export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    console.error(`${(err as Error).message}\n\nRun \`backcourt-duo --help\`.`);
    return 64;
  }
  const { values: v, positionals } = parsed;
  if (v.version) {
    console.log(VERSION);
    return 0;
  }
  if (v.help) {
    console.log(HELP);
    return 0;
  }
  const cwd = resolve(v.cwd ?? process.cwd());
  const [command = 'start', sub, arg] = positionals;

  try {
    const port = intOption('port', v.port ?? process.env['BACKCOURT_DUO_PORT']) ?? 1200;
    const language = { lang: langOption('lang', v.lang), chatLang: langOption('chat-lang', v['chat-lang']), reviewLang: langOption('review-lang', v['review-lang']) };
    switch (command) {
      case 'start': {
        const { startCommand } = await import('./commands/start.js');
        return await startCommand({
          cwd,
          base: v.base,
          head: v.head,
          pr: intOption('pr', v.pr),
          uncommitted: v.uncommitted,
          port,
          host: v.host,
          auth: v.auth,
          agentBackend: agentOption(v.agent),
          model: v.model,
          effort: effortOption(v.effort),
          language,
          open: !v['no-open'],
          agent: !v['no-agent'],
          fresh: v.fresh,
        });
      }
      case 'auth': {
        const auth = await import('./commands/auth.js');
        const opts = { cwd, json: v.json, auth: v.auth, agent: agentOption(v.agent), claude: v.claude, github: v.github, console: v.console, yes: v.yes, showAccount: v['show-account'], provider: arg };
        if (sub === undefined || sub === 'status') return await auth.authStatus(opts);
        if (sub === 'login') return await auth.authLogin(opts);
        if (sub === 'logout') return await auth.authLogout(opts);
        throw new UsageError(`unknown auth subcommand "${sub}"`);
      }
      case 'doctor': {
        const { doctorCommand } = await import('./commands/doctor.js');
        return await doctorCommand({ cwd, base: v.base, pr: intOption('pr', v.pr), port, auth: v.auth, agent: agentOption(v.agent), language, json: v.json });
      }
      case 'help':
        console.log(HELP);
        return 0;
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (err) {
    if (err instanceof UsageError || (err instanceof Error && err.message.startsWith('unknown --auth'))) {
      console.error(`${err.message}\n\nRun \`backcourt-duo --help\`.`);
      return 64;
    }
    throw err;
  }
}
