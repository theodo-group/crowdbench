import { describe, expect, it } from 'vitest';
import { CaseDef, EvalDef, ProjectConfig } from '../src/schema.js';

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

describe('CaseDef.endState', () => {
  const base = { id: 'c', eval: 'e', initialState: 'abc' };

  it('takes a reference commit and an expectation', () => {
    expect(CaseDef.parse({ ...base, endState: { ref: 'def', expected: 'x' } }).endState).toEqual({ ref: 'def', expected: 'x' });
  });

  it('points hiddenFiles users to .crowdbench/checks', () => {
    const r = CaseDef.safeParse({ ...base, endState: { ref: 'def', hiddenFiles: ['t.js'] } });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toMatch(/\.crowdbench\/checks\/<case id>\//);
  });
});

describe('EvalDef llm-judge', () => {
  const def = (judge: object) =>
    EvalDef.safeParse({ id: 'e', version: 1, status: 'open', title: 't', prompt: 'p', candidates: ['c'], evaluators: [{ type: 'llm-judge', ...judge }] });

  it('takes either a rubric or a list of criteria', () => {
    expect(def({ rubric: 'r' }).success).toBe(true);
    expect(def({ criteria: [{ name: 'a' }, { name: 'b', description: 'd', weight: 2 }] }).success).toBe(true);
    expect(def({}).success).toBe(false);
    expect(def({ rubric: 'r', criteria: [{ name: 'a' }] }).success).toBe(false);
    expect(def({ criteria: [] }).success).toBe(false);
  });

  it('rejects duplicate criterion names', () => {
    const r = def({ criteria: [{ name: 'a' }, { name: 'a' }] });
    expect(JSON.stringify(r.error?.issues)).toMatch(/duplicate criterion name: a/);
  });
});
