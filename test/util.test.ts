import { describe, expect, it } from 'vitest';
import { exec, renderTemplate, sh } from '../src/util.js';

describe('renderTemplate', () => {
  it('replaces variables', () => {
    expect(renderTemplate('add {{ fn }} to {{file}}', { fn: 'slugify', file: 'a.js' })).toBe('add slugify to a.js');
  });
  it('throws on missing variables', () => {
    expect(() => renderTemplate('{{missing}}', {})).toThrow(/missing/);
  });
});

describe('sh', () => {
  it('kills the process tree on timeout', async () => {
    const r = await sh('sleep 30 & sleep 30; wait', { timeoutSec: 0.5 });
    expect(r.timedOut).toBe(true);
    expect(r.durationSec).toBeLessThan(10);
  });

  it('survives a child that exits without reading its input', async () => {
    // Writing to a closed stdin raises EPIPE; unhandled, it crashes the whole CLI.
    for (let i = 0; i < 20; i++) {
      const r = await exec('true', [], { input: 'x'.repeat(1_000_000) });
      expect(r.code).toBe(0);
    }
  });
});
