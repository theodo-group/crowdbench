import { describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { containerEnv, createDockerSandbox, dockerRunArgs } from '../src/docker.js';
import { chooseSandbox, fsPolicy, parseSandboxMode } from '../src/sandbox.js';

describe('fsPolicy', () => {
  const opts = {
    privateDirs: ['/home/me/project', '/home/me/registry'],
    allowedDomains: [],
    readPaths: ['/home/me/.nvm/versions/node/v22', '/home/me/project/node_modules/.bin'],
  };

  it('hides home and the private dirs, reopens the trial dir and toolchains', () => {
    expect(fsPolicy(['/tmp/crowdbench/run'], opts, '/home/me')).toEqual({
      denyRead: ['/home/me', '/home/me/project', '/home/me/registry'],
      allowRead: ['/tmp/crowdbench/run', '/home/me/.nvm/versions/node/v22'],
      allowWrite: ['/tmp/crowdbench/run'],
      denyWrite: [],
    });
  });

  it('never reopens a path inside a private dir', () => {
    expect(fsPolicy([], opts, '/home/me').allowRead).not.toContain('/home/me/project/node_modules/.bin');
  });
});

describe('sandbox choice', () => {
  it('parses the flag', () => {
    expect(parseSandboxMode('OS')).toBe('os');
    expect(() => parseSandboxMode('yes')).toThrow(/must be one of os, docker, none/);
  });

  it('refuses to default when there is no terminal to ask', async () => {
    // vitest's stdin is not a TTY
    await expect(chooseSandbox(undefined)).rejects.toThrow(/--sandbox os\|docker\|none/);
    await expect(chooseSandbox('none')).resolves.toBe('none');
  });
});

describe('docker sandbox', () => {
  const run = { image: 'crowdbench:latest', name: 'cb-1', user: '501:20', dirs: ['/h/p/.crowdbench/local/work/r1'], cwd: '/h/p/.crowdbench/local/work/r1/work' };

  it('mounts only the trial dir, at its host path, and never the project', () => {
    const args = dockerRunArgs({ ...run, env: {}, command: 'claude', args: ['-p', 'x'] });
    const mounts = args.flatMap((a, i) => (args[i - 1] === '-v' ? [a] : []));
    expect(mounts).toEqual(['/h/p/.crowdbench/local/work/r1:/h/p/.crowdbench/local/work/r1']);
    expect(args).toEqual(expect.arrayContaining(['--rm', '--init', '--user', '501:20', '-w', run.cwd]));
  });

  it('runs the command instead of the image entrypoint', () => {
    const args = dockerRunArgs({ ...run, env: {}, command: 'bash', args: ['-c', 'npm test'] });
    expect(args.slice(args.indexOf('--entrypoint'))).toEqual(['--entrypoint', '', 'crowdbench:latest', 'bash', '-c', 'npm test']);
  });

  it('passes secrets by name (not on the command line) and HOME/TMPDIR by value', () => {
    const args = dockerRunArgs({ ...run, env: { ANTHROPIC_API_KEY: 'sk-secret', HOME: '/h/p/.crowdbench/local/work/r1/home' }, command: 'claude', args: [] });
    expect(args).toContain('ANTHROPIC_API_KEY');
    expect(args).toContain('HOME=/h/p/.crowdbench/local/work/r1/home');
    expect(args.join(' ')).not.toContain('sk-secret');
  });

  it('forwards credentials and agent settings, but not the host environment', () => {
    const env = containerEnv(
      { PATH: '/opt/homebrew/bin', HOME: '/Users/me', AWS_SECRET_ACCESS_KEY: 'x', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', DISABLE_AUTOUPDATER: '1' },
      ['/h/work/r1'],
    );
    expect(env).toEqual({
      ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', DISABLE_AUTOUPDATER: '1',
      HOME: '/h/work/r1/home', // the host home is not in the container
      TMPDIR: '/h/work/r1/tmp',
    });
  });

  it("keeps the trial's own HOME", () => {
    expect(containerEnv({ HOME: '/h/work/r1/home' }, ['/h/work/r1']).HOME).toBe('/h/work/r1/home');
  });

  it('gives no credentials to commands run with an empty environment (setup)', () => {
    expect(Object.keys(containerEnv({}, ['/h/work/r1'])).sort()).toEqual(['HOME', 'TMPDIR']);
  });

  it('runs processes through docker, and checks the image and the mount first', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crowdbench-fakedocker-'));
    const log = join(dir, 'calls.log');
    const fake = join(dir, 'docker');
    // image inspect succeeds; `run` echoes its arguments, one per line
    await writeFile(fake, `#!/bin/sh\necho "$@" >> ${log}\nif [ "$1" = run ]; then printf '%s\\n' "$@"; fi\n`);
    await chmod(fake, 0o755);
    const sandbox = await createDockerSandbox({ docker: fake, image: 'img:1', workRoot: join(dir, 'work') });
    expect(sandbox.mode).toBe('docker');
    expect(sandbox.workRoot).toBe(join(dir, 'work'));

    const trial = join(dir, 'work', 'r1');
    const r = await sandbox.confine([trial])('bash', ['-c', 'echo hi'], { cwd: join(trial, 'work') });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`${trial}:${trial}`);
    expect(r.stdout).toContain('img:1\nbash\n-c\necho hi');
    const calls = (await readFile(log, 'utf8')).split('\n');
    expect(calls[0]).toBe('image inspect img:1');
    expect(calls.some((c) => c.startsWith('run '))).toBe(true); // the mount probe
  });

  it('explains how to build the image when it is missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crowdbench-fakedocker-'));
    const fake = join(dir, 'docker');
    await writeFile(fake, '#!/bin/sh\necho "Error: No such image" >&2\nexit 1\n');
    await chmod(fake, 0o755);
    await expect(createDockerSandbox({ docker: fake, image: 'img:1', workRoot: join(dir, 'work') })).rejects.toThrow(/docker build --target runtime -t img:1/);
  });
});
