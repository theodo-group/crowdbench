import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { type Loaded, loadYamlDir } from './registry.js';
import { CaseDef, ProjectConfig } from './schema.js';
import { hashDir, sha256 } from './util.js';

export interface Project {
  dir: string;
  config: ProjectConfig;
  cases: Map<string, Loaded<CaseDef>>;
  /** Writable, gitignored: local runs, checks. */
  localDir: string;
}

export interface CaseCheck {
  caseHash: string;
  evalId: string;
  evalHash: string;
  passed: boolean;
  initialScore: number | null;
  endScore: number | null;
  message: string;
  at: string;
}

export async function loadProject(dir: string): Promise<Project> {
  const configPath = join(dir, '.crowdbench', 'config.yaml');
  if (!existsSync(configPath)) {
    if (existsSync(join(dir, '.evalnet'))) throw new Error(`${dir}/.evalnet/ is from before the rename to CrowdBench: rename it to .crowdbench/`);
    throw new Error(`${configPath} not found — is this a CrowdBench project?`);
  }
  const raw = YAML.parse(await readFile(configPath, 'utf8')) ?? {};
  if (process.env.CROWDBENCH_CONTRIBUTOR) raw.contributor = process.env.CROWDBENCH_CONTRIBUTOR;
  const config = ProjectConfig.parse(raw);
  const cases = await loadYamlDir(join(dir, '.crowdbench', 'cases'), CaseDef);
  // The checks are part of the case: editing one must not mix its results with older ones.
  for (const kase of cases.values()) {
    const checks = join(dir, '.crowdbench', 'checks', kase.def.id);
    if (existsSync(checks)) kase.hash = sha256(`${kase.hash}\0${await hashDir(checks)}`).slice(0, 12);
  }
  return { dir, config, cases, localDir: join(dir, '.crowdbench', 'local') };
}

export function parseEvalRef(ref: string): { id: string; version?: number } {
  const [id, version] = ref.split('@') as [string, string | undefined];
  return { id, version: version ? Number(version) : undefined };
}

const checkPath = (project: Project, caseId: string) => join(project.localDir, 'checks', `${caseId}.json`);

export async function readCheck(project: Project, caseId: string): Promise<CaseCheck | undefined> {
  const path = checkPath(project, caseId);
  if (!existsSync(path)) return undefined;
  return JSON.parse(await readFile(path, 'utf8')) as CaseCheck;
}

export async function writeCheck(project: Project, caseId: string, check: CaseCheck): Promise<void> {
  await mkdir(join(project.localDir, 'checks'), { recursive: true });
  await writeFile(checkPath(project, caseId), `${JSON.stringify(check, null, 2)}\n`);
}

/** A case is checked if its last check passed against the same case and eval definitions. */
export async function isChecked(project: Project, caseId: string, evalHash: string): Promise<boolean> {
  const check = await readCheck(project, caseId);
  const kase = project.cases.get(caseId);
  return !!check && !!kase && check.passed && check.caseHash === kase.hash && check.evalHash === evalHash;
}
