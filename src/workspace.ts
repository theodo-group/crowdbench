import { appendFile, cp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { shOk } from './util.js';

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
 */
export async function prepareWorkspace(repoDir: string, commit: string, workDir: string): Promise<void> {
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await shOk(`git -C ${q(repoDir)} archive --format=tar ${q(commit)} | tar -x -C ${q(workDir)}`);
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

/** Everything the agent changed since `start`, including untracked files and its own commits. */
export async function collectDiff(workDir: string, start: string): Promise<string> {
  return shOk(`git add -A && git diff --cached --no-color ${q(start)}`, { cwd: workDir, env: GIT_ENV });
}

/** Copies files from `ref` into the workspace, overwriting whatever the agent put there. */
export async function injectFiles(repoDir: string, ref: string, paths: string[], workDir: string): Promise<void> {
  if (paths.length === 0) return;
  await shOk(
    `git -C ${q(repoDir)} archive --format=tar ${q(ref)} -- ${paths.map(q).join(' ')} | tar -x -C ${q(workDir)}`,
  );
}

export async function referenceDiff(repoDir: string, from: string, to: string): Promise<string> {
  return shOk(`git -C ${q(repoDir)} diff --no-color ${q(from)} ${q(to)}`);
}

export async function copyDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  await cp(from, to, { recursive: true });
}
