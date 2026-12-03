# CrowdBench — design

CrowdBench measures whether a change to a **skill, agent, harness or model** makes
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
 │ evals/*.yaml       open|closed  │──pull──►│ crowd list        open evals × my cases  │
 │ candidates/**/*.yaml            │         │ crowd contribute  runs trials in sandbox │
 │ skills/<name>/<version>/        │         │   ├─ harness adapter (claude-code, …)      │
 │ results/<eval>/<run>.json  ◄────┼──push───│   ├─ evaluators (tests, llm-judge)         │
 │ dashboard (static, client-side) │         │   └─ .crowdbench/cases/*.yaml (never pushed)  │
 └─────────────────────────────────┘         │ crowd serve       local dashboard        │
                                             └───────────────────────────────────────────┘
```

## Concepts

| Concept | Lives in | Purpose |
|---|---|---|
| **Eval** | registry `evals/<id>.yaml` | A portable task: prompt template, evaluators, candidates to compare, status. |
| **Candidate** | registry `candidates/[<group>/]<id>.yaml` | What is being measured: harness + model + skills. The thing you swap. |
| **Skill** | registry `skills/<name>/<version>/` | A versioned skill directory referenced by candidates. |
| **Case** | project `.crowdbench/cases/<id>.yaml` (+ `.crowdbench/checks/<id>/`) | Binds an eval to this repo: initial commit, expected end state, vars, the checks. Private. |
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
  - type: command               # deterministic; runs in the workspace after the agent is done
    # no `run`: runs the case's `test`. A fixed `run: <command>` (vars allowed) is for evals tied to one toolchain.
    weight: 0.7
  - type: llm-judge
    model: sonnet
    criteria:                   # each judged met / not met; or a single free-form `rubric:` instead
      - name: Follows the routing conventions
      - name: Validates input like the other endpoints
      - name: Handles errors the project's way
        description: Uses the shared error middleware and error codes, no ad-hoc responses.
        weight: 2               # default 1
    weight: 0.3
passThreshold: 0.8
```

The **eval hash**, recorded with every result and used to cache case self-checks, covers only what
decides a trial's outcome: `prompt`, `vars`, `evaluators`, `passThreshold` and `limits`, read from the
parsed definition (comments, formatting and written-out defaults don't change it). Adding a
candidate, changing the baseline, `trialsPerCase`, `status` or `title` leaves it unchanged, so it
neither resets checks nor mixes hashes on the dashboard. Trials are counted per eval *version*, so a
hash change never discards results; it flags an edit made without a version bump.

The prompt states the job; `vars` fill in only what depends on the repo (names,
paths, the domain). A bare `{{task}}` prompt would leave the eval with no task of
its own: every case would test something different under the same name. Keep
the prompt free of hints about *how* to do the job well, or every candidate gets
them. How to test the result depends on each repo's toolchain, so it's the
case's `test`, not a template var.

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
setup:                          # optional: what the candidate brings beyond skills
  - code-index build .          #   e.g. a prebuilt index of the workspace
```

A candidate's `setup` runs in the workspace after the case's setup, before the agent starts: it
prepares what the candidate brings that a skill directory can't, such as a code graph built from
the workspace and the tool's own Claude Code integration. It comes from the registry, so it runs
confined like the agent (`--sandbox os`: the trial dir, toolchains and the API only; `docker`: the
CrowdBench image, so the tools it calls must be in `CROWDBENCH_IMAGE`), with the agent's `HOME` and
without credentials. The tools it calls are the contributor's: a setup that pins a tool's version
checks it and fails (`setup_error`) rather than measure another version. What it writes is the
agent's starting state, committed with the case's setup output, so it is never in the agent's diff;
files the agent will keep rewriting (an index it refreshes) go in `.git/info/exclude`. Its time is
setup time, not agent time. Its commands are part of the candidate hash; a candidate without
`setup` keeps the hash it had before the field existed. The public site never shows a comparison
with a baseline whose setup differs.

Candidates may be grouped in subdirectories (`candidates/laya/cc-opus-laya-v2.yaml`,
`candidates/baselines/…`). Folders are only for browsing: evals and results refer to the
bare id, so ids stay unique across the tree and moving a file changes nothing.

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
test: node --test .crowdbench/checks/invoices-endpoint/invoices.test.js   # run by the eval's command evaluators without `run`
endState:
  ref: e4f5g6h                  # reference solution (optional): the self-check must pass here, the judge sees its diff
  expected: |                   # optional free-text expectation, given to the judge
    A new route in src/routes/invoices.js with input validation.
  criteria:                     # optional: this case's own checks, judged after the eval's criteria
    - name: Validates with the shared zod schemas
      weight: 2
```

Case `criteria` need an eval whose judge has `criteria`: they are added to the first such
judge and scored with the eval's own. Their names describe the project, so a result shares
them only at `judgment` egress; below, they read "case criterion 1", "case criterion 2"…
The dashboard's eval page aggregates only the eval's criteria; a case page shows both.

The case id seen by the registry is `<contributor>/<case id>` plus a **case
hash** (hash of the case file). The commits, vars and paths never leave the
machine. The contributor (`.crowdbench/config.yaml`) is the project's GitHub
`owner/repo` in lower case, or any kebab-case name. Case ids never contain `/`,
so the case is whatever follows the last slash.

Rules that make a case trustworthy:

1. **No future leakage.** The workspace is created from `git archive
   <initialState>` into a fresh repo with a single commit, so there is no history, no
   remote and no refs pointing to the solution.
2. **Hidden grading.** `.crowdbench/` (cases, expectations, checks) is never in the
   workspace. The checks that define success live in `.crowdbench/checks/<case id>/`,
   visible and editable like any file of the project; the runner copies that directory
   into the workspace, at the same path, only after the agent has stopped, replacing
   whatever `.crowdbench/` the agent made. The case hash covers the directory, so an
   edited check never mixes its results with older ones. A check that needs tests at
   other paths copies them itself (`test: cp -r .crowdbench/checks/x/tests test && npm test`).
3. **Self-check.** `crowd check <case>` runs the evaluators against
   `initialState` (must fail) and `endState.ref` (must pass), each with the case's checks injected. Only cases that
   pass the check can contribute; the result records `caseChecked: true`.

## The contributor flow (voluntary)

```
crowd list                       # open evals, which ones I have cases for, missing trials
crowd check invoices-endpoint    # once per case
crowd contribute add-api-endpoint[@version] [--trials N] [--candidate X]
crowd serve                      # look at results locally
git -C $REGISTRY add results && git commit && git push     # publish (MVP)
```

`list` computes coverage from the registry's `results/`: for each open eval ×
local case × candidate, `trialsPerCase − existing`. `contribute` by default fills
exactly the missing trials; `--trials` runs extra ones. There is no locking:
two contributors running the same thing just produce more samples, which is
harmless.

A timeout is an outcome of the agent, so it counts as a trial. When it isn't
one (the machine went to sleep mid-trial), `contribute --rerun <runId>...`
runs those trials again — same case, candidate and trial number, only for the
eval's current version, a local case and an unchanged candidate — and replaces
each result file once its new result is written.

When a check turns out to be wrong (it failed correct work, or let wrong work pass), fix it, run
`crowd check` again, then `crowd rescore <eval>`: for each of the project's results of the eval's
current version whose case hash is older than the case, it rebuilds the agent's starting point
(initial state, case setup, candidate setup), applies the agent's diff saved in
`.crowdbench/local/runs/<run id>/diff.patch`, injects the current checks and runs the command
evaluators again. The judge's verdicts are kept (it saw the same diff), and so are the agent's usage
and time: only the grading changes. Each result is replaced in place (same run id) with the new case
hash and `rescoredAt`. Trials whose candidate changed since, whose diff is gone or no longer applies, or
that ended in a timeout or an infrastructure error are skipped. No model is called, so it costs no
tokens.

Contributors can always run anything ad hoc (`crowd run --case X
--candidate Y`) with results kept locally (`.crowdbench/results/`, gitignored), for
iterating on a skill before proposing it.

## Execution

### Sandbox

CrowdBench is a plain Node CLI (Node ≥ 22, git, the harness CLI): no container
is required. What runs during a trial is not all trusted the same way:

| Process | Written by | Confined |
|---|---|---|
| `git archive`, diff, checks injection, result filtering | CrowdBench | no |
| `case.setup` | the contributor (their own case file) | no; in `docker` it runs in the container, so what it builds matches the trial's OS |
| the agent (`bypassPermissions`) | a model, steered by registry skills | **yes** |
| `command` evaluators | the eval author (registry) | **yes**, and without credentials in their env |
| `llm-judge` | a model with no tools | **yes** |

How confined processes are sandboxed is a **conscious choice per command**:
`check`, `run` and `contribute` take `--sandbox os|docker|none` and ask for it
when the flag is missing (and refuse to run without a terminal to ask on).
There is no default and no environment variable.

- **`os`**: OS-level sandbox via
  [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime)
  (Seatbelt on macOS, bubblewrap on Linux; the same mechanism as Claude Code's
  own sandbox). Each confined process:
  - reads and writes only its trial dir (workspace, fresh `HOME`, `TMPDIR`);
  - cannot read the contributor's `$HOME`, the project (reference solutions,
    checks) or the registry, except toolchains: node's prefix, the
    harness binary, `PATH` entries under `$HOME`, and the project config's
    `sandbox.allowRead`;
  - reaches only `api.anthropic.com` plus the project config's
    `sandbox.allowedDomains` (e.g. a package registry).

  Needs ripgrep (macOS), or bubblewrap + socat + ripgrep with unprivileged user
  namespaces (Linux). The CLI probes the sandbox before running anything, including
  `claude --version` confined like a trial: a `claude` on `PATH` that is a wrapper needing
  files under `$HOME` (a gateway or version-manager shim) fails there, not as a
  `harness_error` per trial. `CROWDBENCH_CLAUDE_BIN` points to the real binary; it also keeps
  such gateways out of `--sandbox none` runs, where they would silently alter the traffic.
  Still a research preview upstream (0.0.x, pinned).
- **`docker`**: CrowdBench stays on the host; each confined process (`setup`, the
  agent, a `command` evaluator, the judge) runs in its own `docker run` of the
  CrowdBench image, started as the contributor's uid. The container mounts the
  trial directory, at its host path, and nothing else: the project, its
  `.crowdbench/` (cases, checks, `expected`), its git history and the registry are
  not there to read. Trial directories are created in
  `<project>/.crowdbench/local/work/` (gitignored), since Colima only shares
  `$HOME` on macOS. The environment is rebuilt from scratch: only `ANTHROPIC_*`,
  `CLAUDE_*` and `DISABLE_AUTOUPDATER` variables are forwarded, by name so the
  secrets never appear in `ps`; `command` evaluators and `setup` get none of the
  credentials. The network is open (a package registry is reachable for
  `npm ci`). A run that times out has its container removed. The harness version
  recorded in the candidate hash is the one inside the image. Projects whose
  tests need other toolchains extend the image (`FROM crowdbench:latest` + their
  runtime) and set `CROWDBENCH_IMAGE`.
- **`none`**: confined processes run as the contributor, with their files and
  network. For your own evals on your own repo.

In every mode, each trial gets a fresh workspace and a fresh `HOME`, so
user-level skills, settings, memory and MCP servers of the contributor never
leak into a trial. Auth comes from the project's own key (`ANTHROPIC_API_KEY`,
or `CLAUDE_CODE_OAUTH_TOKEN`): **each project pays for its own runs**, including
the judge. Results record the mode (`sandbox`), so the dashboard can tell
comparable environments apart.

### Trial lifecycle

```
prepare   git archive initialState → /work, git init + commit "initial"
          install candidate skills into the harness's location
setup     case.setup commands, then candidate.setup  → setup_error on failure
agent     harness adapter runs prompt (timeout, budget) → timeout | budget_exceeded | harness_error
collect   git add -A; diff vs "initial"; usage from harness
inject    replace .crowdbench/ with the case's checks (.crowdbench/checks/<case id>/)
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
  from the final `result` event, the main model's context window from its `modelUsage`
  (else the largest reported). Peak context — the largest prompt of a single call
  (input + cache read + cache creation tokens) — comes from the `assistant` events, so it
  survives killed runs. The sandbox (above) is the permission boundary.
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
| `llm-judge` | Runs the judge (claude-code, `-p`, JSON output) with the task, its `criteria` (or `rubric`), the agent's diff and — if present — the reference diff (`initialState..endState.ref`) and `expected`. With `criteria`, one judge call answers met / not met, with a reason, for each criterion: the score is the weighted share met, and the result keeps every verdict (`criteria: [{name, weight, passed, reason}]`), so the dashboard and `crowd run` show which criteria a run failed and each candidate's pass rate per criterion. With a single free-form `rubric`, it returns `{score, reason}`. The cost is recorded separately (`evalUsage`) so it doesn't pollute the candidate's cost. |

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
  "candidate": { "id": "cc-sonnet-scaffolder-v2", "hash": "…", "harness": "claude-code", "harnessVersion": "2.1.283",
                 "model": "sonnet",               // the candidate's setting, possibly an alias
                 "modelId": "claude-sonnet-5-5" }, // the model actually run; absent if unknown or older
  "case": { "id": "acme-billing/invoices-endpoint", "hash": "…", "checked": true },
  "contributor": "acme-billing",
  "trial": 2,
  "status": "completed",          // completed | timeout | budget_exceeded | harness_error | setup_error | eval_error
  "score": 0.85,
  "passed": true,
  "evaluators": [ { "type": "command", "weight": 0.7, "score": 1 },
                  { "type": "llm-judge", "weight": 0.3, "score": 0.5, "reason": "…", "modelId": "claude-sonnet-5-5",
                    "criteria": [ { "name": "Follows the routing conventions", "weight": 1, "passed": true, "reason": "…" },
                                  { "name": "Handles errors the project's way", "weight": 1, "passed": false, "reason": "…" } ] } ],
  "usage": { "inputTokens": 41200, "outputTokens": 1800, "cacheReadTokens": 350000,
             "cacheCreationTokens": 40000, "costUsd": 1.42,
             "peakContextTokens": 61000,  // largest single-call prompt; null/absent if unknown or older
             "contextWindow": 200000 },   // main model's window; null/absent if unknown or older
  "evalUsage": { "costUsd": 0.08, "…": "…" },  // judge: contextWindow only, peakContextTokens null
  "time": { "setupSec": 21, "agentSec": 280, "evalSec": 25, "totalSec": 330 },
  "turns": 34,
  "exploration": { "calls": 9, "toolCalls": 14, "promptTokens": 210000, "contextTokens": 38000 },
                                  // up to the first file edit; null if none, absent in older results
  "sandbox": "os",                 // os | docker | none (absent in older results)
  "startedAt": "2026-09-27T10:12:03Z",
  "egress": "metrics",
  "rescoredAt": "2026-09-28T09:00:00Z", // only when `crowd rescore` graded it again with newer checks
  "details": { }                  // only with egress ≥ judgment: judge reasoning, diff, transcript
}
```

**Resolved models.** A candidate's (or judge's) `model` may be an alias such as `sonnet`, which moves to
newer models over time, so findings about it expire. `modelId` records the model that actually ran: for
the agent, from Claude Code's init event; for the judge, the model in the result's `modelUsage` that
produced the most output. The candidate hash, computed before the run, can't see an alias move, so the
dashboard warns when a candidate's results ran on more than one `modelId`.

**Status semantics.** `timeout` and `budget_exceeded` count as failures (score 0).
`setup_error`, `harness_error` and `eval_error` come from the infrastructure, not the agent: they are
**excluded** from success metrics and shown separately.

**Egress levels** (per case, capped by the project config `maxEgress`):
`metrics` (default) < `judgment` (judge reasons) < `diff` < `transcript`. Criterion verdicts
(met or not) are metrics; their reasons need `judgment`.

## Metrics (dashboard)

Per eval × candidate, over valid trials:

- **success rate** (passed / valid) with a 95% interval that accounts for runs of the same case being
  related: runs of a case share its difficulty, so 20 runs of one case are not 20 independent samples.
  The Wilson interval is computed on the **effective number of runs**, `runs / (1 + (Σ runsᵢ² / runs − 1) ρ)`,
  where ρ is the intra-case correlation of pass/fail (ANOVA estimator, clamped to [0, 1]). With one run
  per case, or outcomes that vary as much within cases as between them, it is the run count; when runs
  of a case always agree, it is the case count. A single case counts as one run (ρ = 1: nothing says how
  other cases would go); when every run has the same outcome, ρ is 0, the value the estimate tends to as
  variation vanishes, so one failure never narrows the interval. The verdicts below use this interval, so piling
  runs onto one case no longer makes a difference look significant,
- **pass^3**: the chance that 3 runs of a case in a row all pass (per case `C(passes, 3) / C(runs, 3)`,
  averaged over cases with at least 3 valid runs). Reliability rather than capability: 75% per run is
  about 42% three times in a row,
- **mean score** (partial success),
- **cost**: mean per trial, and **cost per success** = total cost / passes,
- **tokens**: input / output / cache, mean per trial,
- **peak context**: mean of the per-trial peak prompt size, over trials that recorded it,
- **exploration** (context building): model calls, prompt tokens summed over them, and the prompt
  size when the agent first edits a file (Edit, Write, MultiEdit, NotebookEdit, or a shell command that
  writes one: a redirect to a file, in-place sed/perl, tee, a script calling write), over trials that edited,
- **time**: p50 / p90 of agent time,
- **delta vs baseline**, paired by case: only cases where both candidates have
  valid trials, so a harder case mix does not bias the comparison.

Each eval page opens with a plain-language **verdict** per candidate vs the
baseline: "better"/"worse" only when the 95% intervals don't overlap, otherwise
"not conclusive" with the reasons (overlap, too few runs, skill never loaded).

The dashboard opens on a list of every eval (current version only: status, verdicts vs baseline,
candidates, cases, runs, last run; searchable and sortable). An eval page switches between its
versions with a control under its title, so older versions never crowd the list. Runs tables
show each run id; selecting runs (or all failed / broken ones) gives the commands to rerun them
(`crowd contribute … --rerun`) or delete them (`git rm` in the registry, `rm` for unpublished
runs): the dashboard stays read-only. It uses Theodo's
design tokens (Poppins, navy text, orange accent), as the public site does.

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

1. **`crowd serve`** (MVP): a small local HTTP server that serves the page and
   builds `index.json` from the local registry clone on every request.
2. **Cloud Run** (deployed): the registry deploys itself. CrowdBench publishes a
   slim `dashboard` image (Dockerfile stage: `serve` only) to Artifact Registry;
   on every push to its `main`, crowdbench-registry builds `FROM` it with its files
   copied into `/registry` and deploys to Cloud Run, behind IAP (Google sign-in,
   restricted to the company domain). No GitHub credential in GCP, no sync loop: each revision is one
   registry commit. GitHub Actions authenticate with Workload Identity Federation.
   Setup: a private provisioning script.
3. **GitHub Pages / Actions**: an Action builds `index.json` on push to
   `results/` and publishes the page (only if the registry may be public, or
   with Pages access control on a private repo).

## Public site

`crowd site --out DIR` writes a static marketing page (`DIR/index.html`, template in
`site/index.html`) that shows which skills, harnesses and models were tested and whether
they helped, without anything a reader could reuse.

- **Opt-in.** Only evals listed in the registry's `site.yaml` appear, under the public wording
  given there, and a skill only appears if it is listed too (model and harness comparisons need no
  listing, since nothing but a public name is shown):

  ```yaml
  skills:
    laya: { title: Laya, summary: Helps the agent wire a local decision model into an app… }
  evals:
    decision-model-integration: { title: Add a local decision model to an application }
  ```

- **What it shows**, per listed eval × candidate, against the eval's baseline: one mark per valid run
  (passed or not) for each side, mean scores, the score delta, the number of projects, and the same
  conservative verdict as the dashboard ("early result" under `MIN_RUNS`). A comparison is shown only
  when exactly one of skill, model or harness differs from the baseline, so the gain can be attributed:
  a skill added to a skill-free baseline ("with / without the skill", plus the skill use rate), another
  model, or another harness. Candidates that change several things, or whose baseline already has skills
  (v1 vs v2), are skipped.
- **What it never shows:** eval, candidate and case ids, hashes, contributors, prompts, rubrics,
  judge reasons, skill files, costs. `src/site.ts` builds an allowlisted data object first and
  renders only from it; `test/site.test.ts` checks the page for leaks.
- **Styling** uses the Theodo Design System tokens (Claude Design project "Theodo Design System": palette, Poppins,
  radii, focus ring), mixed as on theodo.com rather than as in the system's internal-tools rules: a white page,
  navy text, orange for the wordmark, the headline's second line, the stats and the tested side of each result,
  and a soft peach wash behind the hero. Dark values are derived from the navy.
- **Built where the data lives.** crowdbench-registry's "Build site" workflow runs `site` from the
  published `dashboard` image on every push to its `main` and keeps the page as a workflow
  artifact. It isn't hosted yet. Nothing generated is committed; local previews go to `.demo/site`.

## Publishing to GitHub

- **MVP**: the registry is a local git clone; the contributor commits and
  pushes `results/` (git on the host).
- **Next**: `crowd publish` pushes result files through the GitHub API
  (one commit per contribution, `GITHUB_TOKEN`), so the tool doesn't need a
  clone, which is required for CI runners. Contributors without write access
  open a PR from a fork.
- **Later**: results signed per contributor key; the registry CI verifies
  signatures and the schema before merging.

## CI (later)

A project hosts its own runner in CI with a project-scoped key: a scheduled
or manual workflow runs `crowd contribute --all-open` and publishes.
The judge runs on the project's key too. Still voluntary: the project decides
what, when and how much to spend (`--max-spend-usd` for the whole run).

## Repository layout

```
crowdbench/                    # this repo: the tool
  src/                       # CLI (TypeScript, Node 22)
    cli.ts                   # list | check | run | contribute | serve
    schema.ts                # zod schemas: Eval, Candidate, Case, Result
    registry.ts              # read evals/candidates/skills/results
    workspace.ts             # git archive, checks injection, diff
    harness/claude-code.ts   # adapter
    evaluators/              # command, llm-judge
    runner.ts                # trial lifecycle
    sandbox.ts               # --sandbox os|docker|none: confinement of agent and evaluators
    docker.ts                # --sandbox docker: one CrowdBench container per confined command
    stats.ts                 # aggregation (shared with dashboard)
  dashboard/index.html       # static client-side dashboard
  bin/crowd                # host entry point: runs dist/cli.js with the host's Node
  examples/registry/         # example registry
  examples/project/          # example project with a case

crowdbench-registry/           # separate GitHub repo: the data
  evals/  candidates/  skills/  results/
```

## MVP scope

1. Schemas, the registry reader, a project config and case loading.
2. Workspace prep (git archive, fresh repo, checks injection, diff).
3. claude-code adapter with per-trial HOME and skills installation; usage from stream-json.
4. `command` and `llm-judge` evaluators.
5. `list`, `check`, `run`, `contribute` writing results into the registry clone.
6. `serve` + client-side dashboard with the metrics above.
7. Native CLI with a per-command sandbox choice (`os` via sandbox-runtime, `docker`, `none`);
   the CrowdBench image (Node + git + Claude Code) backs `--sandbox docker`.
8. Hosted dashboard on Cloud Run behind IAP, deployed by the registry.

Out of MVP: metering proxy, other harnesses, `publish` via API, signatures,
Pages deployment, CI runner.

## Open questions

- Should cases be able to target several evals (one repo state, several prompts)?
  Currently one case = one eval; duplicating a case file is cheap.
- A price table for recomputing cost is needed once there's more than one harness.
- Minimum trials before a delta is shown as significant (the dashboard currently shows
  intervals and leaves the judgment to the reader). The case-aware interval makes more cases,
  not more runs per case, the way to a conclusive verdict; `crowd list` could rank missing trials
  by how much they would narrow an inconclusive comparison.
- The paired delta vs baseline has no interval yet; a case-level bootstrap would give one.
