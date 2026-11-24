import { describe, expect, it } from 'vitest';
import { editsFiles, heartbeat, mapStatus, StreamParser, mainModelOf } from '../src/harness/claude-code.js';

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
    expect(p.usage()).toEqual({
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheCreationTokens: 40, costUsd: 0.12,
      peakContextTokens: 5, contextWindow: null,
    });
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

  it('tracks the peak per-message prompt size and the main model context window', () => {
    const p = new StreamParser();
    const msg = (id: string, input: number, read: number, created: number) =>
      JSON.stringify({
        type: 'assistant',
        message: { id, usage: { input_tokens: input, output_tokens: 7, cache_read_input_tokens: read, cache_creation_input_tokens: created } },
      });
    p.push(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-main' }));
    p.push(msg('m1', 10, 1000, 500)); // 1510
    p.push(msg('m2', 5, 3000, 200)); // 3205
    p.push(msg('m3', 20, 2000, 0)); // 2020
    // Killed run: peak is known, context window isn't.
    expect(p.usage()).toMatchObject({ peakContextTokens: 3205, contextWindow: null, costUsd: null });
    p.push(
      JSON.stringify({
        type: 'result', subtype: 'success', total_cost_usd: 0.5, num_turns: 3,
        usage: { input_tokens: 35, output_tokens: 21 },
        modelUsage: {
          'claude-small': { contextWindow: 1000000, maxOutputTokens: 8192 },
          'claude-main': { contextWindow: 200000, maxOutputTokens: 32000 },
        },
      }),
    );
    expect(p.usage()).toMatchObject({ inputTokens: 35, peakContextTokens: 3205, contextWindow: 200000, costUsd: 0.5 });
  });

  it('takes the largest context window when the main model is unknown', () => {
    const p = new StreamParser();
    p.push(
      JSON.stringify({
        type: 'result', subtype: 'success',
        modelUsage: { a: { contextWindow: 200000 }, b: { contextWindow: 1000000 }, c: {} },
      }),
    );
    expect(p.usage()).toMatchObject({ peakContextTokens: null, contextWindow: 1000000 });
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

it('measures the exploration up to the first file edit', () => {
  const p = new StreamParser();
  const call = (id: string, input: number, cached: number, tools: [string, string][]) =>
    JSON.stringify({
      type: 'assistant',
      message: {
        id,
        usage: { input_tokens: input, cache_read_input_tokens: cached, output_tokens: 5 },
        content: tools.map(([tid, name]) => ({ type: 'tool_use', id: tid, name, input: {} })),
      },
    });
  expect(p.exploration()).toBeNull();
  p.push(call('m1', 100, 0, [['t1', 'Grep']]));
  p.push(call('m1', 100, 0, [['t2', 'Read']])); // same message, next block: counted once
  p.push(call('m2', 50, 1000, [['t3', 'Bash']]));
  p.push(call('m3', 20, 2000, [['t4', 'Edit']]));
  p.push(call('m4', 10, 3000, [['t5', 'Write']]));
  expect(p.exploration()).toEqual({ calls: 3, toolCalls: 3, promptTokens: 100 + 1050 + 2020, contextTokens: 2020 });
});

it('tells shell commands that write files from those that only read', () => {
  const bash = (command: string) => editsFiles('Bash', { command });
  for (const writes of [
    'echo x > src/a.ts',
    "cat >> notes.md <<'EOF'\nx\nEOF",
    "sed -i '' 's/a/b/' src/a.ts",
    'perl -pi -e s/a/b/ x.js',
    'npm test | tee out.log',
    "python3 - <<'EOF'\np='src/a.ts'; s=open(p).read(); open(p,'w').write(s)\nEOF",
    "python3 -c \"import pathlib; pathlib.Path('a.ts').write_text('x')\"",
    'git apply fix.patch',
  ]) expect(bash(writes), writes).toBe(true);
  for (const reads of [
    'grep -rn "isOpen" src 2>&1 | head',
    'bun test >/dev/null 2>&1',
    'sed -n 1,40p src/a.ts',
    "python3 - <<'EOF'\nif a > b: print(a)\nEOF",
    '[ $rc -gt 0 ] && echo no',
    'cat src/a.ts',
  ]) expect(bash(reads), reads).toBe(false);
  expect(editsFiles('Edit', {})).toBe(true);
  expect(editsFiles('Read', { file_path: 'a' })).toBe(false);
});

it('ends the exploration at a shell command that writes a file', () => {
  const p = new StreamParser();
  const call = (id: string, name: string, input: object) =>
    JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 10 }, content: [{ type: 'tool_use', id: `t-${id}`, name, input }] } });
  p.push(call('m1', 'Bash', { command: 'grep -rn isOpen src' }));
  p.push(call('m2', 'Bash', { command: "sed -i '' 's/a/b/' src/a.ts" }));
  p.push(call('m3', 'Edit', {}));
  expect(p.exploration()).toMatchObject({ calls: 2, toolCalls: 1 });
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

describe('mainModelOf', () => {
  it('keeps a full model id that was asked for', () => {
    expect(mainModelOf({ 'claude-sonnet-5-5': { outputTokens: 1 }, 'claude-haiku-5-5': { outputTokens: 99 } }, 'claude-sonnet-5-5'))
      .toBe('claude-sonnet-5-5');
  });
  it('resolves an alias to the model that produced the most output', () => {
    expect(mainModelOf({ 'claude-haiku-5-5': { outputTokens: 40 }, 'claude-sonnet-5-5': { outputTokens: 900 } }, 'sonnet'))
      .toBe('claude-sonnet-5-5');
  });
  it('is null without model usage', () => expect(mainModelOf(undefined, 'sonnet')).toBeNull());
});
