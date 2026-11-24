import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import YAML from 'yaml';
import type { z } from 'zod';
import { Candidate, EvalDef, type Result } from './schema.js';
import { hashDir, sha256 } from './util.js';

export interface Loaded<T> {
  def: T;
  hash: string;
}

export interface ResolvedSkill {
  name: string;
  version: string;
  path: string;
  hash: string;
}

export interface Registry {
  dir: string;
  evals: Map<string, Loaded<EvalDef>>;
  candidates: Map<string, Loaded<Candidate>>;
}

/** JSON with object keys sorted, so equal definitions hash equal whatever their key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Fingerprint of what decides a trial's outcome: the task, its grading and its limits. Who is compared
 * (candidates, baseline), how many trials, the status and the title leave it unchanged, so editing them
 * neither resets case checks nor mixes hashes on the dashboard.
 */
export function evalHash(def: EvalDef): string {
  const { prompt, vars, evaluators, passThreshold, limits } = def;
  return sha256(canonical({ prompt, vars, evaluators, passThreshold, limits })).slice(0, 12);
}

/**
 * Loads every *.yaml in dir, keyed by id (= file name). With `recursive`, subdirectories are
 * only for grouping: ids stay unique across the whole tree.
 */
export async function loadYamlDir<S extends z.ZodTypeAny>(
  dir: string,
  schema: S,
  { recursive = false, hashOf }: { recursive?: boolean; hashOf?: (def: z.infer<S>) => string } = {},
): Promise<Map<string, Loaded<z.infer<S>>>> {
  const out = new Map<string, Loaded<z.infer<S>>>();
  const seen = new Map<string, string>();
  if (!existsSync(dir)) return out;
  const files = (await readdir(dir, { recursive }))
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => join(dir, f))
    .sort();
  for (const path of files) {
    const raw = await readFile(path, 'utf8');
    const parsed = schema.safeParse(YAML.parse(raw));
    if (!parsed.success) {
      throw new Error(`${path}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    const def = parsed.data as z.infer<S> & { id: string };
    if (basename(path).replace(/\.ya?ml$/, '') !== def.id) {
      throw new Error(`${path}: id "${def.id}" must match the file name`);
    }
    const other = seen.get(def.id);
    if (other) throw new Error(`${path}: id "${def.id}" is already defined in ${other}`);
    seen.set(def.id, path);
    out.set(def.id, { def, hash: hashOf ? hashOf(def) : sha256(raw).slice(0, 12) });
  }
  return out;
}

export async function loadRegistry(dir: string): Promise<Registry> {
  if (!existsSync(join(dir, 'evals'))) throw new Error(`${dir} is not a registry (no evals/ directory)`);
  const evals = await loadYamlDir(join(dir, 'evals'), EvalDef, { hashOf: evalHash });
  const candidates = await loadYamlDir(join(dir, 'candidates'), Candidate, { recursive: true });
  for (const { def } of evals.values()) {
    for (const c of def.candidates) {
      if (!candidates.has(c)) throw new Error(`eval ${def.id}: unknown candidate "${c}"`);
    }
    if (def.baseline && !def.candidates.includes(def.baseline)) {
      throw new Error(`eval ${def.id}: baseline "${def.baseline}" is not one of its candidates`);
    }
  }
  return { dir, evals, candidates };
}

export async function resolveSkill(registryDir: string, ref: string): Promise<ResolvedSkill> {
  const [name, version] = ref.split('@') as [string, string];
  const path = join(registryDir, 'skills', name, version);
  if (!existsSync(join(path, 'SKILL.md'))) throw new Error(`skill ${ref}: ${path}/SKILL.md not found`);
  return { name, version, path, hash: await hashDir(path) };
}

export async function loadResults(registryDir: string): Promise<Result[]> {
  return loadResultFiles(join(registryDir, 'results'));
}

/** Reads every *.json under dir (recursively) as a Result. */
export async function loadResultFiles(dir: string): Promise<Result[]> {
  if (!existsSync(dir)) return [];
  const out: Result[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const parsed = JSON.parse(await readFile(join(entry.parentPath, entry.name), 'utf8'));
    if (parsed?.schema === 1 && parsed.runId) out.push(parsed as Result);
  }
  return out;
}

/** Where `contribute` writes a result in the registry clone. */
export const registryResultPath = (registryDir: string, result: Result) =>
  join(registryDir, 'results', result.eval.id, `${result.runId}.json`);

export async function writeRegistryResult(registryDir: string, result: Result): Promise<string> {
  const path = registryResultPath(registryDir, result);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(result, null, 2)}\n`);
  return path;
}
