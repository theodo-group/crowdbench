import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { delimiter, join, relative } from 'node:path';

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationSec: number;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutSec?: number;
  input?: string;
  /** Called with each complete stdout line (for streaming parsers). */
  onLine?: (line: string) => void;
}

/** Runs a process without a shell. Never rejects on non-zero exit. */
export function exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true, // own process group, so a timeout kills the whole tree
    });
    let stdout = '';
    let stderr = '';
    let pending = '';
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const killTree = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        /* already gone */
      }
    };
    if (opts.timeoutSec) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree('SIGTERM');
        setTimeout(() => killTree('SIGKILL'), 5000).unref();
      }, opts.timeoutSec * 1000);
    }

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      if (opts.onLine) {
        pending += text;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) opts.onLine(line);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (opts.onLine && pending) opts.onLine(pending);
      resolve({ code, stdout, stderr, timedOut, durationSec: (Date.now() - started) / 1000 });
    });
    // A child may exit without reading its input: EPIPE is expected, not fatal.
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') reject(err);
    });
    child.stdin.end(opts.input ?? '');
  });
}

/** Absolute path of an executable found on PATH, if any. */
export function findOnPath(bin: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(dir, bin);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

/** Runs a shell command line. */
export function sh(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
  return exec('bash', ['-c', command], opts);
}

/** Like sh, but throws with stderr on failure. */
export async function shOk(command: string, opts: ExecOptions = {}): Promise<string> {
  const r = await sh(command, opts);
  if (r.code !== 0) throw new Error(`\`${command}\` failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout;
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export const shortHash = (data: string | Buffer) => sha256(data).slice(0, 12);

/** Content hash of a directory: sorted relative paths + file contents. */
export async function hashDir(dir: string): Promise<string> {
  const h = createHash('sha256');
  const walk = async (d: string): Promise<string[]> => {
    const entries = await readdir(d, { withFileTypes: true });
    const out: string[] = [];
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) out.push(...(await walk(p)));
      else if (e.isFile()) out.push(p);
    }
    return out;
  };
  const files = (await walk(dir)).sort();
  for (const f of files) {
    h.update(relative(dir, f)).update('\0').update(await readFile(f)).update('\0');
  }
  return h.digest('hex').slice(0, 12);
}

/** Replaces {{name}} placeholders; throws on unknown names. */
export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (_, name: string) => {
    const value = vars[name];
    if (value === undefined) throw new Error(`missing template variable "${name}"`);
    return value;
  });
}

export function newRunId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
  return `${ts}-${Math.random().toString(16).slice(2, 6)}`;
}

/** Keeps the end of `text`: where a failing command's output says what failed. */
export function truncateStart(text: string, max: number): string {
  return text.length <= max ? text : `[… ${text.length - max} chars truncated]\n${text.slice(-max)}`;
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… [truncated ${text.length - max} chars]`;
}
