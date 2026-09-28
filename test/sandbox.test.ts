import { describe, expect, it } from 'vitest';
import { containerArgs, dockerRunArgs } from '../src/docker.js';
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

describe('docker mode', () => {
  it('forwards the resolved paths instead of the given ones', () => {
    expect(containerArgs(['run', '--case', 'x', '--registry', '../reg', '--project=.', '--sandbox', 'docker'], '/h/p', '/h/reg')).toEqual([
      'run', '--case', 'x', '--project', '/h/p', '--registry', '/h/reg', '--sandbox', 'docker',
    ]);
  });

  it('mounts the project read-only and the registry read-write, at their host paths', () => {
    const args = dockerRunArgs({ projectDir: '/h/p', registryDir: '/h/reg', argv: ['check', '--all'], tty: false });
    expect(args).toEqual(expect.arrayContaining(['/h/p:/h/p:ro', '/h/p/.crowdbench/local:/h/p/.crowdbench/local', '/h/reg:/h/reg']));
    expect(args.slice(-8)).toEqual(['check', '--all', '--project', '/h/p', '--registry', '/h/reg', '--sandbox', 'docker']);
    expect(args).not.toContain('-t');
  });
});
