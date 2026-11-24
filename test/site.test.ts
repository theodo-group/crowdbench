import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadRegistry, loadResults, writeRegistryResult } from '../src/registry.js';
import type { Candidate, Result } from '../src/schema.js';
import { buildSiteData, loadSiteConfig, modelName, renderSite } from '../src/site.js';
import { testRegistry } from './helpers.js';

function result(candidate: string, passed: boolean, over: Partial<Result> = {}): Result {
  return {
    schema: 1,
    runId: `run-${Math.random().toString(36).slice(2)}`,
    eval: { id: 'add-string-helper', version: 1, hash: 'evalhash-secret' },
    candidate: { id: candidate, hash: 'candhash-secret', harness: 'claude-code', harnessVersion: '9.9.9', model: 'haiku' },
    case: { id: 'acme-secret/billing-case', hash: 'casehash-secret', checked: true },
    contributor: 'acme-secret',
    trial: 1,
    status: 'completed',
    score: passed ? 0.9 : 0.4,
    passed,
    evaluators: [{ type: 'llm-judge', weight: 1, score: 0.9, reason: 'judge-reason-secret' }],
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 1.23, peakContextTokens: null, contextWindow: null },
    evalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.1, peakContextTokens: null, contextWindow: null },
    time: { setupSec: 0, agentSec: 10, evalSec: 0, totalSec: 10 },
    turns: 3,
    toolCalls: 5,
    skillsInvoked: candidate === 'cc-haiku-js-v2' ? ['js-conventions'] : [],
    startedAt: '2026-09-30T10:00:00Z',
    egress: 'metrics',
    ...over,
  };
}

/** Example registry with a skill-free baseline, a site.yaml and results for both candidates. */
async function siteRegistry(siteYaml: string): Promise<string> {
  const dir = await testRegistry();
  await writeFile(join(dir, 'candidates/cc-haiku-plain.yaml'), 'id: cc-haiku-plain\nharness:\n  type: claude-code\nmodel: haiku\n');
  await writeFile(join(dir, 'candidates/cc-sonnet-plain.yaml'), 'id: cc-sonnet-plain\nharness:\n  type: claude-code\nmodel: sonnet\n');
  const evalPath = join(dir, 'evals/add-string-helper.yaml');
  const evalYaml = (await readFile(evalPath, 'utf8'))
    .replace('candidates: [cc-haiku-js-v1, cc-haiku-js-v2]', 'candidates: [cc-haiku-plain, cc-haiku-js-v1, cc-haiku-js-v2, cc-sonnet-plain]')
    .replace('baseline: cc-haiku-js-v1', 'baseline: cc-haiku-plain');
  await writeFile(evalPath, evalYaml);
  await writeFile(join(dir, 'site.yaml'), siteYaml);
  // Distinct start times: runs are shown in chronological order.
  const at = (i: number) => ({ startedAt: `2026-09-30T10:0${i}:00Z` });
  for (const [i, passed] of [false, false, true].entries()) await writeRegistryResult(dir, result('cc-haiku-plain', passed, at(i)));
  for (const [i, passed] of [true, true, true].entries()) await writeRegistryResult(dir, result('cc-haiku-js-v2', passed, at(i)));
  await writeRegistryResult(dir, result('cc-haiku-js-v2', false, { status: 'harness_error' }));
  await writeRegistryResult(dir, result('cc-haiku-js-v2', true, { startedAt: '2026-10-02T08:00:00Z' }));
  for (const [i, passed] of [true, true, false].entries()) await writeRegistryResult(dir, result('cc-sonnet-plain', passed, at(i)));
  return dir;
}

const SITE = `skills:
  js-conventions:
    title: JS conventions
    summary: Keeps new code in the style of the codebase.
evals:
  add-string-helper:
    title: Add a small helper function
`;

async function build(dir: string) {
  const registry = await loadRegistry(dir);
  return buildSiteData(registry, await loadResults(dir), await loadSiteConfig(dir));
}

