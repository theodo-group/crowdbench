#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createDockerSandbox, IN_CONTAINER } from './docker.js';
import { CLAUDE_BIN } from './harness/claude-code.js';
import { isChecked, loadProject, parseEvalRef, type Project, writeCheck } from './project.js';
import { loadRegistry, loadResults, type Registry, registryResultPath, writeRegistryResult } from './registry.js';
import {
  caseFullId,
  checkCase,
  evalForCase,
  existingTrials,
  type ResolvedCandidate,
  rescoreTrial,
  resolveCandidate,
  runTrial,
  trialToRerun,
} from './runner.js';
import { chooseSandbox, createOsSandbox, type Sandbox, toolchainPaths, unconfined } from './sandbox.js';
import type { Result } from './schema.js';
import { serve } from './server.js';
import { buildSiteData, loadSiteConfig, renderSite } from './site.js';
import { candidateStats } from './stats.js';
import { findOnPath } from './util.js';

const USAGE = `crowd (short for crowdbench) — CrowdBench, distributed evals of skills, agents, harnesses and models

Usage:
  crowd list [--all]                         open evals, my matching cases, missing trials
  crowd validate                             validate the registry and the project config
  crowd check <case>... | --all              self-check cases (initial fails, reference passes)
  crowd contribute <eval>[@version] [--trials N] [--candidate ID]... [--dry-run] [--force] [--allow-unchecked]
                                               run the missing trials, write results to the registry
  crowd contribute <eval>[@version] --rerun RUN_ID...
                                               run these results' trials again, replacing them (e.g. timeouts from sleep)
  crowd rescore <eval>[@version] [--run RUN_ID]... [--candidate ID]... [--force] [--dry-run]
                                               grade this project's recorded trials again with the cases' current
                                               checks (agent diffs replayed, judge verdicts kept), replacing them
  crowd run --case ID --candidate ID [--trials N] [--keep]
                                               ad-hoc trials; results stay local (.crowdbench/local/runs)
  crowd serve [--port 4700] [--host 127.0.0.1] dashboard over the registry (+ local runs)
  crowd site --out DIR                       public page: evals listed in the registry's site.yaml, scores only

Options:
  -v, --version        version, commit and whether dist/ is older than src/
  --registry DIR       registry clone (default: $CROWDBENCH_REGISTRY)
  --project DIR        project with .crowdbench/ (default: current directory)
  --sandbox MODE       how check, run, contribute and rescore confine the agent and the eval's commands;
                       asked every time if not given:
                         os      OS sandbox (Seatbelt / bubblewrap): API-only network, home unreadable
                         docker  one CrowdBench container per command, seeing only the trial dir (needs Docker + the image)
                         none    no sandbox: they run as you
`;

const { values: opts, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        registry: { type: 'string' },
        project: { type: 'string' },
        all: { type: 'boolean' },
        trials: { type: 'string' },
        candidate: { type: 'string', multiple: true },
        rerun: { type: 'string', multiple: true },
        run: { type: 'string', multiple: true },
        case: { type: 'string' },
        'dry-run': { type: 'boolean' },
        force: { type: 'boolean' },
        'allow-unchecked': { type: 'boolean' },
        keep: { type: 'boolean' },
        port: { type: 'string' },
        host: { type: 'string' },
        sandbox: { type: 'string' },
        out: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (err) {
    console.error(`error: ${(err as Error).message.split('. ')[0]}. See crowd --help.`);
    process.exit(1);
  }
})();

const registryDir = resolve(opts.registry ?? process.env.CROWDBENCH_REGISTRY ?? process.env.CROWDBENCH_REGISTRY_DIR ?? '/registry');
const projectDir = resolve(opts.project ?? process.cwd());
const hasProject = () => existsSync(join(projectDir, '.crowdbench', 'config.yaml'));

/** Trials start from an empty HOME, so the harness can only authenticate from the environment. */
function requireAuth() {
  if (process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN) return;
  throw new Error('no credentials: set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) in your shell');
}

