import { describe, expect, it } from 'vitest';
import { heartbeat, mapStatus, StreamParser } from '../src/harness/claude-code.js';

describe('StreamParser', () => {
  it('reads usage and cost from the result event', () => {
    const p = new StreamParser();
    p.push(JSON.stringify({ type: 'system', subtype: 'init' }));
    p.push(JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 5, output_tokens: 1 } } }));
    p.push(
      JSON.stringify({
        type: 'result', subtype: 'success', total_cost_usd: 0.12, num_turns: 4, duration_ms: 9000,
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 },
      }),
    );
    expect(p.usage()).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheCreationTokens: 40, costUsd: 0.12 });
    expect(p.turns()).toBe(4);
  });

  it('falls back to deduplicated assistant usage when killed', () => {
    const p = new StreamParser();
    const msg = (id: string, out: number) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 10, output_tokens: out } } });
    p.push(msg('m1', 1));
    p.push(msg('m1', 3)); // same message, later block
    p.push(msg('m2', 2));
    p.push('not json');
    expect(p.usage()).toMatchObject({ inputTokens: 20, outputTokens: 5, costUsd: null });
    expect(p.turns()).toBe(2);
  });
});

it('records tool calls and invoked skills', () => {
  const p = new StreamParser();
  const tool = (id: string, name: string, input: object) =>
    JSON.stringify({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] } });
  p.push(tool('t1', 'Skill', { skill: 'js-conventions' }));
  p.push(tool('t1', 'Skill', { skill: 'js-conventions' })); // duplicate event
  p.push(tool('t2', 'Read', { file_path: '/w/.claude/skills/other/SKILL.md' }));
  p.push(tool('t3', 'Read', { file_path: '/w/src/a.js' }));
  expect(p.toolCalls()).toBe(3);
  expect(p.skillsInvoked()).toEqual(['js-conventions', 'other']);
});

describe('mapStatus', () => {
  const r = (subtype: string) => ({ type: 'result' as const, subtype });
  it('maps result subtypes', () => {
    expect(mapStatus(r('success'), false)).toBe('completed');
    expect(mapStatus(r('error_max_turns'), false)).toBe('completed');
    expect(mapStatus(r('error_max_budget_usd'), false)).toBe('budget_exceeded');
    expect(mapStatus(r('error_during_execution'), false)).toBe('harness_error');
    expect(mapStatus(undefined, false)).toBe('harness_error');
    expect(mapStatus(r('success'), true)).toBe('timeout');
    expect(mapStatus({ ...r('success'), is_error: true }, false)).toBe('harness_error');
    expect(mapStatus({ ...r('error_max_turns'), is_error: true }, false)).toBe('completed');
  });
});

it('formats a heartbeat line from the stream so far', () => {
  const p = new StreamParser();
  expect(heartbeat(p, 5)).toBe('agent 5s · 0 turns · 0 tool calls · 0 out tokens');
  p.push(
    JSON.stringify({
      type: 'assistant',
      message: { id: 'm1', usage: { output_tokens: 12345 }, content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
    }),
  );
  expect(heartbeat(p, 150)).toBe('agent 2m30s · 1 turns · 1 tool calls · 12.3k out tokens · last: Bash');
});
