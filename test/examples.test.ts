import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadRegistry, resolveSkill } from '../src/registry.js';
import { ROOT } from './helpers.js';

it('the example registry is valid', async () => {
  const registry = await loadRegistry(join(ROOT, 'examples/registry'));
  expect(registry.evals.get('add-string-helper')?.def.status).toBe('open');
  for (const { def } of registry.candidates.values()) {
    for (const s of def.skills) await resolveSkill(registry.dir, s);
  }
});

it('the shareable skills carry the same formats reference', async () => {
  const read = (skill: string) => readFile(join(ROOT, 'skills', skill, 'references/crowdbench-formats.md'), 'utf8');
  expect(await read('crowdbench-case-for-skill')).toBe(await read('crowdbench-from-conversation'));
});
