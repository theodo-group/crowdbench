import { describe, expect, it } from 'vitest';
import { renderTemplate, sh } from '../src/util.js';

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
});
