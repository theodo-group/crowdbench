import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { shOk } from '../src/util.js';
import { collectDiff, injectFiles, markStart, prepareWorkspace, resolveCommit } from '../src/workspace.js';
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

  it('diffs agent changes (incl. new files and commits) and injects hidden files', async () => {
    const project = await demoProject();
    const work = join(await tempDir(), 'work');
    await prepareWorkspace(project, await resolveCommit(project, 'HEAD~2'), work);
    const start = await markStart(work);

    await writeFile(join(work, 'new.txt'), 'hello\n');
    await writeFile(join(work, 'test/slugify.test.js'), 'agent-written test\n');
    await shOk('git add -A && git -c user.name=a -c user.email=a@b commit -qm agent', { cwd: work });
    await writeFile(join(work, 'uncommitted.txt'), 'x\n');

    const diff = await collectDiff(work, start);
    expect(diff).toContain('new.txt');
    expect(diff).toContain('uncommitted.txt');

    await injectFiles(project, await resolveCommit(project, 'HEAD~1'), ['test/slugify.test.js'], work);
    expect(await readFile(join(work, 'test/slugify.test.js'), 'utf8')).toContain("slugify('Hello World')");
  });
});
