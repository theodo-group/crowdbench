import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResolvedSkill } from '../registry.js';
import type { Exec } from '../sandbox.js';
import type { Exploration, Usage } from '../schema.js';
import { exec } from '../util.js';
import { copyDir, excludeFromDiff } from '../workspace.js';
import { type AgentInput, type AgentOutput, emptyUsage, type HarnessAdapter, type TrialContext } from './types.js';

export const CLAUDE_BIN = process.env.CROWDBENCH_CLAUDE_BIN ?? 'claude';

interface ApiUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface ResultEvent {
  type: 'result';
  subtype: string;
  is_error?: boolean;
  total_cost_usd?: number;
  num_turns?: number;
  duration_ms?: number;
  usage?: ApiUsage;
  /** Per-model totals, including each model's context window. */
  modelUsage?: Record<string, { contextWindow?: number; maxOutputTokens?: number; outputTokens?: number; costUSD?: number }>;
  result?: string;
  structured_output?: unknown;
}

export function toUsage(
  u: ApiUsage | undefined,
  costUsd: number | null,
  context: { peakContextTokens?: number | null; contextWindow?: number | null } = {},
): Usage {
  return {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    cacheCreationTokens: u?.cache_creation_input_tokens ?? 0,
    costUsd,
    peakContextTokens: context.peakContextTokens ?? null,
    contextWindow: context.contextWindow ?? null,
  };
}

/** Prompt size of one model call: everything it read, cached or not. */
export function promptTokens(u: ApiUsage): number {
  return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
}

/** Context window of `model` in the result's modelUsage, else the largest one reported. */
export function contextWindowOf(modelUsage: ResultEvent['modelUsage'], model: string | undefined): number | null {
  if (!modelUsage) return null;
  const own = model ? modelUsage[model]?.contextWindow : undefined;
  if (typeof own === 'number') return own;
  const all = Object.values(modelUsage)
    .map((m) => m?.contextWindow)
    .filter((w): w is number => typeof w === 'number');
  return all.length ? Math.max(...all) : null;
}

/**
 * Model that did the work, from the result's modelUsage: the one asked for if it is a full id,
 * else the one with the most output (helpers such as a small model for titles produce little).
 */
export function mainModelOf(modelUsage: ResultEvent['modelUsage'], model: string | undefined): string | null {
  if (!modelUsage) return null;
  if (model && modelUsage[model]) return model;
  const ranked = Object.entries(modelUsage).sort(
    ([, a], [, b]) => (b?.outputTokens ?? 0) - (a?.outputTokens ?? 0) || (b?.costUSD ?? 0) - (a?.costUSD ?? 0),
  );
  return ranked[0]?.[0] ?? null;
}

/** Tools that change files: the first call to one ends the agent's exploration. */
export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/**
 * Shell commands that write files: a redirect to a file path, in-place sed/perl, tee, a script writing
 * files (Python's write/write_text), git apply or patch. A heuristic: it errs towards ending exploration late.
 */
