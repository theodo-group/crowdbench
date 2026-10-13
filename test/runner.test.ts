import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentOutput, HarnessAdapter } from '../src/harness/types.js';
import { loadProject } from '../src/project.js';
import { loadRegistry } from '../src/registry.js';
import { applyEgress, checkCase, evalForCase, existingTrials, resolveCandidate, runTrial, trialToRerun } from '../src/runner.js';
import type { Sandbox } from '../src/sandbox.js';
import { exec } from '../src/util.js';
import { demoProject, testRegistry } from './helpers.js';

const SOLUTION = `
export function slugify(text) {
  return text.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
`;

/** A fake harness: "solves" the task (or not) without calling any model. */
function fakeAdapter(behavior: 'solve' | 'nothing' | 'timeout', seen?: { crowdbench?: boolean }): HarnessAdapter {
  return {
    name: 'claude-code',
    version: async () => 'fake-1',
    installSkills: async () => {},
    async run(_input, ctx): Promise<AgentOutput> {
      if (seen) seen.crowdbench = existsSync(join(ctx.workDir, '.crowdbench'));
      if (behavior === 'solve') {
        const file = join(ctx.workDir, 'src/strings.js');
        await writeFile(file, (await readFile(file, 'utf8')) + SOLUTION);
      }
      return {
        status: behavior === 'timeout' ? 'timeout' : 'completed',
        usage: {
          inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.01,
          peakContextTokens: 100, contextWindow: 200000,
        },
        turns: 2,
        toolCalls: 3,
        skillsInvoked: ['js-conventions', 'unrelated-builtin'],
        durationSec: 1,
      };
    },
  };
}

async function setup() {
  const registry = await loadRegistry(await testRegistry());
  const project = await loadProject(await demoProject('acme'));
  return { registry, project };
}

