import { z } from 'zod';
import type { SandboxMode } from './sandbox.js';

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'must be kebab-case');
/** A kebab-case name or a lowercase GitHub `owner/repo`; prefixes case ids as `<contributor>/<case>`. */
const contributor = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*(\/[a-z0-9._-]+)?$/, 'must be kebab-case or a lowercase owner/repo');

export const EGRESS_LEVELS = ['metrics', 'judgment', 'diff', 'transcript'] as const;
export const Egress = z.enum(EGRESS_LEVELS);
export type Egress = z.infer<typeof Egress>;

export const CommandEvaluator = z.object({
  type: z.literal('command'),
  // Omitted: runs the case's `test` command, which depends on each repo's toolchain and tests.
  run: z.string().optional(),
  weight: z.number().positive().default(1),
  timeoutSec: z.number().positive().default(600),
});

/** One thing the judge checks, met or not: results record each one, so failures show up criterion by criterion. */
export const Criterion = z.object({
  // Short label, shown in results and aggregated across runs: keep it stable within a version.
  name: z.string().min(1),
  // What the judge checks, when the name alone isn't enough.
  description: z.string().optional(),
  weight: z.number().positive().default(1),
});
export type Criterion = z.infer<typeof Criterion>;

export const JudgeEvaluator = z.object({
  type: z.literal('llm-judge'),
  model: z.string().default('sonnet'),
  // Either one free-form rubric (score in [0,1]) or a list of criteria (score = weighted share met).
  rubric: z.string().optional(),
  criteria: z.array(Criterion).min(1).optional(),
  weight: z.number().positive().default(1),
  timeoutSec: z.number().positive().default(300),
});

export const Evaluator = z.discriminatedUnion('type', [CommandEvaluator, JudgeEvaluator]);
export type Evaluator = z.infer<typeof Evaluator>;

const Evaluators = z
  .array(Evaluator)
  .min(1)
  .superRefine((evs, ctx) => {
    evs.forEach((ev, i) => {
      if (ev.type !== 'llm-judge') return;
      if ((ev.rubric === undefined) === (ev.criteria === undefined)) {
        ctx.addIssue({ code: 'custom', path: [i], message: 'llm-judge needs either `rubric` or `criteria`, not both' });
      }
      const names = (ev.criteria ?? []).map((c) => c.name);
      const dup = names.find((n, j) => names.indexOf(n) !== j);
      if (dup) ctx.addIssue({ code: 'custom', path: [i, 'criteria'], message: `duplicate criterion name: ${dup}` });
    });
  });

export const EvalDef = z.object({
  id,
  version: z.number().int().positive(),
  status: z.enum(['open', 'closed']),
  title: z.string(),
  prompt: z.string(),
  vars: z.array(z.string()).default([]),
  candidates: z.array(id).min(1),
  baseline: id.optional(),
  trialsPerCase: z.number().int().positive().default(3),
  limits: z
    .object({
      timeoutSec: z.number().positive().default(1200),
      maxCostUsd: z.number().positive().optional(),
    })
    .default({}),
  evaluators: Evaluators,
  passThreshold: z.number().min(0).max(1).default(1),
});
export type EvalDef = z.infer<typeof EvalDef>;

export const Candidate = z.object({
  id,
  harness: z.object({
    type: z.enum(['claude-code']),
    args: z.array(z.string()).default([]),
  }),
  model: z.string(),
  // "<name>@<version>" → registry skills/<name>/<version>/
  skills: z.array(z.string().regex(/^[a-z0-9-]+@[A-Za-z0-9._-]+$/, 'must be name@version')).default([]),
  // Prepares what the candidate brings beyond skills (e.g. a prebuilt code index), after the case's setup.
  // Runs confined like the agent, without credentials; what it writes is the agent's starting state, not its diff.
  setup: z.array(z.string()).default([]),
});
export type Candidate = z.infer<typeof Candidate>;

export const CaseDef = z.object({
  id,
  // "<eval id>" or "<eval id>@<version>"
  eval: z.string().regex(/^[a-z0-9-]+(@\d+)?$/),
  initialState: z.string(),
  setup: z.array(z.string()).default([]),
  vars: z.record(z.string()).default({}),
  // Tests the result; run by the eval's command evaluators that have no `run` of their own.
  test: z.string().optional(),
  endState: z
    .object({
      // Reference solution: the self-check must pass here, and the judge sees its diff.
      ref: z.string().optional(),
      hiddenFiles: z
        .never({ invalid_type_error: 'hiddenFiles is gone: put the checks in .crowdbench/checks/<case id>/ (copied in after the agent stops) and point `test` at them' })
        .optional(),
      expected: z.string().optional(),
      // Case-specific criteria, judged with the eval's criteria. Names leave the machine only at `judgment` egress.
      criteria: z.array(Criterion).min(1).optional(),
    })
    .default({}),
  egress: Egress.default('metrics'),
});
export type CaseDef = z.infer<typeof CaseDef>;

