# eval-net — design

eval-net measures whether a change to a **skill, agent, harness or model** makes
coding agents better, using real tasks from real projects, without the eval
suite ever needing access to those projects.

The split:

- **The registry** (a GitHub repo) says *what* to measure: evals and the
  candidates to compare. It stores results and serves a dashboard.
- **Projects** say *where* to measure it: each project privately binds an eval
  to concrete commits of its own repo (a *case*), and its developers
  **voluntarily** run open evals locally and publish metrics back.

Nothing is scheduled centrally. Nothing about a project leaves the machine
except what the project allows.

```
        REGISTRY (GitHub repo)                          PROJECT (developer laptop, later CI)
 ┌─────────────────────────────────┐         ┌───────────────────────────────────────────┐
 │ evals/*.yaml       open|closed  │──pull──►│ evalnet list        open evals × my cases  │
 │ candidates/*.yaml               │         │ evalnet contribute  runs trials in sandbox │
 │ skills/<name>/<version>/        │         │   ├─ harness adapter (claude-code, …)      │
 │ results/<eval>/<run>.json  ◄────┼──push───│   ├─ evaluators (tests, llm-judge)         │
 │ dashboard (static, client-side) │         │   └─ .evalnet/cases/*.yaml (never pushed)  │
 └─────────────────────────────────┘         │ evalnet serve       local dashboard        │
                                             └───────────────────────────────────────────┘
```

## Concepts

| Concept | Lives in | Purpose |
|---|---|---|
| **Eval** | registry `evals/<id>.yaml` | A portable task: prompt template, evaluators, candidates to compare, status. |
| **Candidate** | registry `candidates/<id>.yaml` | What is being measured: harness + model + skills. The thing you swap. |
| **Skill** | registry `skills/<name>/<version>/` | A versioned skill directory referenced by candidates. |
| **Case** | project `.evalnet/cases/<id>.yaml` | Binds an eval to this repo: initial commit, expected end state, vars. Private. |
| **Trial** | — | One execution of (case × candidate). Produces one result. |
| **Result** | registry `results/<eval>/<run>.json` | Metrics of one trial. Append-only. |

### Eval

```yaml
id: add-api-endpoint            # unique, kebab-case, = file name
version: 1                      # bump when prompt/evaluators change; results are keyed on id@version
status: open                    # open | closed — contributors only run open evals
title: Add a REST endpoint following project conventions
prompt: |
  Add a {{method}} {{path}} endpoint that {{behavior}}.
  Follow the existing conventions of the codebase.
vars: [method, path, behavior]  # every case must provide these
candidates:                     # compared against each other
  - cc-sonnet-scaffolder-v1
  - cc-sonnet-scaffolder-v2
baseline: cc-sonnet-scaffolder-v1   # reference for deltas on the dashboard
trialsPerCase: 3                # target per (case × candidate); contributors see what's missing
limits:
  timeoutSec: 1200
  maxCostUsd: 3
evaluators:
  - type: command               # deterministic
    run: "{{testCommand}}"      # vars allowed; runs in the workspace after the agent is done
    weight: 0.7
  - type: llm-judge
    model: sonnet
    rubric: |
      Does the endpoint follow the project's conventions (routing, validation, error handling)?
    weight: 0.3
passThreshold: 0.8
```

`status: closed` stops new contributions (the CLI refuses unless `--force`);
existing results stay on the dashboard.

### Candidate

```yaml
id: cc-sonnet-scaffolder-v2
harness:
  type: claude-code             # adapter name
  args: []                      # extra harness args
model: sonnet                   # passed to the harness
skills:
  - api-scaffolder@v2           # → registry skills/api-scaffolder/v2/
```

The runner computes a **candidate hash** (adapter + harness version + model +
args + skill directory contents) at run time and stores it with every result,
so an edited skill directory is never silently mixed with older results.

A skill improvement is a new version directory plus a new candidate, added to an
eval (a PR on the registry). An eval comparing `v1` vs `v2` is the unit of
"did my change help?".

### Case (the project-side baseline)

```yaml
id: invoices-endpoint           # unique within the project
eval: add-api-endpoint          # runs for any version of this eval unless pinned: add-api-endpoint@1
initialState: a1b2c3d           # commit the agent starts from
setup: ["npm ci"]               # run in the workspace before the agent (not timed as agent time)
vars:
  method: POST
  path: /invoices
  behavior: creates a draft invoice
  testCommand: npm test -- invoices
endState:
  ref: e4f5g6h                  # reference solution (optional)
  hiddenFiles:                  # copied from ref into the workspace AFTER the agent finishes
    - test/invoices.test.js
  expected: |                   # optional free-text expectation, given to the judge
    A new route in src/routes/invoices.js with input validation.
```

The case id seen by the registry is `<contributor>/<case id>` plus a **case
hash** (hash of the case file). The commits, vars and paths never leave the
machine. The contributor (`.evalnet/config.yaml`) is the project's GitHub
`owner/repo` in lower case, or any kebab-case name. Case ids never contain `/`,
so the case is whatever follows the last slash.

Rules that make a case trustworthy:

