import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand, runEvaluators, weightedScore } from './evaluators/index.js';
import { claudeCode } from './harness/claude-code.js';
import { emptyUsage, type HarnessAdapter, type TrialContext } from './harness/types.js';
import { parseEvalRef, type Project } from './project.js';
import { type Loaded, type Registry, type ResolvedSkill, resolveSkill } from './registry.js';
import { type Exec, type Sandbox, unconfined } from './sandbox.js';
import {
  type CaseDef,
  type Candidate,
  type EvalDef,
  type EvaluatorResult,
  type Exploration,
  egressAllows,
  INFRA_ERRORS,
  minEgress,
  type Result,
  type TrialStatus,
} from './schema.js';
import { exec, newRunId, renderTemplate, shortHash, truncate } from './util.js';
import {
  applyDiff,
  collectDiff,
  injectChecks,
  markStart,
  prepareWorkspace,
  referenceDiff,
  resolveCommit,
} from './workspace.js';

export const ADAPTERS: Record<string, HarnessAdapter> = { 'claude-code': claudeCode };

const SETUP_TIMEOUT_SEC = 900;

export interface ResolvedCandidate {
  def: Candidate;
  adapter: HarnessAdapter;
  harnessVersion: string;
  skills: ResolvedSkill[];
  hash: string;
}

export async function resolveCandidate(
  registry: Registry,
  id: string,
  adapters: Record<string, HarnessAdapter> = ADAPTERS,
  /** Where the harness runs (the sandbox's `probe`): its version is part of the candidate hash. */
  versionExec?: Exec,
): Promise<ResolvedCandidate> {
  const loaded = registry.candidates.get(id);
  if (!loaded) throw new Error(`unknown candidate "${id}"`);
  const def = loaded.def;
  const adapter = adapters[def.harness.type];
  if (!adapter) throw new Error(`candidate ${id}: no adapter for harness "${def.harness.type}"`);
  const harnessVersion = await adapter.version(versionExec);
  const skills = await Promise.all(def.skills.map((s) => resolveSkill(registry.dir, s)));
  const hash = shortHash(
    JSON.stringify({
      harness: def.harness,
      harnessVersion,
      model: def.model,
      skills: skills.map((s) => [s.name, s.version, s.hash]),
      // Only when present: candidates without setup keep the hash their results were recorded under.
      ...(def.setup.length ? { setup: def.setup } : {}),
    }),
  );
  return { def, adapter, harnessVersion, skills, hash };
}

/** Finds the registry eval a case points to, enforcing a version pin if any. */
export function evalForCase(registry: Registry, kase: CaseDef): Loaded<EvalDef> {
  const ref = parseEvalRef(kase.eval);
  const loaded = registry.evals.get(ref.id);
  if (!loaded) throw new Error(`case ${kase.id}: unknown eval "${ref.id}"`);
  if (ref.version !== undefined && ref.version !== loaded.def.version) {
    throw new Error(`case ${kase.id}: pinned to ${ref.id}@${ref.version} but the registry has version ${loaded.def.version}`);
  }
  const missing = loaded.def.vars.filter((v) => kase.vars[v] === undefined);
  if (missing.length) throw new Error(`case ${kase.id}: missing vars ${missing.join(', ')}`);
  if (kase.test === undefined && loaded.def.evaluators.some((e) => e.type === 'command' && e.run === undefined)) {
    throw new Error(`case ${kase.id}: eval ${ref.id} runs the case's tests, but the case has no \`test\` command`);
  }
  if (kase.endState.criteria) {
    const judge = loaded.def.evaluators.find((e) => e.type === 'llm-judge' && e.criteria);
    if (!judge || judge.type !== 'llm-judge') {
      throw new Error(`case ${kase.id}: has criteria, but eval ${ref.id} has no llm-judge with \`criteria\` to add them to`);
    }
    const clash = kase.endState.criteria.find((c) => judge.criteria!.some((e) => e.name === c.name));
    if (clash) throw new Error(`case ${kase.id}: criterion "${clash.name}" is already one of eval ${ref.id}'s criteria`);
  }
  return loaded;
}