/** Asks for (or reads) the sandbox mode, and sets it up. */
async function openSandbox(project: Project): Promise<Sandbox> {
  const mode = await chooseSandbox(opts.sandbox);
  if (mode === 'none') return unconfined('none');
  if (IN_CONTAINER) throw new Error('--sandbox os|docker need Docker or the OS sandbox: run crowd on the host, not in the container');
  if (mode === 'docker') return createDockerSandbox({ workRoot: join(project.localDir, 'work') });
  return createOsSandbox({
    privateDirs: [projectDir, registryDir],
    allowedDomains: project.config.sandbox.allowedDomains,
    readPaths: [...(await toolchainPaths([CLAUDE_BIN])), ...project.config.sandbox.allowRead],
    probes: [[CLAUDE_BIN, '--version']],
  }).catch((err) => {
    if (!String(err).includes(`run \`${CLAUDE_BIN} `)) throw err;
    throw new Error(
      `${(err as Error).message}\n${CLAUDE_BIN} is ${isAbsolute(CLAUDE_BIN) ? 'that file' : (findOnPath(CLAUDE_BIN) ?? 'not on PATH')}. If that is a wrapper ` +
        '(a gateway or version manager shim), set CROWDBENCH_CLAUDE_BIN to the real Claude Code binary.',
    );
  });
}

const fmt = {
  pct: (x: number | null) => (x === null ? '–' : `${(x * 100).toFixed(0)}%`),
  usd: (x: number | null) => (x === null ? '–' : `$${x.toFixed(x < 1 ? 3 : 2)}`),
  num: (x: number | null) => (x === null ? '–' : Math.round(x).toLocaleString('en-US')),
  sec: (x: number | null) => (x === null ? '–' : `${x.toFixed(0)}s`),
};

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}

const log = (msg: string) => console.error(`  · ${msg}`);

/** First line of every trial: where to follow the agent live. */
const announce = ({ transcriptPath }: { transcriptPath: string }) =>
  console.log(`  follow: tail -F ${transcriptPath}`);

function trialsOption(): number | undefined {
  if (opts.trials === undefined) return undefined;
  const n = Number(opts.trials);
  if (!Number.isInteger(n) || n < 1) throw new Error('--trials must be a positive integer');
  return n;
}

/** Candidates as the sandbox runs them: the harness version is the one inside it (docker), not the host's. */
async function candidatesOf(registry: Registry, ids: string[], sandbox?: Sandbox): Promise<ResolvedCandidate[]> {
  return Promise.all(ids.map((id) => resolveCandidate(registry, id, undefined, sandbox?.probe)));
}

/** Local cases bound to an eval; broken bindings are reported and skipped. */
function casesFor(registry: Registry, project: Project, evalId: string): string[] {
  const out: string[] = [];
  for (const { def } of project.cases.values()) {
    if (def.eval.split('@')[0] !== evalId) continue;
    try {
      evalForCase(registry, def);
      out.push(def.id);
    } catch (err) {
      console.error(`  ! ${(err as Error).message}`);
    }
  }
  return out;
}

async function cmdList() {
  const registry = await loadRegistry(registryDir);
  const project = hasProject() ? await loadProject(projectDir) : undefined;
  const results = await loadResults(registryDir);
  const evals = [...registry.evals.values()].filter((e) => opts.all || e.def.status === 'open');
  if (evals.length === 0) console.log('No open evals.');
  for (const e of evals) {
    const d = e.def;
    console.log(`\n${d.id}@${d.version}  [${d.status}]  ${d.title}`);
    console.log(`  candidates: ${d.candidates.join(', ')}${d.baseline ? `  (baseline: ${d.baseline})` : ''}`);
    if (!project) continue;
    const cases = casesFor(registry, project, d.id);
    if (cases.length === 0) {
      console.log('  no local case — add one in .crowdbench/cases/ to contribute');
      continue;
    }
    const candidates = await candidatesOf(registry, d.candidates);
    const rows = [['case', 'checked', ...candidates.map((c) => c.def.id)]];
    for (const caseId of cases) {
      const checked = await isChecked(project, caseId, e.hash);
      rows.push([
        caseId,
        checked ? 'yes' : 'no',
        ...candidates.map((c) => {
          const have = existingTrials(results, e, caseFullId(project, caseId), c.def.id, c.hash).length;
          return `${have}/${d.trialsPerCase}`;
        }),
      ]);
    }
    console.log(
      table(rows)
        .split('\n')
        .map((l) => `  ${l}`)
        .join('\n'),
    );
  }
}