const SHELL_WRITE =
  /(^|[^0-9&>])>>?\s*(?!&|\/dev\/null)['"]?[\w~./-]*(\/|\.[A-Za-z])[\w./-]*|\bsed\s+(-[A-Za-z]*i|--in-place)|\bperl\s+-[A-Za-z]*i|\btee\s|\.write(_text)?\(|\bgit\s+apply\b|\bpatch\s/;

export function editsFiles(tool: string, input: any): boolean {
  if (EDIT_TOOLS.has(tool)) return true;
  return tool === 'Bash' && typeof input?.command === 'string' && SHELL_WRITE.test(input.command);
}

/**
 * Incremental parser for `--output-format stream-json`. Keeps the final result event
 * and, as a fallback for killed runs, sums usage of assistant messages (deduplicated by id).
 * Tracks the largest per-message prompt (peak context) either way.
 */
export class StreamParser {
  result: ResultEvent | undefined;
  private messages = new Map<string, ApiUsage>();
  private tools = new Map<string, { name: string; input: any }>();
  /** Name of the most recent tool the agent called. */
  lastTool: string | undefined;
  /** Main agent model, from the init event (or the first assistant message). */
  model: string | undefined;
  private peakContext: number | null = null;
  private promptSum = 0;
  private firstEdit: Exploration | null = null;

  push(line: string): void {
    if (!line.trim()) return;
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === 'result') this.result = event as ResultEvent;
    else if (event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string') this.model = event.model;
    else if (event.type === 'assistant' && event.message?.id) {
      if (!this.model && typeof event.message.model === 'string') this.model = event.message.model;
      const usage: ApiUsage | undefined = event.message.usage;
      if (usage) {
        // One message can arrive as several events (one per content block), each with the same usage.
        if (!this.messages.has(event.message.id)) this.promptSum += promptTokens(usage);
        this.messages.set(event.message.id, usage);
        this.peakContext = Math.max(this.peakContext ?? 0, promptTokens(usage));
      }
      for (const block of event.message.content ?? []) {
        if (block?.type === 'tool_use' && block.id) {
          if (!this.firstEdit && editsFiles(block.name, block.input)) {
            this.firstEdit = {
              calls: this.messages.size,
              toolCalls: this.tools.size,
              promptTokens: this.promptSum,
              contextTokens: usage ? promptTokens(usage) : 0,
            };
          }
          this.tools.set(block.id, { name: block.name, input: block.input });
          this.lastTool = block.name;
        }
      }
    }
  }

  usage(): Usage {
    const context = {
      peakContextTokens: this.peakContext,
      contextWindow: contextWindowOf(this.result?.modelUsage, this.model),
    };
    if (this.result) return toUsage(this.result.usage, this.result.total_cost_usd ?? null, context);
    const sum = { ...emptyUsage(), ...context };
    for (const u of this.messages.values()) {
      sum.inputTokens += u.input_tokens ?? 0;
      sum.outputTokens += u.output_tokens ?? 0;
      sum.cacheReadTokens += u.cache_read_input_tokens ?? 0;
      sum.cacheCreationTokens += u.cache_creation_input_tokens ?? 0;
    }
    return sum; // cost unknown without the result event
  }

  toolCalls(): number {
    return this.tools.size;
  }

  exploration(): Exploration | null {
    return this.firstEdit;
  }

  /** Skills loaded through the Skill tool, or by reading their SKILL.md directly. */
  skillsInvoked(): string[] {
    const names = new Set<string>();
    for (const { name, input } of this.tools.values()) {
      if (name === 'Skill' && typeof input?.skill === 'string') names.add(input.skill.replace(/^\//, ''));
      const m = typeof input?.file_path === 'string' && input.file_path.match(/\.claude\/skills\/([^/]+)\//);
      if (m) names.add(m[1]);
    }
    return [...names].sort();
  }

  turns(): number | null {
    return this.result?.num_turns ?? (this.messages.size || null);
  }
}

const HEARTBEAT_SEC = 30;

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}

/** One progress line for a running agent, e.g. `agent 2m30s · 14 turns · 37 tool calls · 12.3k out tokens · last: Bash`. */
export function heartbeat(parser: StreamParser, elapsedSec: number): string {
  const out = parser.usage().outputTokens;
  const parts = [
    `agent ${formatDuration(elapsedSec)}`,
    `${parser.turns() ?? 0} turns`,
    `${parser.toolCalls()} tool calls`,
    `${out >= 1000 ? `${(out / 1000).toFixed(1)}k` : out} out tokens`,
  ];
  if (parser.lastTool) parts.push(`last: ${parser.lastTool}`);
  return parts.join(' · ');
}

/** Environment for a claude process isolated in its own HOME. */
export function isolatedEnv(homeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir };
  delete env.CLAUDE_CONFIG_DIR;
  env.DISABLE_AUTOUPDATER = '1';
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  return env;
}

export function mapStatus(result: ResultEvent | undefined, timedOut: boolean): AgentOutput['status'] {
  if (timedOut) return 'timeout';
  if (!result) return 'harness_error';
  if (result.subtype.includes('budget')) return 'budget_exceeded';
  // error_max_turns and similar are the agent's failure, not the harness's: evaluate what it produced.
  if (result.subtype.startsWith('error_max')) return 'completed';
  // An API failure (e.g. not logged in) still reports subtype "success", flagged only by is_error.
  if (result.subtype === 'success') return result.is_error ? 'harness_error' : 'completed';
  return 'harness_error';
}

const versions = new Map<Exec, Promise<string>>();

export const claudeCode: HarnessAdapter = {
  name: 'claude-code',

  version(run: Exec = exec) {
    if (!versions.has(run)) {
      versions.set(run, run(CLAUDE_BIN, ['--version']).then((r) => r.stdout.trim().split(/\s+/)[0] || 'unknown'));
    }
    return versions.get(run)!;
  },

  async installSkills(skills: ResolvedSkill[], ctx: TrialContext) {
    for (const skill of skills) await copyDir(skill.path, join(ctx.workDir, '.claude', 'skills', skill.name));
    if (skills.length) await excludeFromDiff(ctx.workDir, ['/.claude/skills/']);
  },

  async run(input: AgentInput, ctx: TrialContext): Promise<AgentOutput> {
    await mkdir(ctx.homeDir, { recursive: true });
    const args = [
      '-p',
      input.prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      input.candidate.model,
      '--permission-mode',
      'bypassPermissions',
      '--setting-sources',
      'project,local',
      '--no-session-persistence',
      ...(input.maxCostUsd ? ['--max-budget-usd', String(input.maxCostUsd)] : []),
      ...input.candidate.harness.args,
    ];
    const transcript = createWriteStream(ctx.transcriptPath);
    const parser = new StreamParser();
    const started = Date.now();
    const ticker = ctx.log
      ? setInterval(() => ctx.log?.(heartbeat(parser, (Date.now() - started) / 1000)), HEARTBEAT_SEC * 1000)
      : undefined;
    try {
      const r = await ctx.exec(CLAUDE_BIN, args, {
        cwd: ctx.workDir,
        env: isolatedEnv(ctx.homeDir),
        timeoutSec: input.timeoutSec,
        onLine: (line) => {
          transcript.write(`${line}\n`);
          parser.push(line);
        },
      });
      const status = mapStatus(parser.result, r.timedOut);
      return {
        status,
        usage: parser.usage(),
        turns: parser.turns(),
        toolCalls: parser.toolCalls(),
        exploration: parser.exploration(),
        skillsInvoked: parser.skillsInvoked(),
        modelId: parser.model ?? mainModelOf(parser.result?.modelUsage, undefined),
        durationSec: parser.result?.duration_ms ? parser.result.duration_ms / 1000 : r.durationSec,
        error: status === 'harness_error' ? (r.stderr.trim() || parser.result?.result || `exit ${r.code}`).slice(0, 2000) : undefined,
      };
    } catch (err) {
      return {
        status: 'harness_error',
        usage: parser.usage(),
        turns: null,
        toolCalls: null,
        exploration: parser.exploration(),
        skillsInvoked: [],
        modelId: parser.model ?? null,
        durationSec: 0,
        error: String(err),
      };
    } finally {
      clearInterval(ticker);
      await new Promise((res) => transcript.end(res));
    }
  },
};

export interface PrintResult {
  ok: boolean;
  result: ResultEvent | undefined;
  usage: Usage;
  error?: string;
}

/** One-shot `claude -p` with no tools, used by the LLM judge. */
export async function claudePrint(opts: {
  prompt: string;
  model: string;
  jsonSchema?: object;
  cwd: string;
  homeDir: string;
  timeoutSec: number;
  exec: Exec;
}): Promise<PrintResult> {
  await mkdir(opts.homeDir, { recursive: true });
  const args = [
    '-p',
    '--output-format',
    'json',
    '--model',
    opts.model,
    '--tools',
    '',
    '--no-session-persistence',
    ...(opts.jsonSchema ? ['--json-schema', JSON.stringify(opts.jsonSchema)] : []),
  ];
  // Prompt goes through stdin: diffs can exceed argv limits.
  const r = await opts.exec(CLAUDE_BIN, args, {
    cwd: opts.cwd,
    env: isolatedEnv(opts.homeDir),
    timeoutSec: opts.timeoutSec,
    input: opts.prompt,
  });
  let result: ResultEvent | undefined;
  try {
    result = JSON.parse(r.stdout) as ResultEvent;
  } catch {
    /* handled below */
  }
  // Single call with --output-format json: no per-message usage, so no peak context.
  const usage = toUsage(result?.usage, result?.total_cost_usd ?? null, {
    contextWindow: contextWindowOf(result?.modelUsage, opts.model),
  });
  if (!result || result.is_error || r.code !== 0) {
    return { ok: false, result, usage, error: (r.timedOut ? 'timeout' : r.stderr.trim() || result?.result || r.stdout).slice(0, 2000) };
  }
  return { ok: true, result, usage };
}
