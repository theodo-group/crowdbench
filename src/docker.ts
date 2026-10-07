import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { Exec, Sandbox } from './sandbox.js';
import { exec } from './util.js';

/** Set in the CrowdBench image (the dashboard runs there): there is no Docker inside. */
export const IN_CONTAINER = process.env.CROWDBENCH_IN_CONTAINER === '1';

export const DEFAULT_IMAGE = 'crowdbench:latest';

/** What a confined process may be given from its environment: credentials and agent settings, nothing else of the host's. */
const FORWARDED = /^(ANTHROPIC_|CLAUDE_|DISABLE_AUTOUPDATER$)/;

/** Passed by value: they are paths, not secrets, and the docker client needs its own HOME. */
const BY_VALUE = new Set(['HOME', 'TMPDIR']);

const within = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

/** The environment inside the container for a process confined to `dirs` (the first one hosts HOME and TMPDIR). */
export function containerEnv(env: NodeJS.ProcessEnv | undefined, dirs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (value !== undefined && FORWARDED.test(name)) out[name] = value;
  }
  const home = env?.HOME;
  out.HOME = home && dirs.some((d) => within(home, d)) ? home : join(dirs[0] ?? '/tmp', dirs[0] ? 'home' : '');
  if (dirs[0]) out.TMPDIR = join(dirs[0], 'tmp');
  return out;
}

export interface DockerRun {
  image: string;
  /** Container name, so a timed-out run can be removed. */
  name: string;
  /** `uid:gid` of the contributor: files made in the trial dir stay theirs. */
  user: string;
  /** The only host directories the container sees, mounted at their host paths. */
  dirs: string[];
  cwd?: string;
  env: Record<string, string>;
  command: string;
  args: string[];
}

/** `docker run` arguments for one confined process. The image's own entrypoint is replaced by the command. */
export function dockerRunArgs(run: DockerRun): string[] {
  return [
    'run', '--rm', '-i',
    '--init', // the command is not PID 1, so signals reach it and it is reaped
    '--name', run.name,
    '--user', run.user,
    ...run.dirs.flatMap((d) => ['-v', `${d}:${d}`]),
    ...(run.cwd ? ['-w', run.cwd] : []),
    // Secrets are passed by name: their values come from the docker client's environment, not from argv.
    ...Object.entries(run.env).flatMap(([name, value]) => ['-e', BY_VALUE.has(name) ? `${name}=${value}` : name]),
    '--entrypoint', '',
    run.image,
    run.command, ...run.args,
  ];
}

export interface DockerSandboxOptions {
  /** Where trial directories are created: under the project (Colima only shares $HOME), never mounted as a whole. */
  workRoot: string;
  image?: string;
  docker?: string;
}

/**
 * Each untrusted process (setup, the agent, the eval's commands, the judge) runs in its own container that
 * mounts the trial directory and nothing else: the project, its `.crowdbench/` and its git history are not
 * there to be read. CrowdBench itself stays on the host.
 */
export async function createDockerSandbox(opts: DockerSandboxOptions): Promise<Sandbox> {
  const docker = opts.docker ?? 'docker';
  const image = opts.image ?? process.env.CROWDBENCH_IMAGE ?? DEFAULT_IMAGE;
  const user = typeof process.getuid === 'function' ? `${process.getuid()}:${process.getgid?.() ?? process.getuid()}` : '1000:1000';

  let inspected;
  try {
    inspected = await exec(docker, ['image', 'inspect', image]);
  } catch (err) {
    throw new Error(`cannot run docker (${(err as Error).message}): install Docker or Colima, or choose another --sandbox`);
  }
  if (inspected.code !== 0) {
    throw new Error(
      `docker cannot use the image ${image}: ${inspected.stderr.trim()}\n` +
        `build it from the CrowdBench repo: docker build --target runtime -t ${image} .  (and is Docker/Colima running?)`,
    );
  }

  const run = (dirs: string[]): Exec => async (command, args, o = {}) => {
    if (dirs[0]) await Promise.all(['home', 'tmp'].map((d) => mkdir(join(dirs[0]!, d), { recursive: true })));
    const env = containerEnv(o.env, dirs);
    const name = `crowdbench-${randomBytes(4).toString('hex')}`;
    const argv = dockerRunArgs({ image, name, user, dirs, cwd: o.cwd, env, command, args });
    // The client keeps the host's environment (docker context, PATH); the secrets to forward ride along.
    const clientEnv = { ...process.env, ...Object.fromEntries(Object.entries(env).filter(([k]) => !BY_VALUE.has(k))) };
    const r = await exec(docker, argv, { ...o, cwd: undefined, env: clientEnv });
    if (r.timedOut) await exec(docker, ['rm', '-f', name]).catch(() => {}); // the client was killed, not necessarily the container
    return r;
  };

  const sandbox: Sandbox = {
    mode: 'docker',
    workRoot: opts.workRoot,
    confine: (dirs) => run(dirs),
    setup: (dirs) => run(dirs), // same OS as the trial, so what `npm ci` builds is what the agent runs
    probe: run([]),
    close: async () => {},
  };

  // Fail here rather than as a harness_error in every trial (e.g. a work dir Colima does not share).
  await mkdir(opts.workRoot, { recursive: true });
  const probeDir = await realpath(await mkdtemp(join(opts.workRoot, 'probe-')));
  try {
    const r = await sandbox.confine([probeDir])('true', [], { cwd: probeDir, timeoutSec: 120 });
    if (r.code !== 0) {
      throw new Error(`--sandbox docker cannot start a container: ${(r.stderr || r.stdout).trim().slice(0, 500)}\n(on Colima, the project must be under $HOME)`);
    }
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
  return sandbox;
}