export const caseFullId = (project: Project, caseId: string) => `${project.config.contributor}/${caseId}`;

export const isValid = (r: Result) => !INFRA_ERRORS.includes(r.status);

/** Valid trials already recorded for (eval version, case, candidate hash). */
export function existingTrials(
  results: Result[],
  evalDef: Loaded<EvalDef>,
  fullCaseId: string,
  candidateId: string,
  candidateHash: string,
): Result[] {
  return results.filter(
    (r) =>
      r.eval.id === evalDef.def.id &&
      r.eval.version === evalDef.def.version &&
      r.case.id === fullCaseId &&
      r.candidate.id === candidateId &&
      r.candidate.hash === candidateHash &&
      isValid(r),
  );
}

/**
 * The trial a recorded result stands for, to run again in its place (e.g. a timeout caused by the machine sleeping):
 * same eval version, one of the project's cases, a candidate being run, unchanged since.
 */
export function trialToRerun(
  results: Result[],
  evalDef: Loaded<EvalDef>,
  runId: string,
  project: Project,
  caseIds: string[],
  candidates: ResolvedCandidate[],
): { caseId: string; candidate: ResolvedCandidate; trial: number; replaces: Result } {
  const old = results.find((r) => r.runId === runId);
  if (!old) throw new Error(`--rerun ${runId}: no such result in the registry`);
  const { id, version } = evalDef.def;
  if (old.eval.id !== id || old.eval.version !== version) {
    throw new Error(`--rerun ${runId}: a result of ${old.eval.id}@${old.eval.version}, not ${id}@${version}`);
  }
  const caseId = caseIds.find((c) => caseFullId(project, c) === old.case.id);
  if (!caseId) throw new Error(`--rerun ${runId}: case ${old.case.id} is not one of this project's cases for ${id}`);
  const candidate = candidates.find((c) => c.def.id === old.candidate.id);
  if (!candidate) throw new Error(`--rerun ${runId}: candidate ${old.candidate.id} is not being run`);
  if (candidate.hash !== old.candidate.hash) {
    throw new Error(`--rerun ${runId}: ${candidate.def.id} has changed since, so the result no longer counts: run the missing trials instead`);
  }
  return { caseId, candidate, trial: old.trial, replaces: old };
}

/**
 * Runs the candidate's own setup in the workspace, with the agent's HOME so what it installs there is the agent's.
 * It comes from the registry: confined like the agent, and without credentials.
 */
async function candidateSetup(candidate: Candidate, ctx: TrialContext): Promise<void> {
  if (!candidate.setup.length) return;
  await mkdir(ctx.homeDir, { recursive: true });
  const { ANTHROPIC_API_KEY: _, CLAUDE_CODE_OAUTH_TOKEN: __, ...env } = process.env;
  for (const command of candidate.setup) {
    ctx.log?.(`candidate setup: ${command}`);
    const r = await ctx.exec('bash', ['-c', command], {
      cwd: ctx.workDir,
      env: { ...env, HOME: ctx.homeDir },
      timeoutSec: SETUP_TIMEOUT_SEC,
    });
    if (r.code !== 0) {
      throw new Error(`candidate setup \`${command}\` failed (${r.code}): ${truncate(r.stderr || r.stdout, 2000)}`);
    }
  }
}

export interface TrialOptions {
  registry: Registry;
  project: Project;
  caseId: string;
  candidate: ResolvedCandidate;
  trial: number;
  checked: boolean;
  /** Confines the agent and the evaluators (setup is the contributor's own and runs unconfined). */
  sandbox?: Sandbox;
  keepWorkspace?: boolean;
  workRoot?: string;
  log?: (msg: string) => void;
  /** Called before anything runs, with the transcript the agent streams into (for `tail -F`). */
  onStart?: (paths: { artifactsDir: string; transcriptPath: string }) => void;
}

