import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { exec, type ExecOptions, type ExecResult, findOnPath } from './util.js';

/**
 * How untrusted processes (the agent, the eval's command evaluators, the judge) are confined:
 * - os:     OS-level sandbox (Seatbelt on macOS, bubblewrap on Linux) via @anthropic-ai/sandbox-runtime
 * - docker: each process runs in its own CrowdBench container that sees only the trial dir
 * - none:   processes run as the contributor, with their files and network
 */
export const SANDBOX_MODES = ['os', 'docker', 'none'] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

export interface Sandbox {
  mode: SandboxMode;
  /** Where trial directories go, when the default temp dir is not visible to the sandbox (docker). */
  workRoot?: string;
  /** Runs the case's setup commands in `dirs`, with the network but without credentials. Default: as the contributor. */
  setup?(dirs: string[]): Exec;
  /** Runs a tool in the sandbox's own environment, with no trial dir (version probes). Default: as the contributor. */
  probe?: Exec;
  /** An exec whose processes may only read and write `dirs` (plus toolchains). The first dir also hosts TMPDIR. */
  confine(dirs: string[]): Exec;
  close(): Promise<void>;
}

/** No confinement. */
export const unconfined = (mode: SandboxMode = 'none'): Sandbox => ({ mode, confine: () => exec, close: async () => {} });

/** Only the Anthropic API: the harness and the judge need nothing else. */
export const API_DOMAINS = ['api.anthropic.com'];

export interface OsSandboxOptions {
  /** Never readable, even if under an allowed path: the project (reference solutions, hidden files), the registry. */
  privateDirs: string[];
  /** Extra domains (package registries the agent's tests need), from the project config. */
  allowedDomains: string[];
  /** Toolchains confined processes must read (node, claude, the project's runtimes). */
  readPaths: string[];
  /** Commands that must run confined (e.g. `claude --version`), checked once before any trial. */
  probes?: string[][];
}

export interface FsPolicy {
  denyRead: string[];
  allowRead: string[];
  allowWrite: string[];
  denyWrite: string[];
}

const within = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

/** The contributor's home is unreadable (keys, credentials, other repos); the trial dirs and toolchains are re-allowed. */
export function fsPolicy(dirs: string[], opts: OsSandboxOptions, home = homedir()): FsPolicy {
  // A toolchain path inside the project (e.g. node_modules/.bin on PATH) would reopen it.
  const readPaths = opts.readPaths.filter((p) => !opts.privateDirs.some((d) => within(p, d)));
  return {
    denyRead: [home, ...opts.privateDirs],
    allowRead: [...dirs, ...readPaths],
    allowWrite: dirs,
    denyWrite: [],
  };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export async function createOsSandbox(opts: OsSandboxOptions): Promise<Sandbox> {
  const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');
  if (!SandboxManager.isSupportedPlatform()) {
    throw new Error(`--sandbox os is not supported on ${process.platform}: use --sandbox docker`);
  }
  const deps = await SandboxManager.checkDependenciesAsync();
  if (deps.errors.length) {
    throw new Error(`--sandbox os is missing dependencies:\n  ${deps.errors.join('\n  ')}`);
  }
  const allowedDomains = [...new Set([...API_DOMAINS, ...opts.allowedDomains])];
  await SandboxManager.initialize({
    network: { allowedDomains, deniedDomains: [] },
    filesystem: fsPolicy([], opts),
  });
  const sandbox: Sandbox = {
    mode: 'os',
    confine(dirs) {
      const filesystem = fsPolicy(dirs, opts);
      return async (cmd, args, execOpts = {}) => {
        const tmp = join(dirs[0]!, 'tmp');
        await mkdir(tmp, { recursive: true, mode: 0o700 });
        const { argv } = await SandboxManager.wrapWithSandboxArgv([cmd, ...args].map(quote).join(' '), undefined, { filesystem });
        // Claude Code keeps its own temp dir (e.g. for Bash tool output) under /tmp unless told otherwise.
        const env = { ...(execOpts.env ?? process.env), TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp };
        return exec(argv[0]!, argv.slice(1), { ...execOpts, env });
      };
    },
    close: () => SandboxManager.reset(),
  };
  // Fail here rather than as a harness_error in every trial (e.g. user namespaces disabled on Linux,
  // or a `claude` on PATH that is a wrapper needing files under $HOME).
  const probeDir = await mkdtemp(join(tmpdir(), 'crowdbench-probe-'));
  try {
    const dir = await realpath(probeDir);
    for (const [cmd, ...args] of [['true'], ...(opts.probes ?? [])]) {
      // Like trials: in the trial dir, with its own HOME (the project and the contributor's home are unreadable).
      const r = await sandbox.confine([dir])(cmd!, args, { cwd: dir, timeoutSec: 60, env: { ...process.env, HOME: dir } });
      if (r.code !== 0) {
        await sandbox.close();
        const what = cmd === 'true' ? 'start a sandboxed process' : `run \`${[cmd, ...args].join(' ')}\``;
        throw new Error(`--sandbox os cannot ${what}: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
      }
    }
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
  return sandbox;
}

/**
 * What confined processes must read to run at all: node's install prefix, the harness
 * binary's install dir (both often under $HOME: nvm, ~/.local), and PATH entries under $HOME.
 */
export async function toolchainPaths(bins: string[], home = homedir()): Promise<string[]> {
  const paths = new Set<string>();
  const add = async (p: string) => paths.add(await realpath(p).catch(() => p));
  await add(dirname(dirname(process.execPath)));
  for (const bin of bins) {
    const found = isAbsolute(bin) ? bin : findOnPath(bin);
    if (found) {
      await add(dirname(found));
      await add(dirname(await realpath(found).catch(() => found)));
    }
  }
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (entry.startsWith(home + sep)) await add(entry);
  }
  return [...paths];
}

const DESCRIPTIONS: Record<SandboxMode, string> = {
  os: 'OS sandbox (Seatbelt / bubblewrap): only the API is reachable, your home is unreadable',
  docker: 'each command in its own CrowdBench container that sees only the trial dir (needs Docker and the image)',
  none: 'no sandbox: the agent and the eval\'s commands run as you, with your files and network',
};

export function parseSandboxMode(value: string): SandboxMode {
  const mode = value.trim().toLowerCase();
  if (!(SANDBOX_MODES as readonly string[]).includes(mode)) {
    throw new Error(`--sandbox must be one of ${SANDBOX_MODES.join(', ')} (got "${value}")`);
  }
  return mode as SandboxMode;
}

/** The sandbox is a conscious choice: from the flag, or asked every time. Never defaulted. */
export async function chooseSandbox(flag: string | undefined): Promise<SandboxMode> {
  if (flag !== undefined) return parseSandboxMode(flag);
  if (!process.stdin.isTTY) {
    throw new Error(`choose how trials are sandboxed: --sandbox ${SANDBOX_MODES.join('|')}`);
  }
  console.error('How should the agent and the eval\'s commands be sandboxed? (--sandbox skips this question)');
  for (const mode of SANDBOX_MODES) console.error(`  ${mode.padEnd(7)} ${DESCRIPTIONS[mode]}`);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    for (;;) {
      const answer = await rl.question(`sandbox [${SANDBOX_MODES.join('/')}]: `);
      try {
        return parseSandboxMode(answer);
      } catch {
        /* ask again */
      }
    }
  } finally {
    rl.close();
  }
}
