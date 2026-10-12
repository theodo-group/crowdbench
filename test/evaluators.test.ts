import { describe, expect, it } from 'vitest';
import { judgePrompt, parseVerdict, type EvalContext } from '../src/evaluators/index.js';
import { JudgeEvaluator } from '../src/schema.js';

const judge = JudgeEvaluator.parse({
  type: 'llm-judge',
  criteria: [{ name: 'Has JSDoc', description: 'Documents params.' }, { name: 'Matches style', weight: 3 }],
});
const ctx = { task: 'Add slugify', diff: '+x', vars: {} } as unknown as EvalContext;

describe('llm-judge with criteria', () => {
  it('lists the numbered criteria in the prompt', () => {
    const prompt = judgePrompt(judge, ctx);
    expect(prompt).toContain('1. **Has JSDoc**: Documents params.');
    expect(prompt).toContain('2. **Matches style**');
    expect(prompt).not.toContain('Grading rubric');
  });

  it('scores the weighted share of criteria met and keeps each verdict', () => {
    const r = parseVerdict(judge, {
      criteria: [
        { id: 2, passed: true, reason: 'consistent' },
        { id: 1, passed: false, reason: 'no JSDoc' },
      ],
    });
    expect(r.score).toBe(0.75);
    expect(r.reason).toBe('1 of 2 criteria met; not met: Has JSDoc');
    expect(r.criteria).toEqual([
      { name: 'Has JSDoc', weight: 1, passed: false, reason: 'no JSDoc' },
      { name: 'Matches style', weight: 3, passed: true, reason: 'consistent' },
    ]);
  });

  it('fails when a criterion has no verdict', () => {
    expect(() => parseVerdict(judge, { criteria: [{ id: 1, passed: true, reason: '' }] })).toThrow(/criterion 2 \(Matches style\)/);
  });

  it('keeps the free-form rubric', () => {
    const rubric = JudgeEvaluator.parse({ type: 'llm-judge', rubric: 'Be good.' });
    expect(judgePrompt(rubric, ctx)).toContain('## Grading rubric\n\nBe good.');
    expect(parseVerdict(rubric, { score: 1.4, reason: 'ok' })).toEqual({ score: 1, reason: 'ok' });
    expect(() => parseVerdict(rubric, {})).toThrow('judge returned no score');
  });
});
