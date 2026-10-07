import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { shOk } from '../src/util.js';
import { collectDiff, excludeFromDiff, injectChecks, markStart, prepareWorkspace, resolveCommit } from '../src/workspace.js';
import { demoProject, tempDir } from './helpers.js';

describe('workspace', async () => {
  it('starts from the initial tree without any history', async () => {
    const project = await demoProject();
    const work = join(await tempDir(), 'work');
    const initial = await resolveCommit(project, 'HEAD~2');
    await prepareWorkspace(project, initial, work);

    expect(existsSync(join(work, 'src/strings.js'))).toBe(true);
    expect(existsSync(join(work, 'test/slugify.test.js'))).toBe(false);
    expect(await readFile(join(work, 'src/strings.js'), 'utf8')).not.toContain('slugify');
    const log = await shOk('git log --all --oneline', { cwd: work });
    expect(log.trim().split('\n')).toHaveLength(1);
    expect(await shOk('git remote', { cwd: work })).toBe('');
  });

  it("ignores the user's git template (no hooks, info/ created when needed)", async () => {
    const project = await demoProject();
    const dir = await tempDir();
    await mkdir(join(dir, 'template/hooks'), { recursive: true });
    await writeFile(join(dir, 'template/hooks/post-commit'), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(join(dir, 'gitconfig'), `[init]\n\ttemplateDir = ${join(dir, 'template')}\n`);
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = join(dir, 'gitconfig');
    try {
      const work = join(dir, 'work');
      await prepareWorkspace(project, await resolveCommit(project, 'HEAD~2'), work);
      expect(existsSync(join(work, '.git/hooks/post-commit'))).toBe(false);
      await excludeFromDiff(work, ['.claude/']);
      expect(await readFile(join(work, '.git/info/exclude'), 'utf8')).toContain('.claude/');
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });

  it('leaves .crowdbench out of the workspace, so the agent never sees cases or checks', async () => {
    const project = await demoProject();
    expect(existsSync(join(project, '.crowdbench/cases/slugify.yaml'))).toBe(true);
    const work = join(await tempDir(), 'work');
    await prepareWorkspace(project, await resolveCommit(project, 'HEAD'), work);

    expect(existsSync(join(work, 'src/strings.js'))).toBe(true);
    expect(existsSync(join(work, '.crowdbench'))).toBe(false);
    expect(await shOk('git ls-files .crowdbench', { cwd: work })).toBe('');
  });

  it('diffs agent changes (incl. new files and commits) and injects the case checks over them', async () => {
    const project = await demoProject();
    const work = join(await tempDir(), 'work');
    await prepareWorkspace(project, await resolveCommit(project, 'HEAD~2'), work);
    const start = await markStart(work);

    await writeFile(join(work, 'new.txt'), 'hello\n');
    await mkdir(join(work, '.crowdbench/checks/slugify'), { recursive: true });
    await writeFile(join(work, '.crowdbench/checks/slugify/slugify.test.js'), 'agent-written check\n');
    await writeFile(join(work, '.crowdbench/checks/slugify/extra.js'), 'agent-written extra\n');
    await shOk('git add -A && git -c user.name=a -c user.email=a@b commit -qm agent', { cwd: work });
    await writeFile(join(work, 'uncommitted.txt'), 'x\n');

    const diff = await collectDiff(work, start);
    expect(diff).toContain('new.txt');
    expect(diff).toContain('uncommitted.txt');

    await injectChecks(project, 'slugify', work);
    expect(await readFile(join(work, '.crowdbench/checks/slugify/slugify.test.js'), 'utf8')).toContain("slugify('Hello World')");
    expect(existsSync(join(work, '.crowdbench/checks/slugify/extra.js'))).toBe(false);
    expect(existsSync(join(work, '.crowdbench/cases'))).toBe(false); // only this case's checks
  });

  it('removes whatever .crowdbench the agent made when the case has no checks', async () => {
    const project = await demoProject();
    const work = join(await tempDir(), 'work');
    await prepareWorkspace(project, await resolveCommit(project, 'HEAD~2'), work);
    await mkdir(join(work, '.crowdbench'), { recursive: true });
    await writeFile(join(work, '.crowdbench/fake'), 'x');
    await injectChecks(project, 'no-such-case', work);
    expect(existsSync(join(work, '.crowdbench'))).toBe(false);
  });
});
