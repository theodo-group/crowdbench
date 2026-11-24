import { describe, expect, it } from 'vitest';
import type { Result } from '../src/schema.js';
import {
  caseAwareInterval, caseCorrelation, candidateStats, criterionStats, effectiveRuns, pairedDelta, passAllK, percentile,
  summarizeEval, verdict, wilson,
} from '../src/stats.js';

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
  // One run per case by default; `oneCase` puts every run on the same case.
  const many = (candidate: string, passes: number, n: number, oneCase = false) =>
    Array.from({ length: n }, (_, i) =>
      result({ candidate, caseId: oneCase ? 'c1' : `c${i}`, passed: i < passes, score: i < passes ? 1 : 0 }));
  it('is better only when intervals do not overlap', () => {
    const a = many('a', 20, 20);
    const b = many('b', 4, 20);
    const v = verdict(candidateStats('a', a), candidateStats('b', b), pairedDelta(a, b));
    expect(v.kind).toBe('better');
  });
  it('is inconclusive when all the runs come from a single case', () => {
    const a = many('a', 20, 20, true);
    const b = many('b', 4, 20, true);
    expect(verdict(candidateStats('a', a), candidateStats('b', b), pairedDelta(a, b)).kind).toBe('inconclusive');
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

describe('case-aware intervals', () => {
  const t = (runs: number, passes: number) => ({ runs, passes });

  it('treats one run per case as independent', () => {
    const cases = Array.from({ length: 10 }, (_, i) => t(1, i < 8 ? 1 : 0));
    expect(caseCorrelation(cases)).toBe(0);
    expect(effectiveRuns(cases)).toBe(10);
    expect(caseAwareInterval(cases)).toEqual(wilson(8, 10));
  });

  it('counts cases, not runs, when runs of a case always agree', () => {
    const cases = [t(3, 3), t(3, 3), t(3, 0), t(3, 3), t(3, 0)];
    expect(caseCorrelation(cases)).toBe(1);
    expect(effectiveRuns(cases)).toBeCloseTo(5);
    expect(caseAwareInterval(cases).low).toBeCloseTo(wilson(3, 5).low);
  });

  it('is as wide as one run for a single case, however many runs it has', () => {
    expect(effectiveRuns([t(20, 20)])).toBeCloseTo(1);
    expect(caseAwareInterval([t(20, 20)]).low).toBeLessThan(0.3);
  });

  it('does not narrow the interval when a run fails', () => {
    const allPass = caseAwareInterval([t(5, 5), t(5, 5)]);
    const oneFail = caseAwareInterval([t(5, 5), t(5, 4)]);
    expect(oneFail.high - oneFail.low).toBeGreaterThanOrEqual(allPass.high - allPass.low);
  });

  it('keeps nearly all runs when outcomes vary within cases', () => {
    const cases = [t(4, 2), t(4, 2), t(4, 2), t(4, 2)];
    expect(caseCorrelation(cases)).toBe(0);
    expect(effectiveRuns(cases)).toBeCloseTo(16);
  });

  it('widens the candidate interval when passes cluster in some cases', () => {
    const rs = ['c1', 'c2', 'c3', 'c4'].flatMap((c, i) =>
      [1, 2, 3].map(() => result({ candidate: 'a', caseId: c, passed: i < 2, score: i < 2 ? 1 : 0 })),
    );
    const s = candidateStats('a', rs);
    const naive = wilson(6, 12);
    expect(s.effectiveRuns).toBeCloseTo(4);
    expect(s.successInterval!.high - s.successInterval!.low).toBeGreaterThan(naive.high - naive.low);
  });
});

describe('passAllK', () => {
  const t = (runs: number, passes: number) => ({ runs, passes });
  it('is the chance that k runs drawn from the case all pass', () => {
    expect(passAllK([t(3, 3)])!.rate).toBe(1);
    expect(passAllK([t(3, 2)])!.rate).toBe(0);
    expect(passAllK([t(4, 3)])!.rate).toBeCloseTo(0.25); // C(3,3)/C(4,3)
  });
  it('averages over cases with at least k runs, and is null without any', () => {
    expect(passAllK([t(3, 3), t(3, 0), t(2, 2)])).toEqual({ k: 3, rate: 0.5, cases: 2 });
    expect(passAllK([t(2, 2)])).toBeNull();
  });
  it('is part of the candidate stats, with the models actually run', () => {
    const rs = [1, 2, 3].map((i) => {
      const r = result({ candidate: 'a', caseId: 'c1' });
      return { ...r, candidate: { ...r.candidate, modelId: i === 3 ? 'claude-sonnet-5-5' : 'claude-sonnet-5' } };
    });
    const s = candidateStats('a', rs);
    expect(s.passAll).toEqual({ k: 3, rate: 1, cases: 1 });
    expect(s.modelIds).toEqual(['claude-sonnet-5', 'claude-sonnet-5-5']);
  });
});
