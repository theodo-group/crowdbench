import type { ResolvedSkill } from '../registry.js';
import type { Exec } from '../sandbox.js';
import type { Candidate, Exploration, Usage } from '../schema.js';

export interface TrialContext {
  workDir: string;
  /** Fresh HOME for this trial: no user-level settings, skills or memory leak in. */
  homeDir: string;
  transcriptPath: string;
  /** Runs the agent, confined by the sandbox to this trial's directories. */
  exec: Exec;
  /** Progress messages for the operator (e.g. a heartbeat during long agent runs). */
  log?: (msg: string) => void;
}

export interface AgentInput {
  prompt: string;
  candidate: Candidate;
  timeoutSec: number;
  maxCostUsd?: number;
}

export interface AgentOutput {
  status: 'completed' | 'timeout' | 'budget_exceeded' | 'harness_error';
  usage: Usage;
  turns: number | null;
  toolCalls: number | null;
  /** Up to the first file edit; null when there was none. */
  exploration: Exploration | null;
  /** Skills the agent actually loaded (not just had available). */
  skillsInvoked: string[];
  /** Model the harness actually ran (the candidate's `model` may be an alias); null when unknown. */
  modelId: string | null;
  durationSec: number;
  error?: string;
}

export interface HarnessAdapter {
  name: string;
  /** Version of the harness as `exec` (the sandbox's environment) runs it. */
  version(exec?: Exec): Promise<string>;
  installSkills(skills: ResolvedSkill[], ctx: TrialContext): Promise<void>;
  run(input: AgentInput, ctx: TrialContext): Promise<AgentOutput>;
}

export const emptyUsage = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  costUsd: null,
  peakContextTokens: null,
  contextWindow: null,
});

const maxOrNull = (a: number | null | undefined, b: number | null | undefined): number | null =>
  a == null ? (b ?? null) : b == null ? a : Math.max(a, b);

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
    costUsd: a.costUsd === null && b.costUsd === null ? null : (a.costUsd ?? 0) + (b.costUsd ?? 0),
    peakContextTokens: maxOrNull(a.peakContextTokens, b.peakContextTokens),
    contextWindow: maxOrNull(a.contextWindow, b.contextWindow),
  };
}
