import { describe, expect, it } from 'vitest';
import { judgePrompt, parseVerdict, withCaseCriteria, type EvalContext } from '../src/evaluators/index.js';
import { Evaluator, JudgeEvaluator } from '../src/schema.js';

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

describe('case criteria', () => {
  const command = Evaluator.parse({ type: 'command' });

  it("are judged after the eval's, by its first judge with criteria, marked as the case's", () => {
    const [cmd, j] = withCaseCriteria([command, judge, judge], [{ name: 'HTMX shell', weight: 2 }]);
    expect(cmd).toBe(command);
    const criteria = (j as typeof judge).criteria!;
    expect(criteria.map((c) => c.name)).toEqual(['Has JSDoc', 'Matches style', 'HTMX shell']);
    const r = parseVerdict(j as typeof judge, { criteria: [1, 2, 3].map((id) => ({ id, passed: id !== 3, reason: '' })) });
    expect(r.criteria![2]).toEqual({ name: 'HTMX shell', weight: 2, passed: false, reason: '', fromCase: true });
    expect(r.criteria![0]!.fromCase).toBeUndefined();
    expect(r.score).toBe(4 / 6);
  });

  it('leave evaluators alone when there are none', () => {
    const evs = [command, judge];
    expect(withCaseCriteria(evs, undefined)).toBe(evs);
  });
});