1. **No future leakage.** The workspace is created from `git archive
   <initialState>` into a fresh repo with a single commit, so there is no history, no
   remote and no refs pointing to the solution.
2. **Hidden grading.** Tests that define success are taken from `endState.ref`
   only after the agent has stopped, and they overwrite anything the agent wrote at those paths.
3. **Self-check.** `evalnet check <case>` runs the evaluators against
   `initialState` (must fail) and `endState.ref` (must pass). Only cases that
   pass the check can contribute; the result records `caseChecked: true`.

## The contributor flow (voluntary)

```
evalnet list                       # open evals, which ones I have cases for, missing trials
evalnet check invoices-endpoint    # once per case
evalnet contribute add-api-endpoint [--trials N] [--candidate X]
evalnet serve                      # look at results locally
git -C $REGISTRY add results && git commit && git push     # publish (MVP)
```

`list` computes coverage from the registry's `results/`: for each open eval ×
local case × candidate, `trialsPerCase − existing`. `contribute` by default fills
exactly the missing trials; `--trials` runs extra ones. There is no locking:
two contributors running the same thing just produce more samples, which is
harmless.

Contributors can always run anything ad hoc (`evalnet run --case X
--candidate Y`) with results kept locally (`.evalnet/results/`, gitignored), for
iterating on a skill before proposing it.

## Execution

### Sandbox

Every trial runs in a container (the **evalnet image**: Node, git, the
harness CLI) with:

- the project repo mounted **read-only** (only `git archive` reads from it),
- the registry mounted read-write (results are written there),
- a fresh workspace and a fresh `HOME` per trial, so user-level skills,
  settings, memory and MCP servers of the contributor never leak into a trial,
- auth from the project's own key (`ANTHROPIC_API_KEY`) — **each project pays
  for its own runs**, including the judge.

Projects whose tests need other toolchains extend the image
(`FROM evalnet` + their runtime) and point `EVALNET_IMAGE` at it.

### Trial lifecycle

```
prepare   git archive initialState → /work, git init + commit "initial"
          install candidate skills into the harness's location
setup     case.setup commands                        → setup_error on failure
agent     harness adapter runs prompt (timeout, budget) → timeout | budget_exceeded | harness_error
collect   git add -A; diff vs "initial"; usage from harness
inject    copy endState.hiddenFiles from ref
evaluate  each evaluator → score ∈ [0,1]; weighted mean  → eval_error on crash
write     result JSON, filtered by egress level
```

### Harness adapters

```ts
interface HarnessAdapter {
  name: string
  version(): Promise<string>
  installSkills(skills: ResolvedSkill[], ctx: TrialContext): Promise<void>
  run(input: AgentInput, ctx: TrialContext): Promise<AgentOutput> // status, usage, turns, transcript
}
```

- **claude-code** (MVP): `claude -p --output-format stream-json --verbose
  --model <m> --permission-mode bypassPermissions --max-budget-usd <b>
  --setting-sources project,local`. Skills are copied to
  `<work>/.claude/skills/<name>/`. Usage, cost, turns and duration are read
  from the final `result` event. The container is the permission boundary.
- Later: codex, cursor-agent, aider, custom Agent SDK agents.

Later, for harnesses that don't report usage (or to cross-check those that do),
the runner starts a **metering proxy** and points the harness's base URL to
it, which gives the same token accounting for every harness. The cost is recomputed from a
versioned price table in the registry.

### Evaluators

All evaluators return a score in `[0,1]`, plus optional `reason`. The trial score is
the weighted mean; `passed = score ≥ passThreshold`.

| Type | Behavior |
|---|---|
| `command` | Runs a shell command in the workspace. Exit 0 → 1, else 0; if the last stdout line is JSON `{"score": x}`, x is used (partial credit). |
| `llm-judge` | Runs the judge (claude-code, `-p`, JSON output) with the task, the rubric, the agent's diff and — if present — the reference diff (`initialState..endState.ref`) and `expected`. Returns `{score, reason}`. The cost is recorded separately (`evalUsage`) so it doesn't pollute the candidate's cost. |

Later: `composite` presets, `diff-similarity`, per-evaluator thresholds (a hard
gate such as "tests must pass").

## Results

One file per trial: `results/<evalId>/<runId>.json`. Because every result gets its own file,
concurrent contributors never produce merge conflicts.

```jsonc
{
  "schema": 1,
  "runId": "2026-09-27T10-12-03Z-7f3a",
  "eval": { "id": "add-api-endpoint", "version": 1, "hash": "…" },
  "candidate": { "id": "cc-sonnet-scaffolder-v2", "hash": "…", "harness": "claude-code", "harnessVersion": "2.1.283", "model": "sonnet" },
  "case": { "id": "acme-billing/invoices-endpoint", "hash": "…", "checked": true },
  "contributor": "acme-billing",
  "trial": 2,
  "status": "completed",          // completed | timeout | budget_exceeded | harness_error | setup_error | eval_error
  "score": 0.85,
  "passed": true,
  "evaluators": [ { "type": "command", "weight": 0.7, "score": 1 },
                  { "type": "llm-judge", "weight": 0.3, "score": 0.5, "reason": "…" } ],
  "usage": { "inputTokens": 41200, "outputTokens": 1800, "cacheReadTokens": 350000,
             "cacheCreationTokens": 40000, "costUsd": 1.42 },
  "evalUsage": { "costUsd": 0.08, "…": "…" },
  "time": { "setupSec": 21, "agentSec": 280, "evalSec": 25, "totalSec": 330 },
  "turns": 34,
  "startedAt": "2026-09-27T10:12:03Z",
  "egress": "metrics",
  "details": { }                  // only with egress ≥ judgment: judge reasoning, diff, transcript
}
```

