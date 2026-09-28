import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isChecked, loadProject, readCheck } from './project.js';
import { loadRegistry, loadResultFiles, loadResults, resolveSkill } from './registry.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const DASHBOARD_DIR = join(here, '..', 'dashboard');
const MAX_SKILL_FILE = 64 * 1024;

async function skillFiles(dir: string): Promise<{ path: string; content: string | null }[]> {
  const out: { path: string; content: string | null }[] = [];
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const full = join(e.parentPath, e.name);
    const small = (await stat(full)).size <= MAX_SKILL_FILE;
    out.push({ path: relative(dir, full), content: small ? await readFile(full, 'utf8') : null });
  }
  // SKILL.md first, then alphabetical
  return out.sort((a, b) => (a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path.localeCompare(b.path)));
}

/**
 * The dashboard data: evals, candidates (with skill contents), this project's
 * cases, and every result. Aggregation happens in the browser, so the same page
 * works from a static host (GitHub Pages), where `cases` and artifacts are absent.
 */
export async function buildIndex(registryDir: string, projectDir?: string) {
  const registry = await loadRegistry(registryDir);
  const evals = [...registry.evals.values()].map(({ def, hash }) => ({ ...def, hash }));
  const candidates: Record<string, object> = {};
  for (const { def } of registry.candidates.values()) {
    const skills = [];
    for (const ref of def.skills) {
      try {
        const s = await resolveSkill(registryDir, ref);
        skills.push({ ref, name: s.name, version: s.version, hash: s.hash, files: await skillFiles(s.path) });
      } catch (err) {
        skills.push({ ref, error: String(err) });
      }
    }
    candidates[def.id] = { ...def, skills };
  }

  const results: object[] = (await loadResults(registryDir)).map((r) => ({ ...r, local: false }));
  const cases: object[] = [];
  const artifacts: string[] = [];
  if (projectDir && existsSync(join(projectDir, '.crowdbench', 'config.yaml'))) {
    const project = await loadProject(projectDir);
    const published = new Set(results.map((r: any) => r.runId));
    const runsDir = join(project.localDir, 'runs');
    for (const r of await loadResultFiles(runsDir)) {
      if (!published.has(r.runId)) results.push({ ...r, local: true });
    }
    if (existsSync(runsDir)) artifacts.push(...(await readdir(runsDir)));
    for (const { def, hash } of project.cases.values()) {
      const evalHash = registry.evals.get(def.eval.split('@')[0]!)?.hash;
      cases.push({
        ...def,
        fullId: `${project.config.contributor}/${def.id}`,
        hash,
        checked: evalHash ? await isChecked(project, def.id, evalHash) : false,
        check: (await readCheck(project, def.id)) ?? null,
      });
    }
  }
  return { generatedAt: new Date().toISOString(), evals, candidates, cases, artifacts, results };
}

const STATIC: Record<string, [string, string]> = {
  '/': [join(DASHBOARD_DIR, 'index.html'), 'text/html; charset=utf-8'],
  '/stats.js': [join(here, 'stats.js'), 'text/javascript; charset=utf-8'],
};

const ARTIFACTS: Record<string, string> = {
  'diff.patch': 'text/plain; charset=utf-8',
  'transcript.jsonl': 'application/x-ndjson; charset=utf-8',
};

export function serve(opts: { registryDir: string; projectDir?: string; port: number; host: string }) {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    try {
      if (path === '/index.json') {
        const body = JSON.stringify(await buildIndex(opts.registryDir, opts.projectDir));
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(body);
        return;
      }
      // Local run artifacts: /runs/<runId>/<file>
      const m = path.match(/^\/runs\/([\w.-]+)\/([\w.-]+)$/);
      if (m && opts.projectDir && ARTIFACTS[m[2]!]) {
        const file = join(opts.projectDir, '.crowdbench', 'local', 'runs', m[1]!, m[2]!);
        if (existsSync(file)) {
          res.writeHead(200, { 'content-type': ARTIFACTS[m[2]!]!, 'cache-control': 'no-store' }).end(await readFile(file));
          return;
        }
      }
      const file = STATIC[path];
      if (!file) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': file[1], 'cache-control': 'no-store' }).end(await readFile(file[0]));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain' }).end(String(err));
    }
  });
  server.listen(opts.port, opts.host);
  return server;
}
