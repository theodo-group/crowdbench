// Public site: a marketing page built from an allowlisted view of the registry's results.
// `buildSiteData` is the only place that reads registry data; `renderSite` sees only its output,
// so ids, hashes, contributors, prompts, rubrics and skill files can't reach the page.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import type { Registry } from './registry.js';
import { type Candidate, INFRA_ERRORS, type Result, SiteConfig } from './schema.js';
import { MIN_RUNS, summarizeEval, verdict } from './stats.js';

const TEMPLATE = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'site', 'index.html');
const SLOT = '<!-- crowdbench:content -->';

export interface PublicArm {
  /** Valid runs in chronological order: true = passed. */
  runs: boolean[];
  meanScore: number | null;
}

/** What a comparison changes: exactly one of these differs between the candidate and the baseline. */
export type Subject = 'skill' | 'model' | 'harness';

export interface PublicComparison {
  subject: Subject;
  title: string;
  summary: string;
  task: string;
  /** What both sides share, e.g. "Claude Opus 5.5 in Claude Code". */
  setup: string;
  baselineLabel: string;
  candidateLabel: string;
  /** Under the score gain, e.g. "points with the skill". */
  gainLabel: string;
  baseline: PublicArm;
  candidate: PublicArm;
  /** Skill comparisons only: share of runs where the agent loaded the skill. */
  skillUseRate: number | null;
  projects: number;
  verdict: 'better' | 'worse' | 'inconclusive' | 'no-data';
}

export interface SiteData {
  comparisons: PublicComparison[];
  totals: { comparisons: number; tasks: number; runs: number; projects: number };
  /** Day of the latest run shown (YYYY-MM-DD), null without results. */
  updated: string | null;
}

