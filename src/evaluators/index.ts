import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { claudePrint } from '../harness/claude-code.js';
import { addUsage, emptyUsage } from '../harness/types.js';
import type { Exec } from '../sandbox.js';
import type { CommandEvaluator, Evaluator, EvaluatorResult, JudgeEvaluator, Usage } from '../schema.js';
import { renderTemplate, truncate } from '../util.js';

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
    reason: r.code === 0 ? undefined : truncate(`exit ${r.code}: ${(r.stderr || r.stdout).trim()}`, 1000),
  };
}

const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    score: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string' },
  },
  required: ['score', 'reason'],
};

export function judgePrompt(ev: z.infer<typeof JudgeEvaluator>, ctx: EvalContext): string {
  const sections = [
    'You are grading the work of a coding agent. Be strict and objective.',
    `## Task given to the agent\n\n${ctx.task}`,
    `## Grading rubric\n\n${ev.rubric}`,
  ];
  if (ctx.expected) sections.push(`## Expected result\n\n${ctx.expected}`);
  if (ctx.referenceDiff) {
    sections.push(
      '## Reference solution (one acceptable solution; other correct approaches are fine)\n\n' +
        `\`\`\`diff\n${truncate(ctx.referenceDiff, 60_000)}\n\`\`\``,
    );
  }
  sections.push(`## Agent's changes\n\n\`\`\`diff\n${truncate(ctx.diff, 120_000) || '(no changes)'}\n\`\`\``);
  sections.push(
    'Respond with a score between 0 (rubric not met at all) and 1 (fully met), and a short reason.',
  );
  return sections.join('\n\n');
}

export async function runJudge(
  ev: z.infer<typeof JudgeEvaluator>,
  ctx: EvalContext,
): Promise<{ result: EvaluatorResult; usage: Usage }> {
  const base = { type: ev.type, weight: ev.weight };
  const cwd = join(ctx.scratchDir, 'judge');
  await mkdir(cwd, { recursive: true });
  const r = await claudePrint({
    prompt: judgePrompt(ev, ctx),
    model: ev.model,
    jsonSchema: JUDGE_SCHEMA,
    cwd,
    homeDir: join(ctx.scratchDir, 'judge-home'),
    timeoutSec: ev.timeoutSec,
    exec: ctx.exec,
  });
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
  if (typeof verdict?.score !== 'number') {
    return { result: { ...base, score: 0, error: 'judge returned no score' }, usage: r.usage };
  }
  return {
    result: { ...base, score: Math.min(1, Math.max(0, verdict.score)), reason: String(verdict.reason ?? '') },
    usage: r.usage,
  };
}

export async function runEvaluators(evaluators: Evaluator[], ctx: EvalContext): Promise<EvaluationOutcome> {
  const results: EvaluatorResult[] = [];
  let usage = emptyUsage();
  for (const ev of evaluators) {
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
