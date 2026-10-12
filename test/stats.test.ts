import { describe, expect, it } from 'vitest';
import type { Result } from '../src/schema.js';
import { candidateStats, criterionStats, pairedDelta, percentile, summarizeEval, verdict, wilson } from '../src/stats.js';

function result(over: Partial<Omit<Result, 'candidate'>> & { candidate: string; caseId: string }): Result {
  const { candidate, caseId, ...rest } = over;
  return {
    schema: 1,
    runId: Math.random().toString(36),
    eval: { id: 'e', version: 1, hash: 'h' },
    candidate: { id: candidate, hash: 'c', harness: 'claude-code', harnessVersion: '1', model: 'm' },
    case: { id: caseId, hash: 'x', checked: true },
    contributor: 'p',
    trial: 1,
    status: 'completed',
    score: 1,
    passed: true,
    evaluators: [],
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 1, peakContextTokens: null, contextWindow: null },
    evalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.1, peakContextTokens: null, contextWindow: null },
    time: { setupSec: 0, agentSec: 10, evalSec: 0, totalSec: 10 },
    turns: 3,
    toolCalls: 5,
    skillsInvoked: [],
    startedAt: '2026-01-01T00:00:00Z',
    egress: 'metrics',
    ...rest,
  };
}

describe('wilson', () => {
  it('matches known values', () => {
    const ci = wilson(8, 10);
    expect(ci.low).toBeCloseTo(0.49, 2);
    expect(ci.high).toBeCloseTo(0.943, 2);
  });
  it('is [0,1] without data', () => expect(wilson(0, 0)).toEqual({ low: 0, high: 1 }));
});

it('percentile interpolates', () => {
  expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
  expect(percentile([], 0.5)).toBeNull();
});

describe('candidateStats', () => {
  it('excludes infra errors and computes cost per success', () => {
    const s = candidateStats('a', [
      result({ candidate: 'a', caseId: 'c1' }),
      result({ candidate: 'a', caseId: 'c1', passed: false, score: 0.5 }),
      result({ candidate: 'a', caseId: 'c1', status: 'setup_error', passed: false, score: 0 }),
    ]);
    expect(s.valid).toBe(2);
    expect(s.infraErrors).toBe(1);
    expect(s.successRate).toBe(0.5);
    expect(s.meanScore).toBe(0.75);
    expect(s.costPerSuccessUsd).toBe(2);
  });

  it('averages peak context over trials that recorded it', () => {
    const base = result({ candidate: 'a', caseId: 'c1' }).usage;
    const { peakContextTokens: _, contextWindow: __, ...legacy } = base; // result stored before the fields existed
    const s = candidateStats('a', [
      result({ candidate: 'a', caseId: 'c1', usage: { ...base, peakContextTokens: 1000 } }),
      result({ candidate: 'a', caseId: 'c1', usage: { ...base, peakContextTokens: 3000 } }),
      result({ candidate: 'a', caseId: 'c1', usage: { ...base, peakContextTokens: null } }),
      result({ candidate: 'a', caseId: 'c1', usage: legacy as Result['usage'] }),
      result({ candidate: 'a', caseId: 'c1', status: 'harness_error', usage: { ...base, peakContextTokens: 90000 } }),
    ]);
    expect(s.meanPeakContextTokens).toBe(2000);
    expect(candidateStats('a', [result({ candidate: 'a', caseId: 'c1' })]).meanPeakContextTokens).toBeNull();
  });
});

describe('pairedDelta', () => {
  it('only compares shared cases', () => {
    const a = [result({ candidate: 'a', caseId: 'c1' }), result({ candidate: 'a', caseId: 'only-a' })];
    const b = [result({ candidate: 'b', caseId: 'c1', passed: false, score: 0, usage: { ...a[0]!.usage, costUsd: 3 } })];
    const d = pairedDelta(a, b)!;
    expect(d.cases).toBe(1);
    expect(d.successRate).toBe(1);
    expect(d.costUsd).toBe(-2);
  });
  it('is null without shared cases', () => {
    expect(pairedDelta([result({ candidate: 'a', caseId: 'x' })], [result({ candidate: 'b', caseId: 'y' })])).toBeNull();
  });
});

it('summarizeEval builds per-case rows and deltas', () => {
  const s = summarizeEval(
    { id: 'e', version: 1, status: 'open', title: 't', candidates: ['a', 'b'], baseline: 'a', trialsPerCase: 1 },
    [result({ candidate: 'a', caseId: 'c1', passed: false, score: 0 }), result({ candidate: 'b', caseId: 'c1' })],
  );
  expect(s.candidates.find((c) => c.candidate === 'b')!.delta!.successRate).toBe(1);
  expect(s.byCase[0]!.candidates.b!.passes).toBe(1);
});

describe('verdict', () => {
  const many = (candidate: string, passes: number, n: number) =>
    Array.from({ length: n }, (_, i) => result({ candidate, caseId: 'c1', passed: i < passes, score: i < passes ? 1 : 0 }));
  it('is better only when intervals do not overlap', () => {
    const a = many('a', 20, 20);
    const b = many('b', 4, 20);
    const v = verdict(candidateStats('a', a), candidateStats('b', b), pairedDelta(a, b));
    expect(v.kind).toBe('better');
  });
  it('is inconclusive with few runs, and says why', () => {
    const a = many('a', 3, 3);
    const b = many('b', 2, 3);
    const v = verdict({ ...candidateStats('a', a), skillUseRate: 0 }, candidateStats('b', b), pairedDelta(a, b));
    expect(v.kind).toBe('inconclusive');
    expect(v.caveats.join(' ')).toMatch(/overlap.*only 3 runs.*never loaded/);
  });
});

describe('criterionStats', () => {
  const judged = (passed: [boolean, boolean], status: Result['status'] = 'completed') =>
    result({
      candidate: 'a',
      caseId: 'x',
      status,
      evaluators: [{ type: 'llm-judge', weight: 1, score: 0, criteria: [
        { name: 'docs', weight: 1, passed: passed[0] },
        { name: 'style', weight: 1, passed: passed[1] },
      ] }],
    });

  it('counts how often each criterion was met, leaving out broken runs', () => {
    expect(criterionStats([judged([true, false]), judged([true, true]), judged([false, false], 'eval_error')])).toEqual([
      { name: 'docs', judged: 2, passes: 2, rate: 1 },
      { name: 'style', judged: 2, passes: 1, rate: 0.5 },
    ]);
    expect(candidateStats('a', [judged([false, true])]).criteria.map((c) => c.passes)).toEqual([0, 1]);
  });
});
