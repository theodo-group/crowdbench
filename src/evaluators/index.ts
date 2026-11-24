import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { claudePrint, mainModelOf } from '../harness/claude-code.js';
import { addUsage, emptyUsage } from '../harness/types.js';
import type { Exec } from '../sandbox.js';
import type { CommandEvaluator, Criterion, CriterionResult, Evaluator, EvaluatorResult, JudgeEvaluator, Usage } from '../schema.js';
import { renderTemplate, truncate, truncateStart } from '../util.js';

export interface EvalContext {
  workDir: string;
  /** Scratch space for evaluators (judge HOME, cwd). */
  scratchDir: string;
  vars: Record<string, string>;
  /** The case's test command, for command evaluators without `run`. */
  test?: string;
  task: string;
  diff: string;
  referenceDiff?: string;
  expected?: string;
  /** The case's own criteria, judged after the eval's by its first judge with criteria. */
  caseCriteria?: Criterion[];
  /** Runs command evaluators and the judge, confined by the sandbox. */
  exec: Exec;
}

export interface EvaluationOutcome {
  evaluators: EvaluatorResult[];
  score: number;
  usage: Usage;
  /** Set when an evaluator itself failed (not the agent): the trial is an eval_error. */
  error?: string;
}

export async function runCommand(ev: z.infer<typeof CommandEvaluator>, ctx: EvalContext): Promise<EvaluatorResult> {
  const base = { type: ev.type, weight: ev.weight };
  const command = ev.run !== undefined ? renderTemplate(ev.run, ctx.vars) : ctx.test;
  if (!command) throw new Error('command evaluator has no `run` and the case no `test`');
  // Eval commands come from the registry: they get no credentials.
  const { ANTHROPIC_API_KEY: _, CLAUDE_CODE_OAUTH_TOKEN: __, ...env } = process.env;
  const r = await ctx.exec('bash', ['-c', command], { cwd: ctx.workDir, env, timeoutSec: ev.timeoutSec });
  if (r.timedOut) return { ...base, score: 0, reason: `timed out after ${ev.timeoutSec}s` };
  const last = r.stdout.trim().split('\n').pop() ?? '';
  try {
    const parsed = JSON.parse(last);
    if (typeof parsed?.score === 'number') {
      return { ...base, score: Math.min(1, Math.max(0, parsed.score)), reason: parsed.reason };
    }
  } catch {
    /* not a JSON score line: exit code decides */
  }
  return {
    ...base,
    score: r.code === 0 ? 1 : 0,
    reason: r.code === 0 ? undefined : `exit ${r.code}: ${truncateStart([r.stdout, r.stderr].map((o) => o.trim()).filter(Boolean).join('\n'), 1000)}`,
  };
}

const RUBRIC_SCHEMA = {
  type: 'object',
  properties: {
    score: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string' },
  },
  required: ['score', 'reason'],
};

const CRITERIA_SCHEMA = {
  type: 'object',
  properties: {
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'integer' }, passed: { type: 'boolean' }, reason: { type: 'string' } },
        required: ['id', 'passed', 'reason'],
      },
    },
  },
  required: ['criteria'],
};

export function judgePrompt(ev: z.infer<typeof JudgeEvaluator>, ctx: EvalContext): string {
  const sections = [
    'You are grading the work of a coding agent. Be strict and objective.',
    `## Task given to the agent\n\n${ctx.task}`,
  ];
  if (ev.criteria) {
    const list = ev.criteria
      .map((c, i) => `${i + 1}. **${c.name}**${c.description ? `: ${c.description.trim()}` : ''}`)
      .join('\n');
    sections.push(`## Grading criteria\n\nJudge each criterion on its own, as met or not met.\n\n${list}`);
  } else {
    sections.push(`## Grading rubric\n\n${ev.rubric}`);
  }
  if (ctx.expected) {
    const note = ev.criteria ? 'Context for the criteria above; never fail a criterion over a point it says is not graded.\n\n' : '';
    sections.push(`## Expected result\n\n${note}${ctx.expected}`);
  }
  if (ctx.referenceDiff) {
    sections.push(
      '## Reference solution (one acceptable solution; other correct approaches are fine)\n\n' +
        `\`\`\`diff\n${truncate(ctx.referenceDiff, 60_000)}\n\`\`\``,
    );
  }
  sections.push(`## Agent's changes\n\n\`\`\`diff\n${truncate(ctx.diff, 120_000) || '(no changes)'}\n\`\`\``);
  sections.push(
    ev.criteria
      ? `For each of the ${ev.criteria.length} criteria, by its number (id), answer whether it is met (passed) and give a short reason.`
      : 'Respond with a score between 0 (rubric not met at all) and 1 (fully met), and a short reason.',
  );
  return sections.join('\n\n');
}

