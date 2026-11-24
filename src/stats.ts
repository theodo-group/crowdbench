// Aggregation shared by the CLI and the browser dashboard.
// Must stay dependency-free (type-only imports) so the compiled file runs in a browser.
import type { Exploration, Result } from './schema.js';

const INFRA = new Set(['harness_error', 'setup_error', 'eval_error']);

export interface Interval {
  low: number;
  high: number;
}

/** 95% Wilson score interval for k successes out of n. */
export function wilson(k: number, n: number, z = 1.96): Interval {
  if (n === 0) return { low: 0, high: 1 };
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

const mean = (values: number[]): number | null =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

export interface CandidateStats {
  candidate: string;
  candidateHashes: string[];
  trials: number;
  valid: number;
  infraErrors: number;
  passes: number;
  successRate: number | null;
  successInterval: Interval | null;
  meanScore: number | null;
  meanCostUsd: number | null;
  costPerSuccessUsd: number | null;
  meanEvalCostUsd: number | null;
  meanInputTokens: number | null;
  meanOutputTokens: number | null;
  meanCacheReadTokens: number | null;
  /** Mean of the per-trial peak context size, over trials that recorded it. */
  meanPeakContextTokens: number | null;
  agentSecP50: number | null;
  agentSecP90: number | null;
  meanTurns: number | null;
  /** Context building, up to the first file edit, over trials that edited (absent before it was recorded). */
  meanExplorationCalls: number | null;
  meanExplorationPromptTokens: number | null;
  meanExplorationContextTokens: number | null;
  /** Share of valid trials where at least one candidate skill was loaded (null: candidate has no skills). */
  skillUseRate: number | null;
  /** Pass rate of each judge criterion, over the valid trials that were judged on it. */
  criteria: CriterionStats[];
  cases: number;
  contributors: string[];
}

export interface CriterionStats {
  name: string;
  /** A case's own criterion (see CriterionResult.fromCase). */
  fromCase?: true;
  judged: number;
  passes: number;
  rate: number;
}

/** Per-criterion pass counts, in the order criteria first appear. */
export function criterionStats(results: Result[]): CriterionStats[] {
  const by = new Map<string, CriterionStats>();
  for (const r of results.filter((r) => !INFRA.has(r.status))) {
    for (const c of r.evaluators.flatMap((e) => e.criteria ?? [])) {
      const s = by.get(c.name) ?? { name: c.name, ...(c.fromCase ? { fromCase: true as const } : {}), judged: 0, passes: 0, rate: 0 };
      s.judged++;
      if (c.passed) s.passes++;
      s.rate = s.passes / s.judged;
      by.set(c.name, s);
    }
  }
  return [...by.values()];
}

export function candidateStats(candidate: string, results: Result[], hasSkills = true): CandidateStats {
  const valid = results.filter((r) => !INFRA.has(r.status));
  const passes = valid.filter((r) => r.passed).length;
  const costs = valid.map((r) => r.usage.costUsd).filter((c): c is number => c !== null);
  const explored = valid.map((r) => r.exploration).filter((e): e is Exploration => e != null);
  const totalCost = costs.reduce((a, b) => a + b, 0);
  const evalCosts = valid.map((r) => r.evalUsage.costUsd).filter((c): c is number => c !== null);
  return {
    candidate,
    candidateHashes: [...new Set(results.map((r) => r.candidate.hash))],
    trials: results.length,
    valid: valid.length,
    infraErrors: results.length - valid.length,
    passes,
    successRate: valid.length ? passes / valid.length : null,
    successInterval: valid.length ? wilson(passes, valid.length) : null,
    meanScore: mean(valid.map((r) => r.score)),
    meanCostUsd: mean(costs),
    costPerSuccessUsd: passes && costs.length === valid.length ? totalCost / passes : null,
    meanEvalCostUsd: mean(evalCosts),
    meanInputTokens: mean(valid.map((r) => r.usage.inputTokens)),
    meanOutputTokens: mean(valid.map((r) => r.usage.outputTokens)),
    meanCacheReadTokens: mean(valid.map((r) => r.usage.cacheReadTokens)),
    // Absent in results recorded before peak context was tracked.
    meanPeakContextTokens: mean(
      valid.map((r) => r.usage.peakContextTokens).filter((t): t is number => typeof t === 'number'),
    ),
    agentSecP50: percentile(valid.map((r) => r.time.agentSec), 0.5),
    agentSecP90: percentile(valid.map((r) => r.time.agentSec), 0.9),
    meanTurns: mean(valid.map((r) => r.turns).filter((t): t is number => t !== null)),
    meanExplorationCalls: mean(explored.map((e) => e.calls)),
    meanExplorationPromptTokens: mean(explored.map((e) => e.promptTokens)),
    meanExplorationContextTokens: mean(explored.map((e) => e.contextTokens)),
    skillUseRate: hasSkills && valid.length ? valid.filter((r) => r.skillsInvoked?.length).length / valid.length : null,
    criteria: criterionStats(valid),
    cases: new Set(valid.map((r) => r.case.id)).size,
    contributors: [...new Set(results.map((r) => r.contributor))],
  };
}

export interface PairedDelta {
  /** Cases where both candidates have valid trials. */
  cases: number;
  successRate: number;
  score: number;
  costUsd: number | null;
}

/**
 * Mean per-case difference (candidate − baseline), over cases both have run,
 * so that a different case mix doesn't bias the comparison.
 */
export function pairedDelta(candidate: Result[], baseline: Result[]): PairedDelta | null {
  const byCase = (rs: Result[]) => {
    const m = new Map<string, Result[]>();
    for (const r of rs.filter((r) => !INFRA.has(r.status))) m.set(r.case.id, [...(m.get(r.case.id) ?? []), r]);
    return m;
  };
  const a = byCase(candidate);
  const b = byCase(baseline);
  const shared = [...a.keys()].filter((k) => b.has(k));
  if (shared.length === 0) return null;
  const rate = (rs: Result[]) => rs.filter((r) => r.passed).length / rs.length;
  const avgScore = (rs: Result[]) => mean(rs.map((r) => r.score))!;
  const avgCost = (rs: Result[]) => {
    const c = rs.map((r) => r.usage.costUsd);
    return c.every((x) => x !== null) ? mean(c as number[]) : null;
  };
  let costKnown = true;
  const d = shared.map((k) => {
    const ca = avgCost(a.get(k)!);
    const cb = avgCost(b.get(k)!);
    if (ca === null || cb === null) costKnown = false;
    return {
      rate: rate(a.get(k)!) - rate(b.get(k)!),
      score: avgScore(a.get(k)!) - avgScore(b.get(k)!),
      cost: (ca ?? 0) - (cb ?? 0),
    };
  });
  return {
    cases: shared.length,
    successRate: mean(d.map((x) => x.rate))!,
    score: mean(d.map((x) => x.score))!,
    costUsd: costKnown ? mean(d.map((x) => x.cost)) : null,
  };
}

export interface EvalMeta {
  id: string;
  version: number;
  status: string;
  title: string;
  candidates: string[];
  baseline?: string;
  trialsPerCase: number;
}

export interface EvalSummary {
  eval: EvalMeta;
  results: number;
  mixedEvalHashes: boolean;
  candidates: (CandidateStats & { delta: PairedDelta | null })[];
  byCase: { case: string; candidates: Record<string, { valid: number; passes: number; meanScore: number | null }> }[];
}

/** Summary for one eval version. */
/** `skillsOf` tells which candidates have skills, so "never used" is distinguishable from "none to use". */
export function summarizeEval(
  evalMeta: EvalMeta,
  all: Result[],
  skillsOf: (candidate: string) => string[] = () => [],
): EvalSummary {
  const results = all.filter((r) => r.eval.id === evalMeta.id && r.eval.version === evalMeta.version);
  const forCandidate = (c: string) => results.filter((r) => r.candidate.id === c);
  const names = [...new Set([...evalMeta.candidates, ...results.map((r) => r.candidate.id)])];
  const baseline = evalMeta.baseline ? forCandidate(evalMeta.baseline) : [];
  const candidates = names.map((c) => ({
    ...candidateStats(c, forCandidate(c), skillsOf(c).length > 0),
    delta: evalMeta.baseline && c !== evalMeta.baseline ? pairedDelta(forCandidate(c), baseline) : null,
  }));
  const caseIds = [...new Set(results.map((r) => r.case.id))].sort();
  const byCase = caseIds.map((caseId) => {
    const row: EvalSummary['byCase'][number] = { case: caseId, candidates: {} };
    for (const c of names) {
      const rs = results.filter((r) => r.case.id === caseId && r.candidate.id === c && !INFRA.has(r.status));
      row.candidates[c] = {
        valid: rs.length,
        passes: rs.filter((r) => r.passed).length,
        meanScore: mean(rs.map((r) => r.score)),
      };
    }
    return row;
  });
  return {
    eval: evalMeta,
    results: results.length,
    mixedEvalHashes: new Set(results.map((r) => r.eval.hash)).size > 1,
    candidates,
    byCase,
  };
}

export interface Verdict {
  kind: 'better' | 'worse' | 'inconclusive' | 'no-data';
  /** Plain-language caveats that limit how much the numbers can be trusted. */
  caveats: string[];
}

/** Below this many valid runs per candidate, a pass rate says little. */
export const MIN_RUNS = 10;

/**
 * Conservative comparison of a candidate against the baseline: "better"/"worse"
 * only when the 95% intervals of the pass rates don't overlap.
 */
export function verdict(candidate: CandidateStats, baseline: CandidateStats, delta: PairedDelta | null): Verdict {
  if (!candidate.valid || !baseline.valid || !candidate.successInterval || !baseline.successInterval) {
    return { kind: 'no-data', caveats: [] };
  }
  const caveats: string[] = [];
  if (!delta) caveats.push('the two candidates have no case in common yet');
  if (Math.min(candidate.valid, baseline.valid) < MIN_RUNS) {
    caveats.push(`only ${Math.min(candidate.valid, baseline.valid)} runs for one of them (aim for ${MIN_RUNS}+)`);
  }
  if (candidate.skillUseRate === 0) caveats.push('its skills were never loaded, so the skill cannot explain the difference');
  const c = candidate.successInterval;
  const b = baseline.successInterval;
  let kind: Verdict['kind'] = 'inconclusive';
  if (c.low > b.high) kind = 'better';
  else if (c.high < b.low) kind = 'worse';
  else caveats.unshift('the pass-rate ranges overlap');
  return { kind, caveats };
}