export interface TrialOutcome {
  /** Filtered by egress — what may leave the machine. */
  result: Result;
  /** Local artifacts: full result, transcript, diff. */
  artifactsDir: string;
}

export async function runTrial(opts: TrialOptions): Promise<TrialOutcome> {
  const { registry, project, candidate } = opts;
  const log = opts.log ?? (() => {});
  const kase = project.cases.get(opts.caseId);
  if (!kase) throw new Error(`unknown case "${opts.caseId}"`);
  const evalLoaded = evalForCase(registry, kase.def);
  const evalDef = evalLoaded.def;
  const caseDef = kase.def;
  const prompt = renderTemplate(evalDef.prompt, caseDef.vars);

  const runId = newRunId();
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const sandbox = opts.sandbox ?? unconfined();
  const trialDir = join(opts.workRoot ?? sandbox.workRoot ?? join(tmpdir(), 'crowdbench'), runId);
  await mkdir(trialDir, { recursive: true });
  const realTrialDir = await realpath(trialDir); // sandbox rules match real paths (macOS: /var → /private/var)
  const workDir = join(realTrialDir, 'work');
  const artifactsDir = join(project.localDir, 'runs', runId);
  await mkdir(artifactsDir, { recursive: true });
  const transcriptPath = join(artifactsDir, 'transcript.jsonl');
  await writeFile(transcriptPath, ''); // exists from the start, so it can be tailed during setup
  opts.onStart?.({ artifactsDir, transcriptPath });
  const confined = sandbox.confine([realTrialDir]);
  const ctx = {
    workDir,
    homeDir: join(realTrialDir, 'home'),
    transcriptPath,
    exec: confined,
    log,
  };

  let status: TrialStatus = 'completed';
  let error: string | undefined;
  let setupSec = 0;
  let agentSec = 0;
  let evalSec = 0;
  let usage = emptyUsage();
  let evalUsage = emptyUsage();
  let turns: number | null = null;
  let toolCalls: number | null = null;
  let exploration: Exploration | null = null;
  let skillsInvoked: string[] = [];
  let modelId: string | null = null;
  let evaluators: EvaluatorResult[] = [];
  let score = 0;
  let diff = '';

  try {
    // prepare + setup
    const tSetup = Date.now();
    try {
      log('preparing workspace');
      const initial = await resolveCommit(project.dir, caseDef.initialState);
      await prepareWorkspace(project.dir, initial, workDir);
      await candidate.adapter.installSkills(candidate.skills, ctx);
      const setup = sandbox.setup?.([realTrialDir]) ?? exec;
      for (const command of caseDef.setup) {
        log(`setup: ${command}`);
        const r = await setup('bash', ['-c', command], { cwd: workDir, timeoutSec: SETUP_TIMEOUT_SEC });
        if (r.code !== 0) throw new Error(`setup \`${command}\` failed (${r.code}): ${truncate(r.stderr || r.stdout, 2000)}`);
      }
      await candidateSetup(candidate.def, ctx);
    } catch (err) {
      status = 'setup_error';
      error = String(err);
    }
    const start = status === 'completed' ? await markStart(workDir) : '';
    setupSec = (Date.now() - tSetup) / 1000;

    // agent
    if (status === 'completed') {
      log(`running ${candidate.def.id} (${candidate.def.model})`);
      const out = await candidate.adapter.run(
        { prompt, candidate: candidate.def, timeoutSec: evalDef.limits.timeoutSec, maxCostUsd: evalDef.limits.maxCostUsd },
        ctx,
      );
      status = out.status;
      error = out.error;
      usage = out.usage;
      turns = out.turns;
      toolCalls = out.toolCalls;
      exploration = out.exploration;
      const candidateSkills = new Set(candidate.skills.map((s) => s.name));
      skillsInvoked = out.skillsInvoked.filter((s) => candidateSkills.has(s));
      modelId = out.modelId;
      agentSec = out.durationSec;
    }

    // evaluate
    if (status === 'completed') {
      const tEval = Date.now();
      diff = await collectDiff(workDir, start);
      await writeFile(join(artifactsDir, 'diff.patch'), diff);
      log('evaluating');
      let refDiff: string | undefined;
      try {
        await injectChecks(project.dir, caseDef.id, workDir);
        if (caseDef.endState.ref) {
          const ref = await resolveCommit(project.dir, caseDef.endState.ref);
          refDiff = await referenceDiff(project.dir, caseDef.initialState, ref);
        }
        const outcome = await runEvaluators(evalDef.evaluators, {
          workDir,
          scratchDir: join(realTrialDir, 'eval'),
          exec: confined,
          vars: caseDef.vars,
          test: caseDef.test,
          task: prompt,
          diff,
          referenceDiff: refDiff,
          expected: caseDef.endState.expected,
          caseCriteria: caseDef.endState.criteria,
        });
        evaluators = outcome.evaluators;
        score = outcome.score;
        evalUsage = outcome.usage;
        if (outcome.error) {
          status = 'eval_error';
          error = outcome.error;
        }
      } catch (err) {
        status = 'eval_error';
        error = String(err);
      }
      evalSec = (Date.now() - tEval) / 1000;
    }
  } finally {
    if (!opts.keepWorkspace) await rm(trialDir, { recursive: true, force: true });
  }

  const full: Result = {
    schema: 1,
    runId,
    eval: { id: evalDef.id, version: evalDef.version, hash: evalLoaded.hash },
    candidate: {
      id: candidate.def.id,
      hash: candidate.hash,
      harness: candidate.adapter.name,
      harnessVersion: candidate.harnessVersion,
      model: candidate.def.model,
      ...(modelId ? { modelId } : {}),
    },
    case: { id: caseFullId(project, caseDef.id), hash: kase.hash, checked: opts.checked },
    contributor: project.config.contributor,
    trial: opts.trial,
    status,
    score,
    passed: status === 'completed' && score >= evalDef.passThreshold,
    evaluators,
    usage,
    evalUsage,
    time: { setupSec, agentSec, evalSec, totalSec: (Date.now() - t0) / 1000 },
    turns,
    toolCalls,
    exploration,
    skillsInvoked,
    sandbox: sandbox.mode,
    startedAt,
    egress: minEgress(caseDef.egress, project.config.maxEgress),
    ...(error ? { error: truncate(error, 2000) } : {}),
  };
  await writeFile(join(artifactsDir, 'result.json'), `${JSON.stringify(full, null, 2)}\n`);
  return { result: await applyEgress(full, diff, ctx.transcriptPath), artifactsDir };
}

