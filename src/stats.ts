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

/** Valid runs and passes of one case. */
export interface CaseTally {
  runs: number;
  passes: number;
}

/**
 * How alike runs of the same case are (intra-case correlation of pass/fail, ANOVA estimator), in [0, 1].
 * Runs of one case share its difficulty, so they are not independent samples of the candidate.
 * 1 for a single case (nothing says how other cases would go); 0 when every run has the same outcome,
 * where the estimate tends to 0 as variation vanishes (so one failure never makes the interval narrower).
 */
export function caseCorrelation(cases: CaseTally[]): number {
  const g = cases.length;
  const n = cases.reduce((a, c) => a + c.runs, 0);
  if (g < 2) return 1;
  if (n === g) return 0; // one run per case: nothing to correlate
  const p = cases.reduce((a, c) => a + c.passes, 0) / n;
  const between = cases.reduce((a, c) => a + c.runs * (c.passes / c.runs - p) ** 2, 0) / (g - 1);
  const within = cases.reduce((a, c) => a + c.passes * (1 - c.passes / c.runs), 0) / (n - g);
  const m0 = (n - cases.reduce((a, c) => a + c.runs * c.runs, 0) / n) / (g - 1);
  const denom = between + (m0 - 1) * within;
  if (denom <= 0) return 0;
  return Math.min(1, Math.max(0, (between - within) / denom));
}

/**
 * Number of independent runs the data is worth: runs divided by the design effect
 * 1 + (Σ runs² / runs − 1) × correlation. Equals the run count when cases have one run each
 * or runs don't correlate, and the case count when runs of a case always agree.
 */
export function effectiveRuns(cases: CaseTally[]): number {
  const n = cases.reduce((a, c) => a + c.runs, 0);
  if (n === 0) return 0;
  const deff = 1 + (cases.reduce((a, c) => a + c.runs * c.runs, 0) / n - 1) * caseCorrelation(cases);
  return n / deff;
}

/** 95% Wilson interval of the pass rate, on the effective number of runs rather than the raw count. */
export function caseAwareInterval(cases: CaseTally[]): Interval {
  const n = cases.reduce((a, c) => a + c.runs, 0);
  if (n === 0) return wilson(0, 0);
  const rate = cases.reduce((a, c) => a + c.passes, 0) / n;
  const eff = effectiveRuns(cases);
  return wilson(rate * eff, eff);
}

/** Reliability is reported as pass^k for this k: the chance that this many runs in a row all pass. */
export const PASS_K = 3;

export interface PassAllK {
  k: number;
  /** Mean over cases of the chance that k runs of the case, drawn without replacement, all pass. */
  rate: number;
  /** Cases with at least k valid runs, the only ones it can be computed on. */
  cases: number;
}

/** pass^k per case (unbiased: C(passes, k) / C(runs, k)), averaged over cases with at least k runs. */
export function passAllK(cases: CaseTally[], k = PASS_K): PassAllK | null {
  const usable = cases.filter((c) => c.runs >= k);
  if (usable.length === 0) return null;
  const perCase = usable.map((c) => {
    let r = 1;
    for (let i = 0; i < k; i++) r *= Math.max(0, c.passes - i) / (c.runs - i);
    return r;
  });
  return { k, rate: perCase.reduce((a, b) => a + b, 0) / perCase.length, cases: usable.length };
}

/** Valid runs and passes per case. */
export function tallyByCase(results: Result[]): CaseTally[] {
  const by = new Map<string, CaseTally>();
  for (const r of results.filter((r) => !INFRA.has(r.status))) {
    const t = by.get(r.case.id) ?? { runs: 0, passes: 0 };
    t.runs++;
    if (r.passed) t.passes++;
    by.set(r.case.id, t);
  }
  return [...by.values()];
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
  /** Models the harness actually ran, over results that recorded it: more than one means an alias moved. */
  modelIds: string[];
  trials: number;
  valid: number;
  infraErrors: number;
  passes: number;
  successRate: number | null;
  /** 95% interval of the pass rate, counting runs of the same case as related (see effectiveRuns). */
  successInterval: Interval | null;
  /** What the valid runs are worth as independent samples, given how alike runs of a case are. */
  effectiveRuns: number | null;
  /** Chance that PASS_K runs of a case in a row all pass: reliability, not just capability. */
  passAll: PassAllK | null;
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
  const tallies = tallyByCase(valid);
  const evalCosts = valid.map((r) => r.evalUsage.costUsd).filter((c): c is number => c !== null);
  return {
    candidate,
    candidateHashes: [...new Set(results.map((r) => r.candidate.hash))],
    modelIds: [...new Set(results.map((r) => r.candidate.modelId).filter((m): m is string => !!m))].sort(),
    trials: results.length,
    valid: valid.length,
    infraErrors: results.length - valid.length,
    passes,
    successRate: valid.length ? passes / valid.length : null,
    successInterval: valid.length ? caseAwareInterval(tallies) : null,
    effectiveRuns: valid.length ? effectiveRuns(tallies) : null,
    passAll: passAllK(tallies),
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
