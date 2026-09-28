import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** Set in the CrowdBench image: the CLI is already inside the container. */
export const IN_CONTAINER = process.env.CROWDBENCH_IN_CONTAINER === '1';

const PATH_FLAGS = ['--registry', '--project', '--sandbox'];

/** CLI args for the containerized CLI: the resolved project and registry replace whatever paths were given. */
export function containerArgs(argv: string[], projectDir: string, registryDir: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (PATH_FLAGS.includes(arg)) i++; // drop the flag and its value
    else if (!PATH_FLAGS.some((f) => arg.startsWith(`${f}=`))) out.push(arg);
  }
  return [...out, '--project', projectDir, '--registry', registryDir, '--sandbox', 'docker'];
}

export function dockerRunArgs(opts: { projectDir: string; registryDir: string; argv: string[]; tty: boolean }): string[] {
  const image = process.env.CROWDBENCH_IMAGE ?? 'crowdbench:latest';
  const local = join(opts.projectDir, '.crowdbench', 'local');
  return [
    'run', '--rm', '-i',
    '--init', // node is not PID 1, so Ctrl+C reaches it
    ...(opts.tty ? ['-t'] : []),
    // Mounted at their host paths, so every path the CLI prints can be opened on the host.
    // The project is read-only (only `git archive` reads it), except local runs and checks.
    '-v', `${opts.projectDir}:${opts.projectDir}:ro`,
    '-v', `${local}:${local}`,
    '-v', `${opts.registryDir}:${opts.registryDir}`,
    '-w', opts.projectDir,
    '-e', 'ANTHROPIC_API_KEY', '-e', 'CLAUDE_CODE_OAUTH_TOKEN', '-e', 'CROWDBENCH_CONTRIBUTOR',
    image,
    ...containerArgs(opts.argv, opts.projectDir, opts.registryDir),
  ];
}

/** Runs this CLI invocation in the CrowdBench container; resolves to its exit code. */
export function runInDocker(opts: { projectDir: string; registryDir: string; argv: string[] }): Promise<number> {
  mkdirSync(join(opts.projectDir, '.crowdbench', 'local'), { recursive: true });
  const args = dockerRunArgs({ ...opts, tty: !!process.stdout.isTTY && !!process.stdin.isTTY });
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: 'inherit' });
    child.on('error', (err) =>
      reject(new Error(`cannot run docker (${err.message}): install Docker or Colima, or choose another --sandbox`)),
    );
    child.on('close', (code) => resolve(code ?? 1));
  });
}