export const ProjectConfig = z.object({
  contributor,
  maxEgress: Egress.default('metrics'),
  /** Widens `--sandbox os` for what this project's tests need. */
  sandbox: z
    .object({
      // Beyond the Anthropic API, e.g. registry.npmjs.org, pypi.org.
      allowedDomains: z.array(z.string()).default([]),
      // Toolchains under $HOME the agent and the evaluators must read, e.g. ~/.cargo, ~/.pyenv.
      allowRead: z.array(z.string()).default([]),
    })
    .default({}),
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;

/**
 * Registry `site.yaml`: what the public site may show. Opt-in: only listed skills and evals
 * appear, under the public wording given here, never their registry definitions.
 */
export const SiteConfig = z.object({
  skills: z.record(id, z.object({ title: z.string().min(1), summary: z.string().min(1) })).default({}),
  evals: z.record(id, z.object({ title: z.string().min(1) })).default({}),
});
export type SiteConfig = z.infer<typeof SiteConfig>;

export type TrialStatus =
  | 'completed'
  | 'timeout'
  | 'budget_exceeded'
  | 'harness_error'
  | 'setup_error'
  | 'eval_error';

/** Statuses caused by infrastructure, excluded from success metrics. */
export const INFRA_ERRORS: readonly TrialStatus[] = ['harness_error', 'setup_error', 'eval_error'];

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
  /**
   * Largest prompt of a single model call (input + cache read + cache creation tokens).
   * Null when unknown; absent in results from before it was recorded, so read it as `?? null`.
   */
  peakContextTokens: number | null;
  /** Context window of the main model, as reported by the harness. Null/absent when unknown. */
  contextWindow: number | null;
}

/** The agent's context building: everything it did before its first file edit. */
export interface Exploration {
  /** Model calls up to and including the one that made the first edit. */
  calls: number;
  /** Tool calls before the first edit. */
  toolCalls: number;
  /** Prompt tokens (input + cache read + cache creation) summed over those calls. */
  promptTokens: number;
  /** Prompt size of the call that made the first edit: the context the agent built. */
  contextTokens: number;
}

export interface CriterionResult {
  name: string;
  weight: number;
  passed: boolean;
  reason?: string;
  /** Comes from the case, not the eval: below `judgment` egress its name is replaced by "case criterion N". */
  fromCase?: true;
}

export interface EvaluatorResult {
  type: Evaluator['type'];
  weight: number;
  score: number;
  reason?: string;
  error?: string;
  /** Per-criterion verdicts of a judge with `criteria`, in definition order. */
  criteria?: CriterionResult[];
  /** Model the judge actually ran (its `model` may be an alias); absent when unknown or older. */
  modelId?: string;
}

export interface Result {
  schema: 1;
  runId: string;
  eval: { id: string; version: number; hash: string };
  /**
   * `model` is the candidate's setting, possibly an alias that moves to newer models over time;
   * `modelId` is the model the harness actually ran (absent when unknown or older).
   */
  candidate: { id: string; hash: string; harness: string; harnessVersion: string; model: string; modelId?: string };
  case: { id: string; hash: string; checked: boolean };
  contributor: string;
  trial: number;
  status: TrialStatus;
  score: number;
  passed: boolean;
  evaluators: EvaluatorResult[];
  usage: Usage;
  evalUsage: Usage;
  time: { setupSec: number; agentSec: number; evalSec: number; totalSec: number };
  turns: number | null;
  toolCalls: number | null;
  /** Null when the agent never edited a file; absent in results from before it was recorded. */
  exploration?: Exploration | null;
  /** Candidate skills the agent actually loaded during the trial. */
  skillsInvoked: string[];
  /** How the agent and the evaluators were confined (absent in results from before sandbox modes). */
  sandbox?: SandboxMode;
  startedAt: string;
  egress: Egress;
  /** Set when the command evaluators graded the trial again later (`crowd rescore`), with the case's checks then. */
  rescoredAt?: string;
  error?: string;
  details?: { diff?: string; transcript?: string };
}

export function egressAllows(level: Egress, needed: Egress): boolean {
  return EGRESS_LEVELS.indexOf(level) >= EGRESS_LEVELS.indexOf(needed);
}

export function minEgress(a: Egress, b: Egress): Egress {
  return EGRESS_LEVELS.indexOf(a) <= EGRESS_LEVELS.indexOf(b) ? a : b;
}