export interface RescoreOptions {
  registry: Registry;
  project: Project;
  caseId: string;
  /** The trial's full local result (`<project>/.crowdbench/local/runs/<run id>/result.json`). */
  result: Result;
  candidate: ResolvedCandidate;
  checked: boolean;
  sandbox?: Sandbox;
  workRoot?: string;
  log?: (msg: string) => void;
}

/**
 * Grades a recorded trial again with the case's checks as they are now: rebuilds the agent's starting point
 * (initial state, case setup, candidate setup), applies the agent's saved diff and runs the command evaluators.
 * The judge's verdicts are kept: the judge sees the diff, which has not changed. Throws when the trial can't be
 * rebuilt as it ran (candidate changed, eval version changed, diff missing or not applying).
 */
export async function rescoreTrial(opts: RescoreOptions): Promise<TrialOutcome> {
  const { registry, project, result: old, candidate } = opts;
  const log = opts.log ?? (() => {});
  const kase = project.cases.get(opts.caseId);
  if (!kase) throw new Error(`unknown case "${opts.caseId}"`);
  const evalDef = evalForCase(registry, kase.def).def;
  const caseDef = kase.def;
  if (old.eval.id !== evalDef.id || old.eval.version !== evalDef.version) {
    throw new Error(`a result of ${old.eval.id}@${old.eval.version}, the case is now graded by ${evalDef.id}@${evalDef.version}`);
  }
  if (old.candidate.hash !== candidate.hash) throw new Error(`${candidate.def.id} has changed since: its starting point can't be rebuilt`);
  if (old.evaluators.length !== evalDef.evaluators.length) throw new Error('the eval\'s evaluators no longer match the result\'s');
  const artifactsDir = join(project.localDir, 'runs', old.runId);
  const diff = await readFile(join(artifactsDir, 'diff.patch'), 'utf8').catch(() => {
    throw new Error(`no saved diff at ${artifactsDir}/diff.patch`);
  });

  const sandbox = opts.sandbox ?? unconfined();
  const trialDir = join(opts.workRoot ?? sandbox.workRoot ?? join(tmpdir(), 'crowdbench'), `rescore-${old.runId}`);
  await rm(trialDir, { recursive: true, force: true });
  await mkdir(trialDir, { recursive: true });
  const realTrialDir = await realpath(trialDir);
  const workDir = join(realTrialDir, 'work');
  const confined = sandbox.confine([realTrialDir]);
  const ctx = { workDir, homeDir: join(realTrialDir, 'home'), transcriptPath: join(artifactsDir, 'transcript.jsonl'), exec: confined, log };
  try {
    log('rebuilding the starting point');
    await prepareWorkspace(project.dir, await resolveCommit(project.dir, caseDef.initialState), workDir);
    await candidate.adapter.installSkills(candidate.skills, ctx);
    const setup = sandbox.setup?.([realTrialDir]) ?? exec;
    for (const command of caseDef.setup) {
      log(`setup: ${command}`);
      const r = await setup('bash', ['-c', command], { cwd: workDir, timeoutSec: SETUP_TIMEOUT_SEC });
      if (r.code !== 0) throw new Error(`setup \`${command}\` failed (${r.code}): ${truncate(r.stderr || r.stdout, 2000)}`);
    }
    await candidateSetup(candidate.def, ctx);
    await markStart(workDir);
    log('applying the agent\'s diff');
    await applyDiff(workDir, diff);
    await injectChecks(project.dir, caseDef.id, workDir);

    log('evaluating');
    const evalCtx = {
      workDir,
      scratchDir: join(realTrialDir, 'eval'),
      exec: confined,
      vars: caseDef.vars,
      test: caseDef.test,
      task: '',
      diff,
    };
    const evaluators: EvaluatorResult[] = [];
    for (const [i, ev] of evalDef.evaluators.entries()) {
      if (ev.type !== 'command') {
        evaluators.push(old.evaluators[i]!);
        continue;
      }
      try {
        evaluators.push(await runCommand(ev, evalCtx));
      } catch (err) {
        evaluators.push({ type: ev.type, weight: ev.weight, score: 0, error: String(err) });
      }
    }
    const failed = evaluators.find((e) => e.error);
    const score = weightedScore(evaluators);
    const { error: _, ...rest } = old;
    const full: Result = {
      ...rest,
      status: failed ? 'eval_error' : 'completed',
      score,
      passed: !failed && score >= evalDef.passThreshold,
      evaluators,
      case: { ...old.case, hash: kase.hash, checked: opts.checked },
      rescoredAt: new Date().toISOString(),
      ...(failed?.error ? { error: truncate(failed.error, 2000) } : {}),
    };
    await writeFile(join(artifactsDir, 'result.json'), `${JSON.stringify(full, null, 2)}\n`);
    return { result: await applyEgress(full, diff, ctx.transcriptPath), artifactsDir };
  } finally {
    await rm(trialDir, { recursive: true, force: true });
  }
}

