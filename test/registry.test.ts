import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRegistry } from '../src/registry.js';
import { testRegistry } from './helpers.js';

it('loads candidates from subdirectories', async () => {
  const dir = await testRegistry();
  await mkdir(join(dir, 'candidates/js'));
  await rename(join(dir, 'candidates/cc-haiku-js-v2.yaml'), join(dir, 'candidates/js/cc-haiku-js-v2.yaml'));
  const registry = await loadRegistry(dir);
  expect([...registry.candidates.keys()].sort()).toEqual(['cc-haiku-js-v1', 'cc-haiku-js-v2']);
});

it('rejects a candidate id defined in two subdirectories', async () => {
  const dir = await testRegistry();
  await mkdir(join(dir, 'candidates/js'));
  await copyFile(join(dir, 'candidates/cc-haiku-js-v1.yaml'), join(dir, 'candidates/js/cc-haiku-js-v1.yaml'));
  await expect(loadRegistry(dir)).rejects.toThrow(/"cc-haiku-js-v1" is already defined/);
});

describe('eval hash', () => {
  const hashAfter = async (edit: (yaml: string) => string) => {
    const dir = await testRegistry();
    const path = join(dir, 'evals/add-string-helper.yaml');
    const before = (await loadRegistry(dir)).evals.get('add-string-helper')!.hash;
    await writeFile(path, edit(await readFile(path, 'utf8')));
    return { before, after: (await loadRegistry(dir)).evals.get('add-string-helper')!.hash };
  };

  it.each([
    ['a candidate', (y: string) => y.replace('candidates: [cc-haiku-js-v1, cc-haiku-js-v2]', 'candidates: [cc-haiku-js-v2, cc-haiku-js-v1]')],
    ['the baseline', (y: string) => y.replace('baseline: cc-haiku-js-v1', 'baseline: cc-haiku-js-v2')],
    ['the trials per case', (y: string) => y.replace('trialsPerCase: 2', 'trialsPerCase: 5')],
    ['the status', (y: string) => y.replace('status: open', 'status: closed')],
    ['the title', (y: string) => y.replace('title: Add a string helper', 'title: Add a small string helper')],
    ['comments, and a default written out', (y: string) => `# who and how many may change freely\n${y}`.replace('passThreshold: 1', 'passThreshold: 1 # the default')],
  ])('stays the same when only %s changes', async (_, edit) => {
    const { before, after } = await hashAfter(edit);
    expect(after).toBe(before);
  });

  it.each([
    ['the prompt', (y: string) => y.replace('prompt: "Add {{fn}} to {{file}}: {{behavior}}"', 'prompt: "Write {{fn}} in {{file}}: {{behavior}}"')],
    ['an evaluator', (y: string) => y.replace('  - type: command\n', '  - type: command\n    run: npm test\n')],
    ['the pass threshold', (y: string) => y.replace('passThreshold: 1', 'passThreshold: 0.8')],
    ['the limits', (y: string) => `${y}limits: { timeoutSec: 60 }\n`],
  ])('changes when %s changes', async (_, edit) => {
    const { before, after } = await hashAfter(edit);
    expect(after).not.toBe(before);
  });
});