describe('runTrial', () => {
  it('scores a solved task as passed, with hidden tests injected', async () => {
    const { registry, project } = await setup();
    const candidate = await resolveCandidate(registry, 'cc-haiku-js-v2', { 'claude-code': fakeAdapter('solve') });
    const { result, artifactsDir } = await runTrial({ registry, project, caseId: 'slugify', candidate, trial: 1, checked: true });

    expect(result.status).toBe('completed');
    expect(result.passed).toBe(true);
    expect(result.score).toBe(1);
    expect(result.sandbox).toBe('none');
    expect(result.case.id).toBe('acme/slugify');
    expect(result.usage.costUsd).toBe(0.01);
    expect(result.skillsInvoked).toEqual(['js-conventions']); // only the candidate's own skills
    expect(result.details).toBeUndefined(); // egress judgment: no diff leaves
    expect(await readFile(join(artifactsDir, 'diff.patch'), 'utf8')).toContain('slugify');
  });

  it('hides .crowdbench from the agent, and grades with the checks as they are on disk', async () => {
    const { registry, project } = await setup();
    const seen: { crowdbench?: boolean } = {};
    const candidate = await resolveCandidate(registry, 'cc-haiku-js-v2', { 'claude-code': fakeAdapter('solve', seen) });
    const { result } = await runTrial({ registry, project, caseId: 'slugify', candidate, trial: 1, checked: true });
    expect(seen.crowdbench).toBe(false);
    expect(result.passed).toBe(true);

    // The person working on the case edits the check; the next trial grades against the edit.
    await writeFile(join(project.dir, '.crowdbench/checks/slugify/slugify.test.js'), 'throw new Error("stricter check");\n');
    const again = await runTrial({ registry, project, caseId: 'slugify', candidate, trial: 2, checked: true });
    expect(again.result.passed).toBe(false);
  });

  it('confines the agent and the evaluators to the trial dir, without credentials for eval commands', async () => {
    const { registry, project } = await setup();
    const confinedTo: string[][] = [];
    const commands: { cmd: string; hasKey: boolean }[] = [];
    const sandbox: Sandbox = {
      mode: 'os',
      confine(dirs) {
        confinedTo.push(dirs);
        return (cmd, args, opts) => {
          commands.push({ cmd, hasKey: 'ANTHROPIC_API_KEY' in (opts?.env ?? process.env) });
          return exec(cmd, args, opts);
        };
      },
      close: async () => {},
    };
    process.env.ANTHROPIC_API_KEY = 'test-key';
    try {
      const candidate = await resolveCandidate(registry, 'cc-haiku-js-v2', { 'claude-code': fakeAdapter('solve') });
      const { result } = await runTrial({ registry, project, caseId: 'slugify', candidate, trial: 1, checked: true, sandbox });
      expect(result.sandbox).toBe('os');
      expect(result.passed).toBe(true);
      expect(confinedTo).toHaveLength(1);
      expect(commands).toEqual([{ cmd: 'bash', hasKey: false }]); // the command evaluator
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('announces the transcript path before anything runs', async () => {
    const { registry, project } = await setup();
    const candidate = await resolveCandidate(registry, 'cc-haiku-js-v1', { 'claude-code': fakeAdapter('nothing') });
    const events: string[] = [];
    const { artifactsDir } = await runTrial({
      registry, project, caseId: 'slugify', candidate, trial: 1, checked: true,
      log: (msg) => events.push(`log: ${msg}`),
      onStart: ({ transcriptPath }) => events.push(`start: ${existsSync(transcriptPath) ? transcriptPath : 'missing'}`),
    });
    expect(events[0]).toBe(`start: ${join(artifactsDir, 'transcript.jsonl')}`);
  });

  it('fails an unsolved task and strips reasons at metrics egress', async () => {
    const { registry, project } = await setup();
    project.config.maxEgress = 'metrics';
    const candidate = await resolveCandidate(registry, 'cc-haiku-js-v1', { 'claude-code': fakeAdapter('nothing') });
    const { result } = await runTrial({ registry, project, caseId: 'slugify', candidate, trial: 1, checked: true });
    expect(result.status).toBe('completed');
    expect(result.passed).toBe(false);
    expect(result.evaluators[0]!.reason).toBeUndefined();
  });

  it('records timeouts as failures without evaluating', async () => {
    const { registry, project } = await setup();
    const candidate = await resolveCandidate(registry, 'cc-haiku-js-v1', { 'claude-code': fakeAdapter('timeout') });
    const { result } = await runTrial({ registry, project, caseId: 'slugify', candidate, trial: 1, checked: true });
    expect(result.status).toBe('timeout');
    expect(result.passed).toBe(false);
    expect(result.evaluators).toEqual([]);
  });

  it('reruns a recorded trial in place, only for this eval version, case and unchanged candidate', async () => {
    const { registry, project } = await setup();
    const adapters = { 'claude-code': fakeAdapter('timeout') };
    const candidate = await resolveCandidate(registry, 'cc-haiku-js-v1', adapters);
    const { result } = await runTrial({ registry, project, caseId: 'slugify', candidate, trial: 2, checked: true });
    const evalDef = registry.evals.get('add-string-helper')!;
    const rerun = (results = [result], cases = ['slugify'], candidates = [candidate]) =>
      trialToRerun(results, evalDef, result.runId, project, cases, candidates);

    expect(rerun()).toMatchObject({ caseId: 'slugify', candidate, trial: 2, replaces: result });
    expect(() => rerun([])).toThrow(/no such result/);
    expect(() => rerun([{ ...result, eval: { ...result.eval, version: 99 } }])).toThrow(/not add-string-helper@/);
    expect(() => rerun(undefined, [])).toThrow(/not one of this project's cases/);
    expect(() => rerun(undefined, undefined, [])).toThrow(/is not being run/);
    expect(() => rerun(undefined, undefined, [{ ...candidate, hash: 'other' }])).toThrow(/has changed since/);
  });

  it('candidate hash changes with the skill content', async () => {
    const { registry } = await setup();
    const adapters = { 'claude-code': fakeAdapter('nothing') };
    const v1 = await resolveCandidate(registry, 'cc-haiku-js-v1', adapters);
    const v2 = await resolveCandidate(registry, 'cc-haiku-js-v2', adapters);
    expect(v1.hash).not.toBe(v2.hash);
    expect(existingTrials([], registry.evals.get('add-string-helper')!, 'acme/slugify', 'cc-haiku-js-v1', v1.hash)).toEqual([]);
  });
});

describe('case hash', () => {
  it('covers the case checks, so edited checks never mix with older results', async () => {
    const dir = await demoProject('acme');
    const before = (await loadProject(dir)).cases.get('slugify')!.hash;
    expect((await loadProject(dir)).cases.get('slugify')!.hash).toBe(before);
    await writeFile(join(dir, '.crowdbench/checks/slugify/slugify.test.js'), '// edited\n');
    expect((await loadProject(dir)).cases.get('slugify')!.hash).not.toBe(before);
  });
});

describe('checkCase', () => {
  it('passes the demo case', async () => {
    const { registry, project } = await setup();
    const outcome = await checkCase(registry, project, 'slugify');
    expect(outcome).toMatchObject({ passed: true, initialScore: 0, endScore: 1 });
  });
});

describe('evalForCase', () => {
  it("requires a test command when the eval runs the case's tests", async () => {
    const { registry, project } = await setup();
    const { test: _, ...kase } = project.cases.get('slugify')!.def;
    expect(() => evalForCase(registry, kase)).toThrow(/no `test` command/);
  });

  it('accepts case criteria only with a criteria judge, and without reusing its names', async () => {
    const { registry, project } = await setup();
    const base = project.cases.get('slugify')!.def;
    const kase = (names: string[]) => ({ ...base, endState: { ...base.endState, criteria: names.map((name) => ({ name, weight: 1 })) } });
    expect(() => evalForCase(registry, kase(['HTMX shell']))).toThrow(/no llm-judge with `criteria`/);
    registry.evals.get('add-string-helper')!.def.evaluators.push({ type: 'llm-judge', model: 'haiku', weight: 1, timeoutSec: 60, criteria: [{ name: 'Docs', weight: 1 }] });
    expect(() => evalForCase(registry, kase(['HTMX shell']))).not.toThrow();
    expect(() => evalForCase(registry, kase(['Docs']))).toThrow(/already one of/);
  });
});

describe('applyEgress', () => {
  it('keeps criterion verdicts but strips their reasons below judgment, without touching the full result', async () => {
    const criteria = [{ name: 'docs', weight: 1, passed: false, reason: 'no JSDoc in src/secret.js' }];
    const full = { egress: 'metrics', evaluators: [{ type: 'llm-judge', weight: 1, score: 0, reason: 'r', criteria }] } as any;
    const out = await applyEgress(full, '', '/nonexistent');
    expect(out.evaluators[0]!.criteria).toEqual([{ name: 'docs', weight: 1, passed: false }]);
    expect(criteria[0]!.reason).toBe('no JSDoc in src/secret.js');
    const judged = await applyEgress({ ...full, egress: 'judgment' }, '', '/nonexistent');
    expect(judged.evaluators[0]!.criteria![0]!.reason).toBe('no JSDoc in src/secret.js');
  });

  it("publishes a case's own criteria by number only below judgment", async () => {
    const criteria = [
      { name: 'docs', weight: 1, passed: true },
      { name: 'Uses the billing-v2 HTMX shell', weight: 2, passed: false, fromCase: true },
    ];
    const full = { egress: 'metrics', evaluators: [{ type: 'llm-judge', weight: 1, score: 0, criteria }] } as any;
    const out = await applyEgress(full, '', '/nonexistent');
    expect(out.evaluators[0]!.criteria!.map((c) => c.name)).toEqual(['docs', 'case criterion 1']);
    expect((await applyEgress({ ...full, egress: 'judgment' }, '', '/nonexistent')).evaluators[0]!.criteria![1]!.name)
      .toBe('Uses the billing-v2 HTMX shell');
  });
});