async function cmdValidate() {
  const registry = await loadRegistry(registryDir);
  for (const { def } of registry.candidates.values()) await resolveCandidate(registry, def.id);
  console.log(`registry ok: ${registry.evals.size} evals, ${registry.candidates.size} candidates`);
  if (hasProject()) {
    const project = await loadProject(projectDir);
    for (const { def } of project.cases.values()) evalForCase(registry, def);
    console.log(`project ok: contributor ${project.config.contributor}, ${project.cases.size} cases`);
  }
}

async function cmdCheck() {
  const registry = await loadRegistry(registryDir);
  const project = await loadProject(projectDir);
  const ids = opts.all ? [...project.cases.keys()] : positionals.slice(1);
  if (ids.length === 0) throw new Error('usage: crowd check <case>... | --all');
  const sandbox = await openSandbox(project);
  try {
    await checkCases(registry, project, ids, sandbox);
  } finally {
    await sandbox.close();
  }
}

async function checkCases(registry: Registry, project: Project, ids: string[], sandbox: Sandbox) {
  let failed = 0;
  for (const caseId of ids) {
    console.log(`checking ${caseId}`);
    const kase = project.cases.get(caseId);
    if (!kase) throw new Error(`unknown case "${caseId}"`);
    const evalLoaded = evalForCase(registry, kase.def);
    if (evalLoaded.def.evaluators.some((e) => e.type === 'llm-judge')) requireAuth();
    const outcome = await checkCase(registry, project, caseId, log, sandbox);
    await writeCheck(project, caseId, {
      caseHash: kase.hash,
      evalId: evalLoaded.def.id,
      evalHash: evalLoaded.hash,
      ...outcome,
      at: new Date().toISOString(),
    });
    console.log(`  ${outcome.passed ? 'PASS' : 'FAIL'}: ${outcome.message}`);
    if (!outcome.passed) failed++;
  }
  if (failed) process.exitCode = 1;
}

function printTrial(r: Result, artifactsDir: string) {
  const verdict = r.status === 'completed' ? (r.passed ? 'PASS' : 'FAIL') : r.status.toUpperCase();
  console.log(
    `  ${verdict}  ${r.candidate.id}  ${r.case.id} #${r.trial}  score ${r.score.toFixed(2)}  ` +
      `${fmt.usd(r.usage.costUsd)}  ${fmt.num(r.usage.inputTokens + r.usage.cacheReadTokens + r.usage.cacheCreationTokens)} in / ` +
      `${fmt.num(r.usage.outputTokens)} out  ${fmt.sec(r.time.agentSec)}  ${r.turns ?? '–'} turns  ` +
      (r.exploration ? `${fmt.num(r.exploration.promptTokens)} in before 1st edit  ` : '') +
      `skills: ${r.skillsInvoked.join(', ') || 'none used'}`,
  );
  for (const c of r.evaluators.flatMap((e) => e.criteria ?? [])) {
    console.log(`    ${c.passed ? 'met' : 'NOT MET'}  ${c.name}${c.reason ? `: ${c.reason}` : ''}`);
  }
  if (r.error) console.log(`    error: ${r.error.split('\n')[0]}`);
  console.log(`    artifacts: ${artifactsDir}`);
}

function printSummary(results: Result[]) {
  const ids = [...new Set(results.map((r) => r.candidate.id))];
  const rows = [['candidate', 'valid', 'success', 'pass^3', 'score', 'cost/trial', 'cost/success', 'agent p50', 'skill used']];
  const stats = ids.map((id) => candidateStats(id, results.filter((r) => r.candidate.id === id)));
  for (const s of stats) {
    rows.push([s.candidate, `${s.valid}/${s.trials}`, fmt.pct(s.successRate), fmt.pct(s.passAll?.rate ?? null), s.meanScore?.toFixed(2) ?? '–',
      fmt.usd(s.meanCostUsd), fmt.usd(s.costPerSuccessUsd), fmt.sec(s.agentSecP50), fmt.pct(s.skillUseRate)]);
  }
  console.log(`\n${table(rows)}`);
  const names = [...new Set(stats.flatMap((s) => s.criteria.map((c) => c.name)))];
  if (names.length) {
    const crit = [['criterion', ...ids]];
    for (const name of names) {
      crit.push([name, ...stats.map((s) => {
        const c = s.criteria.find((x) => x.name === name);
        return c ? `${c.passes}/${c.judged}` : '–';
      })]);
    }
    console.log(`\n${table(crit)}`);
  }
}

