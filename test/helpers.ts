import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shOk } from '../src/util.js';

export const ROOT = join(import.meta.dirname, '..');

export async function tempDir(prefix = 'evalnet-test-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/** Demo project from examples/demo-project/create.sh. */
export async function demoProject(contributor = 'tester'): Promise<string> {
  const dir = join(await tempDir(), 'project');
  await shOk(`${join(ROOT, 'examples/demo-project/create.sh')} ${dir} ${contributor}`);
  return dir;
}

/** Copy of the example registry with the LLM judge removed (tests must not call the API). */
export async function testRegistry(): Promise<string> {
  const dir = join(await tempDir(), 'registry');
  await cp(join(ROOT, 'examples/registry'), dir, { recursive: true });
  await writeFile(
    join(dir, 'evals/add-string-helper.yaml'),
    `id: add-string-helper
version: 1
status: open
title: Add a string helper
prompt: "Add {{fn}} to {{file}}: {{behavior}}"
vars: [fn, file, behavior, testFile]
candidates: [cc-haiku-js-v1, cc-haiku-js-v2]
baseline: cc-haiku-js-v1
trialsPerCase: 2
evaluators:
  - type: command
    run: node --test {{testFile}}
passThreshold: 1
`,
  );
  return dir;
}