/** Strips everything the egress level doesn't allow to leave the machine. */
export async function applyEgress(full: Result, diff: string, transcriptPath: string): Promise<Result> {
  const level = full.egress;
  const out: Result = {
    ...full,
    evaluators: full.evaluators.map((e) => ({ ...e, ...(e.criteria ? { criteria: e.criteria.map((c) => ({ ...c })) } : {}) })),
  };
  if (!egressAllows(level, 'judgment')) {
    for (const e of out.evaluators) {
      delete e.reason;
      let n = 0;
      for (const c of e.criteria ?? []) {
        delete c.reason;
        if (c.fromCase) c.name = `case criterion ${++n}`; // written by the project, may name its code
      }
    }
    if (out.error) out.error = out.status; // infra messages may contain code or paths
  }
  const details: Result['details'] = {};
  if (egressAllows(level, 'diff')) details.diff = truncate(diff, 500_000);
  if (egressAllows(level, 'transcript')) {
    details.transcript = truncate(await readFile(transcriptPath, 'utf8').catch(() => ''), 2_000_000);
  }
  if (Object.keys(details).length) out.details = details;
  return out;
}

export interface CheckOutcome {
  passed: boolean;
  initialScore: number | null;
  endScore: number | null;
  message: string;
}

/**
 * Validates a case with the deterministic evaluators: the initial state must fail
 * and the reference solution must pass. The LLM judge is skipped (cost, and it
 * cannot be expected to be deterministic).
 */