it('compares each candidate with the baseline, over valid runs', async () => {
  const data = await build(await siteRegistry(SITE));
  expect(data.comparisons).toHaveLength(2);
  const [skill, model] = data.comparisons;
  expect(skill).toMatchObject({
    subject: 'skill',
    title: 'JS conventions',
    task: 'Add a small helper function',
    setup: 'Claude Haiku in Claude Code',
    baselineLabel: 'Without the skill',
    candidateLabel: 'With the skill',
    gainLabel: 'points with the skill',
    baseline: { runs: [false, false, true] },
    candidate: { runs: [true, true, true, true] },
    skillUseRate: 1,
    projects: 1,
    verdict: 'inconclusive',
  });
  expect(model).toMatchObject({
    subject: 'model',
    title: 'Claude Sonnet',
    setup: 'Claude Code',
    baselineLabel: 'Claude Haiku',
    candidateLabel: 'Claude Sonnet',
    gainLabel: 'points over Claude Haiku',
    candidate: { runs: [true, true, false] },
    skillUseRate: null,
  });
  expect(data.totals).toEqual({ comparisons: 2, tasks: 1, runs: 10, projects: 1 });
  expect(data.updated).toBe('2026-10-02');
});

/** Adds an in-memory candidate to the loaded registry, with three passing runs. */
async function withCandidate(dir: string, id: string, over: Partial<Candidate>) {
  const registry = await loadRegistry(dir);
  const def: Candidate = { id, harness: { type: 'claude-code', args: [] }, model: 'haiku', skills: [], setup: [], ...over };
  registry.candidates.set(id, { def, hash: 'x' });
  const results = [...(await loadResults(dir)), ...[0, 1, 2].map((i) => result(id, true, { startedAt: `2026-09-30T11:0${i}:00Z` }))];
  return buildSiteData(registry, results, await loadSiteConfig(dir));
}

it("skips a candidate whose own setup differs from the baseline's, even when one other thing differs", async () => {
  const data = await withCandidate(await siteRegistry(SITE), 'sonnet-indexed', { model: 'sonnet', setup: ['build-index'] });
  expect(data.comparisons).toHaveLength(2);
});

it('compares harnesses when only the harness differs', async () => {
  const data = await withCandidate(await siteRegistry(SITE), 'other-harness', { harness: { type: 'codex' as never, args: [] } });
  expect(data.comparisons.find((c) => c.subject === 'harness')).toMatchObject({
    title: 'codex',
    setup: 'Claude Haiku',
    baselineLabel: 'Claude Code',
    candidateLabel: 'codex',
  });
});

it('skips a candidate that changes more than one thing, since the gain could not be attributed', async () => {
  const dir = await siteRegistry(SITE);
  const both = await withCandidate(dir, 'model-and-skill', { model: 'sonnet', skills: ['js-conventions@v2'] });
  expect(both.comparisons).toHaveLength(2);
  const noChange = await withCandidate(dir, 'identical', {});
  expect(noChange.comparisons).toHaveLength(2);
});

it('never puts registry internals on the page', async () => {
  const dir = await siteRegistry(SITE);
  const html = await renderSite(await build(dir));
  expect(html).toContain('JS conventions');
  const skillFile = await readFile(join(dir, 'skills/js-conventions/v2/SKILL.md'), 'utf8');
  const secrets = [
    'acme-secret', 'billing-case', 'evalhash', 'candhash', 'casehash', 'judge-reason', '9.9.9', '1.23',
    'cc-haiku', 'cc-sonnet', 'add-string-helper', 'js-conventions', 'Add a string helper', '{{fn}}',
    skillFile.split('\n').find((l) => l.startsWith('- '))!.slice(2, 40),
  ];
  for (const s of secrets) expect(html, s).not.toContain(s);
});

it('shows only what site.yaml lists', async () => {
  const noEval = await build(await siteRegistry('skills:\n  js-conventions: { title: A, summary: B }\n'));
  expect(noEval.comparisons).toEqual([]);
  expect(await renderSite(noEval)).toContain('No published results yet');
  // A skill that isn't listed stays off the page; model and harness comparisons need no listing.
  const noSkill = await build(await siteRegistry('evals:\n  add-string-helper: { title: T }\n'));
  expect(noSkill.comparisons.map((c) => c.subject)).toEqual(['model']);
});

it('names models for people', () => {
  expect(modelName('claude-opus-5-5')).toBe('Claude Opus 5.5');
  expect(modelName('sonnet')).toBe('Claude Sonnet');
  expect(modelName('gpt-x')).toBe('gpt-x');
});