async function cmdContribute() {
  if (!positionals[1]) throw new Error('usage: crowd contribute <eval>[@version]');
  const { id: evalId, version } = parseEvalRef(positionals[1]);
  const registry = await loadRegistry(registryDir);
  const project = await loadProject(projectDir);
  const evalLoaded = registry.evals.get(evalId);
  if (!evalLoaded) throw new Error(`unknown eval "${evalId}"`);
  if (version !== undefined && version !== evalLoaded.def.version) {
    throw new Error(`the registry has ${evalId}@${evalLoaded.def.version}, not @${version}: results can only be added to the current version`);
  }
  const d = evalLoaded.def;
  if (d.status !== 'open' && !opts.force) throw new Error(`eval ${evalId} is ${d.status} (use --force to run anyway)`);
  const wanted = opts.candidate ?? d.candidates;
  for (const c of wanted) if (!d.candidates.includes(c)) throw new Error(`${c} is not a candidate of ${evalId}`);
  // Opened before planning: the candidates' hashes carry the harness version as the sandbox runs it. A dry run opens none.
  const sandbox = opts['dry-run'] ? undefined : await openSandbox(project);
  const candidates = await candidatesOf(registry, wanted, sandbox).catch(async (err) => {
    await sandbox?.close();
    throw err;
  });
  const results = await loadResults(registryDir);
  const extra = trialsOption();

  type Planned = { caseId: string; candidate: ResolvedCandidate; trial: number; checked: boolean; replaces?: Result };
  const plan: Planned[] = [];
  const caseIds = casesFor(registry, project, evalId);
  if (opts.rerun) {
    if (extra !== undefined) throw new Error('--rerun runs the given trials only: drop --trials');
    try {
      for (const runId of new Set(opts.rerun)) {
        const t = trialToRerun(results, evalLoaded, runId, project, caseIds, candidates);
        if (!existsSync(registryResultPath(registryDir, t.replaces))) {
          throw new Error(`--rerun ${runId}: expected at ${registryResultPath(registryDir, t.replaces)}`);
        }
        const checked = await isChecked(project, t.caseId, evalLoaded.hash);
        if (!checked && !opts['allow-unchecked']) {
          throw new Error(`--rerun ${runId}: ${t.caseId} is not checked against this eval version — run \`crowd check ${t.caseId}\``);
        }
        plan.push({ ...t, checked });
      }
    } catch (err) {
      await sandbox?.close();
      throw err;
    }
  } else {
    for (const caseId of caseIds) {
      const checked = await isChecked(project, caseId, evalLoaded.hash);
      if (!checked && !opts['allow-unchecked']) {
        console.error(`  ! skipping ${caseId}: not checked against this eval version — run \`crowd check ${caseId}\``);
        continue;
      }
      for (const candidate of candidates) {
        const have = existingTrials(results, evalLoaded, caseFullId(project, caseId), candidate.def.id, candidate.hash).length;
        const n = extra ?? Math.max(0, d.trialsPerCase - have);
        for (let i = 1; i <= n; i++) plan.push({ caseId, candidate, trial: have + i, checked });
      }
    }
  }
  // Interleave candidates so time-dependent effects (API load, rate limits) hit them evenly.
  plan.sort((a, b) => a.trial - b.trial || a.caseId.localeCompare(b.caseId));

  console.log(`${evalId}@${d.version}: ${plan.length} trial(s) to run`);
  for (const p of plan) {
    console.log(`  ${p.caseId} × ${p.candidate.def.id} #${p.trial}${p.replaces ? ` (replaces ${p.replaces.runId}, ${p.replaces.status})` : ''}`);
  }
  if (!sandbox || plan.length === 0) {
    await sandbox?.close();
    return;
  }
  requireAuth();

  const done: Result[] = [];
  try {
    for (const [i, p] of plan.entries()) {
      console.log(`\n[${i + 1}/${plan.length}] ${p.caseId} × ${p.candidate.def.id} #${p.trial}`);
      const { result, artifactsDir } = await runTrial({ registry, project, caseId: p.caseId, candidate: p.candidate, trial: p.trial, checked: p.checked, sandbox, log, onStart: announce });
      const path = await writeRegistryResult(registryDir, result);
      // Removed only once its replacement is written, so an interrupted rerun loses nothing.
      if (p.replaces) await rm(registryResultPath(registryDir, p.replaces));
      printTrial(result, artifactsDir);
      console.log(`    result: ${path}${p.replaces ? ` (replaced ${p.replaces.runId})` : ''}`);
      done.push(result);
    }
  } finally {
    await sandbox.close();
  }
  printSummary(done);
  console.log('\nPublish: commit and push results/ in the registry clone.');
}