export async function checkCase(
  registry: Registry,
  project: Project,
  caseId: string,
  log: (msg: string) => void = () => {},
  sandbox: Sandbox = unconfined(),
): Promise<CheckOutcome> {
  const kase = project.cases.get(caseId);
  if (!kase) throw new Error(`unknown case "${caseId}"`);
  const caseDef = kase.def;
  const evalDef = evalForCase(registry, caseDef).def;
  renderTemplate(evalDef.prompt, caseDef.vars); // throws on missing vars
  const commands = evalDef.evaluators.filter((e) => e.type === 'command');
  const initial = await resolveCommit(project.dir, caseDef.initialState);
  const ref = caseDef.endState.ref ? await resolveCommit(project.dir, caseDef.endState.ref) : undefined;
  if (commands.length === 0) {
    return { passed: true, initialScore: null, endScore: null, message: 'no deterministic evaluators: commits resolved, nothing else to check' };
  }

  const scoreAt = async (commit: string, label: string): Promise<number> => {
    const tmpRoot = join(sandbox.workRoot ?? join(tmpdir(), 'crowdbench'), `check-${newRunId()}`);
    await mkdir(tmpRoot, { recursive: true });
    const root = await realpath(tmpRoot);
    const dir = join(root, 'work');
    try {
      log(`${label}: preparing ${commit.slice(0, 10)}`);
      await prepareWorkspace(project.dir, commit, dir);
      const setup = sandbox.setup?.([root]) ?? exec;
      for (const command of caseDef.setup) {
        log(`${label}: setup: ${command}`);
        const r = await setup('bash', ['-c', command], { cwd: dir, timeoutSec: SETUP_TIMEOUT_SEC });
        if (r.code !== 0) throw new Error(`setup \`${command}\` failed: ${truncate(r.stderr || r.stdout, 2000)}`);
      }
      await injectChecks(project.dir, caseDef.id, dir);
      log(`${label}: evaluating`);
      const ctx = { workDir: dir, scratchDir: root, vars: caseDef.vars, test: caseDef.test, task: '', diff: '', exec: sandbox.confine([root]) };
      return weightedScore(await Promise.all(commands.map((c) => runCommand(c, ctx))));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  const threshold = evalDef.passThreshold;
  const initialScore = await scoreAt(initial, 'initial state');
  const endScore = ref ? await scoreAt(ref, 'end state') : null;
  const problems: string[] = [];
  if (initialScore >= threshold) problems.push(`initial state already passes (score ${initialScore.toFixed(2)})`);
  if (endScore !== null && endScore < threshold) problems.push(`reference solution fails (score ${endScore.toFixed(2)})`);
  return {
    passed: problems.length === 0,
    initialScore,
    endScore,
    message: problems.length ? problems.join('; ') : 'initial state fails and reference solution passes',
  };
}