export async function loadSiteConfig(registryDir: string): Promise<SiteConfig> {
  const path = join(registryDir, 'site.yaml');
  if (!existsSync(path)) {
    throw new Error(`${path} not found: list the skills and evals the public site may show (see docs/design.md)`);
  }
  const parsed = SiteConfig.safeParse(YAML.parse(await readFile(path, 'utf8')) ?? {});
  if (!parsed.success) {
    throw new Error(`${path}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}

export function modelName(model: string): string {
  const family = (s: string) => s[0]!.toUpperCase() + s.slice(1);
  const versioned = /^claude-([a-z]+)-(\d+)-(\d+)$/.exec(model);
  if (versioned) return `Claude ${family(versioned[1]!)} ${versioned[2]}.${versioned[3]}`;
  if (['opus', 'sonnet', 'haiku', 'fable'].includes(model)) return `Claude ${family(model)}`;
  return model;
}

const HARNESSES: Record<string, string> = { 'claude-code': 'Claude Code' };
const harnessName = (c: Candidate) => HARNESSES[c.harness.type] ?? c.harness.type;

type Framing = Pick<
  PublicComparison,
  'subject' | 'title' | 'summary' | 'setup' | 'baselineLabel' | 'candidateLabel' | 'gainLabel'
>;

/**
 * Words for a candidate compared with its baseline, or null when the comparison can't be shown:
 * more or fewer than one thing differs (the gain couldn't be attributed), the baseline already has
 * skills, or a skill under test isn't listed in site.yaml.
 */
function frame(base: Candidate, cand: Candidate, site: SiteConfig): Framing | null {
  const refs = (c: Candidate) => [...c.skills].sort().join(',');
  const differs: Subject[] = [];
  if (refs(base) !== refs(cand)) differs.push('skill');
  if (base.model !== cand.model) differs.push('model');
  if (base.harness.type !== cand.harness.type) differs.push('harness');
  if (differs.length !== 1) return null;
  // A candidate's own setup (e.g. a code index) has no public wording yet: never attribute its gain to something else.
  if (base.setup.join('\n') !== cand.setup.join('\n')) return null;

  if (differs[0] === 'skill') {
    // The page says "with" and "without the skill": a baseline with skills (v1 vs v2) isn't that.
    if (base.skills.length) return null;
    const listed = cand.skills.map((ref) => site.skills[ref.split('@')[0]!]);
    if (listed.some((s) => !s)) return null;
    return {
      subject: 'skill',
      title: listed.map((s) => s!.title).join(' + '),
      summary: listed.map((s) => s!.summary).join(' '),
      setup: `${modelName(cand.model)} in ${harnessName(cand)}`,
      baselineLabel: 'Without the skill',
      candidateLabel: 'With the skill',
      gainLabel: 'points with the skill',
    };
  }
  if (differs[0] === 'model') {
    const [from, to] = [modelName(base.model), modelName(cand.model)];
    return {
      subject: 'model',
      title: to,
      summary: `Compared with ${from}. The harness and skills are the same, so only the model changes.`,
      setup: harnessName(cand),
      baselineLabel: from,
      candidateLabel: to,
      gainLabel: `points over ${from}`,
    };
  }
  const [from, to] = [harnessName(base), harnessName(cand)];
  return {
    subject: 'harness',
    title: to,
    summary: `Compared with ${from}. The model and skills are the same, so only the harness changes.`,
    setup: modelName(cand.model),
    baselineLabel: from,
    candidateLabel: to,
    gainLabel: `points over ${from}`,
  };
}

/**
 * One comparison per (listed eval × candidate) against the eval's baseline, over the eval's
 * current version, when exactly one of skill, model or harness differs.
 */
export function buildSiteData(registry: Registry, results: Result[], site: SiteConfig): SiteData {
  const comparisons: PublicComparison[] = [];
  const shown: Result[] = [];
  const skillsOf = (c: string) => registry.candidates.get(c)?.def.skills ?? [];
  for (const [evalId, publicEval] of Object.entries(site.evals)) {
    const def = registry.evals.get(evalId)?.def;
    const baseDef = def?.baseline ? registry.candidates.get(def.baseline)?.def : undefined;
    if (!def || !baseDef) continue;
    const summary = summarizeEval(def, results, skillsOf);
    const base = summary.candidates.find((c) => c.candidate === def.baseline)!;
    const valid = (c: string) =>
      results
        .filter((r) => r.eval.id === def.id && r.eval.version === def.version && r.candidate.id === c)
        .filter((r) => !INFRA_ERRORS.includes(r.status))
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (const cand of summary.candidates) {
      const candDef = registry.candidates.get(cand.candidate)?.def;
      if (!candDef || cand.candidate === def.baseline) continue;
      const framing = frame(baseDef, candDef, site);
      if (!framing) continue;
      const candRuns = valid(cand.candidate);
      const baseRuns = valid(def.baseline!);
      if (!candRuns.length || !baseRuns.length) continue;
      shown.push(...candRuns, ...baseRuns);
      comparisons.push({
        ...framing,
        task: publicEval.title,
        baseline: { runs: baseRuns.map((r) => r.passed), meanScore: base.meanScore },
        candidate: { runs: candRuns.map((r) => r.passed), meanScore: cand.meanScore },
        skillUseRate: framing.subject === 'skill' ? cand.skillUseRate : null,
        projects: new Set([...candRuns, ...baseRuns].map((r) => r.contributor)).size,
        verdict: verdict(cand, base, cand.delta).kind,
      });
    }
  }
  const latest = shown.map((r) => r.startedAt).sort().at(-1);
  return {
    comparisons,
    totals: {
      comparisons: comparisons.length,
      tasks: new Set(comparisons.map((c) => c.task)).size,
      runs: new Set(shown.map((r) => r.runId)).size,
      projects: new Set(shown.map((r) => r.contributor)).size,
    },
    updated: latest ? latest.slice(0, 10) : null,
  };
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const points = (x: number | null) => (x === null ? '–' : String(Math.round(x * 100)));
const passed = (a: PublicArm) => a.runs.filter(Boolean).length;

function arm(label: string, kind: 'baseline' | 'candidate', a: PublicArm): string {
  const marks = a.runs.map((p) => `<span class="mark ${p ? 'pass' : 'fail'}"></span>`).join('');
  return `<div class="arm ${kind}">
      <span class="arm-label">${esc(label)}</span>
      <span class="marks" aria-hidden="true">${marks}</span>
      <span class="passes">${passed(a)} of ${a.runs.length} passed</span>
      <span class="score"><span class="score-value">${points(a.meanScore)}</span> avg. score</span>
    </div>`;
}

function outcome(c: PublicComparison): string {
  const runs = Math.min(c.candidate.runs.length, c.baseline.runs.length);
  if (c.verdict === 'better') return 'Clear improvement: the gap holds at 95% confidence.';
  if (c.verdict === 'worse') return `Worse than ${c.baselineLabel.replace(/^Without/, 'without')}.`;
  if (runs < MIN_RUNS) return `Early result: ${MIN_RUNS}+ runs on each side are needed to call it.`;
  return 'No clear difference yet.';
}

function skillUse(rate: number | null): string {
  if (rate === null) return '';
  if (rate === 1) return 'The agent used the skill in every run.';
  return `The agent used the skill in ${Math.round(rate * 100)}% of runs.`;
}

function comparison(c: PublicComparison): string {
  const delta = c.candidate.meanScore !== null && c.baseline.meanScore !== null
    ? Math.round((c.candidate.meanScore - c.baseline.meanScore) * 100)
    : null;
  const gain = delta === null
    ? ''
    : `<p class="gain ${delta >= 0 ? 'up' : 'down'}"><span class="gain-value">${delta >= 0 ? '+' : '−'}${Math.abs(delta)}</span><span class="gain-label">${esc(c.gainLabel)}</span></p>`;
  const label = `${passed(c.baseline)} of ${c.baseline.runs.length} runs passed for ${c.baselineLabel}, ${passed(c.candidate)} of ${c.candidate.runs.length} for ${c.candidateLabel}`;
  return `<article class="result">
    <header>
      <h3>${esc(c.title)}</h3>
      <p class="summary">${esc(c.summary)}</p>
      <p class="setup">Task: ${esc(c.task)}. ${c.subject === 'model' ? 'Harness' : c.subject === 'harness' ? 'Model' : 'Agent'}: ${esc(c.setup)}.</p>
      ${gain}
    </header>
    <div class="ledger" role="img" aria-label="${esc(label)}">
      ${arm(c.baselineLabel, 'baseline', c.baseline)}
      ${arm(c.candidateLabel, 'candidate', c.candidate)}
    </div>
    <footer>
      <p class="fine">${esc(outcome(c))} ${skillUse(c.skillUseRate)} ${plural(c.candidate.runs.length + c.baseline.runs.length, 'graded run')} from ${plural(c.projects, 'project')}.</p>
    </footer>
  </article>`;
}

export function renderContent(data: SiteData): string {
  const t = data.totals;
  const stat = (n: number, one: string, many = `${one}s`) => `<div><dt>${n === 1 ? one : many}</dt><dd>${n}</dd></div>`;
  const stats = data.comparisons.length
    ? `<dl class="stats">${stat(t.comparisons, 'comparison')}${stat(t.runs, 'graded run')}${stat(t.projects, 'real project')}</dl>`
    : '';
  const list = data.comparisons.length
    ? data.comparisons.map(comparison).join('\n')
    : '<p class="empty">No published results yet. Results appear here once an eval is listed in the registry’s site.yaml.</p>';
  const updated = data.updated ? `<p>Last run ${esc(data.updated)}.</p>` : '';
  return `${stats}
  <section class="results" aria-label="Results">
    ${list}
  </section>
  <div class="updated">${updated}</div>`;
}

export async function renderSite(data: SiteData): Promise<string> {
  const template = await readFile(TEMPLATE, 'utf8');
  if (!template.includes(SLOT)) throw new Error(`${TEMPLATE}: missing ${SLOT}`);
  return template.replace(SLOT, () => renderContent(data));
}
