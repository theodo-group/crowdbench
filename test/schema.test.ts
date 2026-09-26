import { describe, expect, it } from 'vitest';
import { ProjectConfig } from '../src/schema.js';

describe('ProjectConfig.contributor', () => {
  const ok = (contributor: string) => ProjectConfig.safeParse({ contributor }).success;

  it('accepts a kebab-case name or a lowercase GitHub owner/repo', () => {
    expect(ok('acme-billing')).toBe(true);
    expect(ok('marekkalnik/marekai')).toBe(true);
    expect(ok('theodo-group/eval-net.js')).toBe(true);
  });

  it('rejects upper case, extra slashes and empty parts', () => {
    expect(ok('marekkalnik/MarekAI')).toBe(false);
    expect(ok('a/b/c')).toBe(false);
    expect(ok('owner/')).toBe(false);
    expect(ok('/repo')).toBe(false);
  });
});
