import { copyFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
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