/** Turns the judge's output into a result; throws when it doesn't fit the expected shape. */
export function parseVerdict(ev: z.infer<typeof JudgeEvaluator>, verdict: any): Omit<EvaluatorResult, 'type' | 'weight'> {
  if (!ev.criteria) {
    if (typeof verdict?.score !== 'number') throw new Error('judge returned no score');
    return { score: Math.min(1, Math.max(0, verdict.score)), reason: String(verdict.reason ?? '') };
  }
  const answers = Array.isArray(verdict?.criteria) ? verdict.criteria : [];
  const criteria: CriterionResult[] = ev.criteria.map((c, i) => {
    const a = answers.find((x: any) => x?.id === i + 1);
    if (typeof a?.passed !== 'boolean') throw new Error(`judge gave no verdict for criterion ${i + 1} (${c.name})`);
    return {
      name: c.name,
      weight: c.weight,
      passed: a.passed,
      reason: String(a.reason ?? ''),
      ...((c as { fromCase?: true }).fromCase ? { fromCase: true as const } : {}),
    };
  });
  const total = criteria.reduce((s, c) => s + c.weight, 0);
  const met = criteria.filter((c) => c.passed);
  const failed = criteria.filter((c) => !c.passed).map((c) => c.name);
  return {
    score: met.reduce((s, c) => s + c.weight, 0) / total,
    reason: `${met.length} of ${criteria.length} criteria met${failed.length ? `; not met: ${failed.join(', ')}` : ''}`,
    criteria,
  };
}

export async function runJudge(
  ev: z.infer<typeof JudgeEvaluator>,
  ctx: EvalContext,
): Promise<{ result: EvaluatorResult; usage: Usage }> {
  const base: EvaluatorResult = { type: ev.type, weight: ev.weight, score: 0 };
  const cwd = join(ctx.scratchDir, 'judge');
  await mkdir(cwd, { recursive: true });
  const r = await claudePrint({
    prompt: judgePrompt(ev, ctx),
    model: ev.model,
    jsonSchema: ev.criteria ? CRITERIA_SCHEMA : RUBRIC_SCHEMA,
    cwd,
    homeDir: join(ctx.scratchDir, 'judge-home'),
    timeoutSec: ev.timeoutSec,
    exec: ctx.exec,
  });
  const modelId = mainModelOf(r.result?.modelUsage, ev.model);
  if (modelId) base.modelId = modelId;
  if (!r.ok) return { result: { ...base, score: 0, error: `judge failed: ${r.error}` }, usage: r.usage };
  let verdict: any = r.result?.structured_output;
  if (!verdict) {
    const text = r.result?.result ?? '';
    const match = text.match(/\{[\s\S]*\}/);
    try {
      verdict = match ? JSON.parse(match[0]) : undefined;
    } catch {
      /* handled below */
    }
  }
  try {
    return { result: { ...base, ...parseVerdict(ev, verdict) }, usage: r.usage };
  } catch (err) {
    return { result: { ...base, score: 0, error: (err as Error).message }, usage: r.usage };
  }
}

/** Adds the case's criteria to the eval's first judge with criteria, marked as coming from the case. */
export function withCaseCriteria(evaluators: Evaluator[], caseCriteria: Criterion[] = []): Evaluator[] {
  const i = evaluators.findIndex((e) => e.type === 'llm-judge' && e.criteria);
  const judge = evaluators[i];
  if (!caseCriteria.length || judge?.type !== 'llm-judge') return evaluators;
  const criteria = [...judge.criteria!, ...caseCriteria.map((c) => ({ ...c, fromCase: true as const }))];
  return evaluators.map((e, j) => (j === i ? { ...judge, criteria } : e));
}

export async function runEvaluators(evaluators: Evaluator[], ctx: EvalContext): Promise<EvaluationOutcome> {
  const results: EvaluatorResult[] = [];
  let usage = emptyUsage();
  for (const ev of withCaseCriteria(evaluators, ctx.caseCriteria)) {
    try {
      if (ev.type === 'command') results.push(await runCommand(ev, ctx));
      else {
        const j = await runJudge(ev, ctx);
        results.push(j.result);
        usage = addUsage(usage, j.usage);
      }
    } catch (err) {
      results.push({ type: ev.type, weight: ev.weight, score: 0, error: String(err) });
    }
  }
  const failed = results.find((r) => r.error);
  return { evaluators: results, score: weightedScore(results), usage, error: failed?.error };
}

export function weightedScore(results: EvaluatorResult[]): number {
  const total = results.reduce((s, r) => s + r.weight, 0);
  return total === 0 ? 0 : results.reduce((s, r) => s + r.weight * r.score, 0) / total;
}