**Status semantics.** `timeout` and `budget_exceeded` count as failures (score 0).
`setup_error`, `harness_error` and `eval_error` come from the infrastructure, not the agent: they are
**excluded** from success metrics and shown separately.

**Egress levels** (per case, capped by the project config `maxEgress`):
`metrics` (default) < `judgment` (judge reasons) < `diff` < `transcript`.

## Metrics (dashboard)

Per eval × candidate, over valid trials:

- **success rate** (passed / valid) with a 95% Wilson interval,
- **mean score** (partial success),
- **cost**: mean per trial, and **cost per success** = total cost / passes,
- **tokens**: input / output / cache, mean per trial,
- **time**: p50 / p90 of agent time,
- **delta vs baseline**, paired by case: only cases where both candidates have
  valid trials, so a harder case mix does not bias the comparison.

Each eval page opens with a plain-language **verdict** per candidate vs the
baseline: "better"/"worse" only when the 95% intervals don't overlap, otherwise
"not conclusive" with the reasons (overlap, too few runs, skill never loaded).

Drill-down pages (hash-routed, linkable): **candidate** (setup, skill files,
stats, per-case results), **case** (full definition when served from its own
project, otherwise only its fingerprint), **run** (score breakdown with grader
reasons, usage, diff and transcript when available locally or allowed by
egress). Warnings when results
for the same eval id mix different eval hashes, or when a candidate hash changes.

## Dashboard: client-side over GitHub

The registry is plain files; the dashboard is a **static page that aggregates
in the browser**. It needs only one input, `index.json` (the concatenation of
all result files plus evals and candidates). It can be hosted three ways:

1. **`evalnet serve`** (MVP): a small local HTTP server that serves the page and
   builds `index.json` from the local registry clone on every request.
2. **Cloud Run**: the same image and command, cloning the registry at startup and
   pulling periodically; behind IAP for Google sign-in restricted to the org.
3. **GitHub Pages / Actions**: an Action builds `index.json` on push to
   `results/` and publishes the page (only if the registry may be public, or
   with Pages access control on a private repo).

## Publishing to GitHub

- **MVP**: the registry is a local git clone; the contributor commits and
  pushes `results/` (git on the host).
- **Next**: `evalnet publish` pushes result files through the GitHub API
  (one commit per contribution, `GITHUB_TOKEN`), so the tool doesn't need a
  clone, which is required for CI runners. Contributors without write access
  open a PR from a fork.
- **Later**: results signed per contributor key; the registry CI verifies
  signatures and the schema before merging.

## CI (later)

A project hosts its own runner in CI with a project-scoped key: a scheduled
or manual workflow runs `evalnet contribute --all-open` and publishes.
The judge runs on the project's key too. Still voluntary: the project decides
what, when and how much to spend (`--max-spend-usd` for the whole run).

## Repository layout

```
eval-net/                    # this repo: the tool
  src/                       # CLI (TypeScript, Node 22)
    cli.ts                   # list | check | run | contribute | serve
    schema.ts                # zod schemas: Eval, Candidate, Case, Result
    registry.ts              # read evals/candidates/skills/results
    workspace.ts             # git archive, hidden files, diff
    harness/claude-code.ts   # adapter
    evaluators/              # command, llm-judge
    runner.ts                # trial lifecycle
    stats.ts                 # aggregation (shared with dashboard)
  dashboard/index.html       # static client-side dashboard
  bin/evalnet                # host wrapper: runs the CLI in the evalnet container
  examples/registry/         # example registry
  examples/project/          # example project with a case

eval-net-registry/           # separate GitHub repo: the data
  evals/  candidates/  skills/  results/
```

## MVP scope

1. Schemas, the registry reader, a project config and case loading.
2. Workspace prep (git archive, fresh repo, hidden files, diff).
3. claude-code adapter with per-trial HOME and skills installation; usage from stream-json.
4. `command` and `llm-judge` evaluators.
5. `list`, `check`, `run`, `contribute` writing results into the registry clone.
6. `serve` + client-side dashboard with the metrics above.
7. Containerized runtime (Node base image + git + Claude Code), `bin/evalnet` wrapper.

Out of MVP: metering proxy, other harnesses, `publish` via API, signatures,
Cloud Run / Pages deployment, CI runner.

## Open questions

- Should cases be able to target several evals (one repo state, several prompts)?
  Currently one case = one eval; duplicating a case file is cheap.
- A price table for recomputing cost is needed once there's more than one harness.
- Minimum trials before a delta is shown as significant (the dashboard currently shows
  intervals and leaves the judgment to the reader).