async function cmdRescore() {
  if (!positionals[1]) throw new Error('usage: crowd rescore <eval>[@version] [--run RUN_ID]...');
  const { id: evalId, version } = parseEvalRef(positionals[1]);
  const registry = await loadRegistry(registryDir);
  const project = await loadProject(projectDir);
  const evalLoaded = registry.evals.get(evalId);
  if (!evalLoaded) throw new Error(`unknown eval "${evalId}"`);
  const d = evalLoaded.def;
  if (version !== undefined && version !== d.version) {
    throw new Error(`the registry has ${evalId}@${d.version}, not @${version}: only the current version's results can be graded again`);
  }
  const caseIds = new Map(casesFor(registry, project, evalId).map((c) => [caseFullId(project, c), c]));
  const runs = opts.run ? new Set(opts.run) : undefined;
  const all = (await loadResults(registryDir)).filter((r) => r.eval.id === evalId && r.eval.version === d.version);
  for (const id of runs ?? []) if (!all.some((r) => r.runId === id)) throw new Error(`--run ${id}: no result of ${evalId}@${d.version} with this id`);

  type Planned = { caseId: string; old: Result };
  const plan: Planned[] = [];
  for (const r of all) {
    if (runs && !runs.has(r.runId)) continue;
    if (opts.candidate && !opts.candidate.includes(r.candidate.id)) continue;
    const caseId = caseIds.get(r.case.id);
    if (!caseId) continue; // another project's case, or one this project no longer has
    const skip = (why: string) => console.error(`  ! skipping ${r.runId} (${caseId} × ${r.candidate.id}): ${why}`);
    // Timeouts and budget overruns failed as agent outcomes; harness and setup errors have no diff to grade.
    if (r.status !== 'completed' && r.status !== 'eval_error') {
      if (runs) skip(`status ${r.status}: nothing to grade`);
      continue;
    }
    if (r.case.hash === project.cases.get(caseId)!.hash && !opts.force) {
      if (runs) skip('already graded with the current checks (--force to grade it again)');
      continue;
    }
    const local = join(project.localDir, 'runs', r.runId);
    if (!existsSync(join(local, 'result.json')) || !existsSync(join(local, 'diff.patch'))) {
      skip(`its local artifacts are gone (${local})`);
      continue;
    }
    plan.push({ caseId, old: JSON.parse(readFileSync(join(local, 'result.json'), 'utf8')) as Result });
  }

  console.log(`${evalId}@${d.version}: ${plan.length} trial(s) to grade again`);
  for (const p of plan) console.log(`  ${p.old.runId}  ${p.caseId} × ${p.old.candidate.id} #${p.old.trial}  score ${p.old.score.toFixed(2)}`);
  if (opts['dry-run'] || plan.length === 0) return;

  const sandbox = await openSandbox(project);
  try {
    const candidates = new Map(
      (await candidatesOf(registry, [...new Set(plan.map((p) => p.old.candidate.id))], sandbox)).map((c) => [c.def.id, c]),
    );
    const changed: string[] = [];
    for (const [i, p] of plan.entries()) {
      console.log(`\n[${i + 1}/${plan.length}] ${p.old.runId}  ${p.caseId} × ${p.old.candidate.id} #${p.old.trial}`);
      const checked = await isChecked(project, p.caseId, evalLoaded.hash);
      if (!checked && !opts['allow-unchecked']) {
        console.error(`  ! skipped: ${p.caseId} is not checked against this eval version — run \`crowd check ${p.caseId}\``);
        continue;
      }
      try {
        const candidate = candidates.get(p.old.candidate.id)!;
        const { result } = await rescoreTrial({ registry, project, caseId: p.caseId, result: p.old, candidate, checked, sandbox, log });
        await writeRegistryResult(registryDir, result);
        const verdict = (r: Result) => (r.status === 'completed' ? (r.passed ? 'PASS' : 'FAIL') : r.status.toUpperCase());
        console.log(`  ${verdict(p.old)} ${p.old.score.toFixed(2)} -> ${verdict(result)} ${result.score.toFixed(2)}`);
        if (verdict(p.old) !== verdict(result)) changed.push(`${p.old.runId}: ${verdict(p.old)} -> ${verdict(result)}`);
      } catch (err) {
        console.error(`  ! not graded, result unchanged: ${(err as Error).message.split('\n')[0]}`);
      }
    }
    console.log(`\n${changed.length} verdict(s) changed${changed.length ? `:\n  ${changed.join('\n  ')}` : ''}`);
    console.log('Publish: commit and push results/ in the registry clone.');
  } finally {
    await sandbox.close();
  }
}

