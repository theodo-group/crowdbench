import { existsSync } from 'node:fs';
import { appendFile, cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { shOk } from './util.js';

/** The project's CrowdBench directory: never part of a trial workspace. */
export const CROWDBENCH_DIR = '.crowdbench';

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'crowdbench',
  GIT_AUTHOR_EMAIL: 'crowdbench@localhost',
  GIT_COMMITTER_NAME: 'crowdbench',
  GIT_COMMITTER_EMAIL: 'crowdbench@localhost',
};

export async function resolveCommit(repoDir: string, ref: string): Promise<string> {
  return (await shOk(`git -C ${q(repoDir)} rev-parse --verify ${q(`${ref}^{commit}`)}`)).trim();
}

/**
 * Creates a workspace containing the tree of `commit`, as a fresh git repo with a
 * single commit: no history, no remotes, no refs that could reveal the solution.
 * `.crowdbench/` is left out (cases, expectations, checks): the agent never sees it.
 */
export async function prepareWorkspace(repoDir: string, commit: string, workDir: string): Promise<void> {
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await shOk(`git -C ${q(repoDir)} archive --format=tar ${q(commit)} | tar -x -C ${q(workDir)}`);
  await rm(join(workDir, CROWDBENCH_DIR), { recursive: true, force: true });
  // No template: the user's init.templateDir could add hooks or leave out info/.
  await shOk('git init -q --template= -b main && git add -A && git commit -q --no-verify --allow-empty -m initial', {
    cwd: workDir,
    env: GIT_ENV,
  });
}

/** Commits whatever setup produced (non-ignored) and returns the commit the agent starts from. */
export async function markStart(workDir: string): Promise<string> {
  await shOk('git add -A && git commit -q --no-verify --allow-empty -m setup', { cwd: workDir, env: GIT_ENV });
  return (await shOk('git rev-parse HEAD', { cwd: workDir })).trim();
}

/** Paths that must never show up in the agent's diff (e.g. installed skills). */
export async function excludeFromDiff(workDir: string, patterns: string[]): Promise<void> {
  const info = join(workDir, '.git', 'info');
  await mkdir(info, { recursive: true });
  await appendFile(join(info, 'exclude'), `${patterns.join('\n')}\n`);
}

/** Applies a diff made by `collectDiff` on top of the workspace's start (the case's checks are not part of it). */
export async function applyDiff(workDir: string, diff: string): Promise<void> {
  if (!diff.trim()) return;
  const patch = join(dirname(workDir), 'agent.patch');
  await writeFile(patch, diff);
  await shOk(`git apply --whitespace=nowarn --exclude=${q(`${CROWDBENCH_DIR}/*`)} ${q(patch)}`, { cwd: workDir, env: GIT_ENV });
}

/** Everything the agent changed since `start`, including untracked files and its own commits. */
export async function collectDiff(workDir: string, start: string): Promise<string> {
  return shOk(`git add -A && git diff --cached --no-color ${q(start)}`, { cwd: workDir, env: GIT_ENV });
}

/**
 * Puts the case's checks (`<project>/.crowdbench/checks/<case id>/`, as they are on disk now) into the
 * workspace, after the agent has stopped. Whatever `.crowdbench/` the agent made is replaced.
 */
export async function injectChecks(projectDir: string, caseId: string, workDir: string): Promise<void> {
  await rm(join(workDir, CROWDBENCH_DIR), { recursive: true, force: true });
  const from = join(projectDir, CROWDBENCH_DIR, 'checks', caseId);
  if (existsSync(from)) await copyDir(from, join(workDir, CROWDBENCH_DIR, 'checks', caseId));
}

export async function referenceDiff(repoDir: string, from: string, to: string): Promise<string> {
  return shOk(`git -C ${q(repoDir)} diff --no-color ${q(from)} ${q(to)}`);
}

export async function copyDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  await cp(from, to, { recursive: true });
}
