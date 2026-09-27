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
    expect(fsPolicy(['/tmp/evalnet/run'], opts, '/home/me')).toEqual({
      denyRead: ['/home/me', '/home/me/project', '/home/me/registry'],
      allowRead: ['/tmp/evalnet/run', '/home/me/.nvm/versions/node/v22'],
      allowWrite: ['/tmp/evalnet/run'],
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
  it('replaces host paths and the sandbox flag in the forwarded args', () => {
    expect(containerArgs(['run', '--case', 'x', '--registry', '/h/reg', '--project=/h/p', '--sandbox', 'docker'])).toEqual([
      'run', '--case', 'x', '--sandbox', 'docker',
    ]);
  });

  it('mounts the project read-only and the registry read-write', () => {
    const args = dockerRunArgs({ projectDir: '/h/p', registryDir: '/h/reg', argv: ['check', '--all'], tty: false });
    expect(args).toEqual(expect.arrayContaining(['/h/p:/project:ro', '/h/p/.evalnet/local:/project/.evalnet/local', '/h/reg:/registry']));
    expect(args.slice(-4)).toEqual(['check', '--all', '--sandbox', 'docker']);
    expect(args).not.toContain('-t');
  });
});