async function cmdRun() {
  if (!opts.case || !opts.candidate?.length) throw new Error('usage: crowd run --case ID --candidate ID');
  requireAuth();
  const registry = await loadRegistry(registryDir);
  const project = await loadProject(projectDir);
  const kase = project.cases.get(opts.case);
  if (!kase) throw new Error(`unknown case "${opts.case}"`);
  const evalLoaded = evalForCase(registry, kase.def);
  const checked = await isChecked(project, opts.case, evalLoaded.hash);
  const n = trialsOption() ?? 1;
  const sandbox = await openSandbox(project);
  const done: Result[] = [];
  try {
    const candidates = await candidatesOf(registry, opts.candidate, sandbox);
    for (let t = 1; t <= n; t++) {
      for (const candidate of candidates) {
        console.log(`\n${opts.case} × ${candidate.def.id} #${t}`);
        const { result, artifactsDir } = await runTrial({ registry, project, caseId: opts.case, candidate, trial: t, checked, sandbox, keepWorkspace: opts.keep, log, onStart: announce });
        printTrial(result, artifactsDir);
        done.push(result);
      }
    }
  } finally {
    await sandbox.close();
  }
  if (done.length > 1) printSummary(done);
}

async function cmdServe() {
  const port = Number(opts.port ?? process.env.CROWDBENCH_PORT ?? process.env.PORT ?? 4700); // PORT: Cloud Run
  const host = opts.host ?? (IN_CONTAINER ? '0.0.0.0' : '127.0.0.1'); // in the container, docker publishes on 127.0.0.1
  await loadRegistry(registryDir); // fail fast on a bad registry
  serve({ registryDir, projectDir: hasProject() ? projectDir : undefined, port, host });
  console.log(`dashboard on http://${host}:${port} (registry ${registryDir})`);
}

async function cmdSite() {
  if (!opts.out) throw new Error('usage: crowd site --out DIR');
  const registry = await loadRegistry(registryDir);
  const data = buildSiteData(registry, await loadResults(registryDir), await loadSiteConfig(registryDir));
  const out = resolve(opts.out);
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'index.html'), await renderSite(data));
  const t = data.totals;
  console.log(`${join(out, 'index.html')}: ${t.comparisons} comparison(s), ${t.tasks} task(s), ${t.runs} run(s), ${t.projects} project(s)`);
}

const commands: Record<string, () => Promise<void>> = {
  list: cmdList,
  validate: cmdValidate,
  check: cmdCheck,
  contribute: cmdContribute,
  run: cmdRun,
  rescore: cmdRescore,
  serve: cmdServe,
  site: cmdSite,
};

/** Version and the checkout it runs from: `bin/crowd` runs dist/, which only `npm run build` refreshes. */
function versionLine(): string {
  const root = join(import.meta.dirname, '..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
  const git = spawnSync('git', ['-C', root, 'log', '-1', '--format=%h %cs'], { encoding: 'utf8' });
  let line = `crowd ${pkg.version}${git.status === 0 ? ` (${git.stdout.trim()})` : ''}`;
  const built = join(root, 'dist', 'cli.js');
  if (import.meta.filename === built) {
    const srcDir = join(root, 'src');
    const newest = Math.max(...readdirSync(srcDir, { recursive: true, encoding: 'utf8' }).map((f) => statSync(join(srcDir, f)).mtimeMs));
    if (newest > statSync(built).mtimeMs) line += `\nwarning: dist/ is older than src/: run \`npm run build\` in ${root}`;
  }
  return line;
}

const command = positionals[0];
if (opts.version) {
  console.log(versionLine());
} else if (opts.help || !command || !commands[command]) {
  console.log(USAGE);
  process.exitCode = command && !opts.help ? 1 : 0;
} else {
  commands[command]!().catch((err: Error) => {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  });
}
