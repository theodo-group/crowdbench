# CrowdBench file formats (quick reference)

Source of truth: `docs/design.md` and `src/schema.ts` in the CrowdBench repo.

## Case: `<project>/.crowdbench/cases/<id>.yaml` (private, never leaves the project)

```yaml
id: invoices-endpoint            # kebab-case, = file name
eval: add-api-endpoint           # registry eval id; "id@2" pins a version
initialState: a1b2c3d            # commit the agent starts from (full sha preferred)
setup: ["npm ci"]                # run in the workspace before the agent; not counted as agent time
vars:                            # fills the eval's {{placeholders}}: repo-specific details only
  method: POST
  path: /invoices
  behavior: creates a draft invoice
test: npm test -- invoices       # tests the result; run by the eval's command evaluators without `run`
                                 # (checks that must stay hidden: .crowdbench/checks/<case id>/, see below)
endState:
  ref: e4f5g6h                   # reference solution commit (needed for the self-check; its diff goes to the judge)
  expected: |                    # shown to the LLM judge only: context, what is not graded
    What a good result must do / must not do.
  criteria:                      # optional, this case's own judge checks, each reported met / not met;
    - name: Reuses formatMoney   # needs an eval judge with `criteria`; names must differ from the eval's
      description: Amounts are formatted with the existing src/money.js helper.
      weight: 2                  # default 1; e.g. 2 for must-haves, 0.5 for nice-to-haves
egress: metrics                  # what may be shared: metrics | judgment | diff | transcript
```

Rules enforced by the runner:
- the workspace is `git archive initialState` in a fresh repo: no history, no remote, no refs;
- `.crowdbench/` is never in the workspace: the agent can't see cases, `expected` or checks. After it stops, the
  runner copies `.crowdbench/checks/<case id>/` (as it is on disk) into the workspace at the same path, so
  `test` can run `node .crowdbench/checks/<case id>/test.mjs` or copy hidden test files where the suite expects them;
- the case hash covers that directory: edit a check and earlier results no longer count;
- every eval `vars` entry must be provided by the case;
- a case needs `test` when the eval has a command evaluator without `run`;
- case `criteria` need an eval judge with `criteria`; they're shared as "case criterion N" below `judgment` egress;
- `crowd check <case>` must pass: command evaluators fail on `initialState` and pass on `ref`.

## Project config: `<project>/.crowdbench/config.yaml`

```yaml
contributor: acme/billing        # lowercase GitHub owner/repo (or a kebab-case name); prefix of case ids (acme/billing/<case>)
maxEgress: metrics               # upper bound on what any case may share
sandbox:                         # optional, widens --sandbox os
  allowedDomains: []             # beyond api.anthropic.com, e.g. registry.npmjs.org
  allowRead: []                  # toolchains under $HOME, e.g. ~/.cargo
```

`.crowdbench/local/` (runs, checks) must be gitignored.

## Eval: `<registry>/evals/<id>.yaml` (shared with every contributor)

```yaml
id: add-api-endpoint             # = file name
version: 1                       # bump on any change to prompt/evaluators/threshold
status: open                     # open | closed
title: Add a REST endpoint following project conventions
prompt: |                        # the job, the same for every case; vars fill in repo specifics
  Add a {{method}} {{path}} endpoint that {{behavior}}.
  Follow the existing conventions of the codebase.
vars: [method, path, behavior]
candidates: [cc-sonnet-plain, cc-sonnet-my-skill-v2]   # ids from candidates/
baseline: cc-sonnet-plain
trialsPerCase: 3
limits: { timeoutSec: 1200, maxCostUsd: 3 }
evaluators:
  - type: command                # runs the case's `test` (or a fixed `run:`); 1 on exit 0, else 0,
                                 # or the last stdout line {"score": 0.5}
    weight: 0.7
  - type: llm-judge              # sees task, criteria, agent diff, reference diff, case `expected`
    model: sonnet
    criteria:                    # each judged met or not, reported one by one; score = weighted share met
      - name: Does what the task asks   # short label shown in results: keep it stable within a version
        description: The change does what the task asks and meets every point of the expected result.
      - name: Follows the conventions
        description: It follows the conventions of the surrounding code.
      - name: Nothing unrequested
        weight: 0.5              # optional, default 1
    # or, instead of criteria, one free-form `rubric: |` scored 0..1 (no per-criterion breakdown)
    weight: 0.3
passThreshold: 0.8               # weighted score needed to pass (default 1)
```

The prompt, criteria and titles are visible to every contributor: keep project
specifics in case `vars` and `expected`. Don't make the prompt a bare `{{task}}`:
the eval would have no job of its own. Don't put hints about how to do the job
well in it either (that's what the candidates' skills are compared on).

## Candidate: `<registry>/candidates/[<group>/]<id>.yaml`

Subfolders are only for grouping (e.g. by skill); the id must match the file name and be
unique across `candidates/`.

```yaml
id: cc-sonnet-my-skill-v2
harness: { type: claude-code, args: [] }
model: sonnet
skills: [my-skill@v2]            # → <registry>/skills/my-skill/v2/SKILL.md
setup:                           # optional: run after the case's setup, confined like the agent, no credentials
  - code-index build .           # e.g. a prebuilt index; its output is the start state, never the agent's diff
```

## CLI (`bin/crowd`, host-native Node CLI)

```bash
export CROWDBENCH_REGISTRY=~/path/to/registry-clone
crowd validate                  # registry + project config + case/eval bindings
crowd check <case> --sandbox <mode>     # self-check; required before contributing
crowd run --case <case> --candidate <id> [--trials N] --sandbox <mode>   # local only, costs money
crowd list                      # coverage of open evals
```

`--sandbox os|docker|none` is the user's choice: never pick it for them. Without
the flag the CLI asks, and fails when there is no terminal (e.g. run by an
agent), so ask the user which mode to pass. With `os`, `setup` runs unconfined
but command evaluators only see the trial dir and toolchains, and reach only
the API plus `sandbox.allowedDomains`. With `docker`, every command, `setup` included,
runs in its own container that sees only the trial dir (not the project, `.crowdbench/` or git history); the image ships
Node 22 + git + Claude Code only: other toolchains need an image `FROM crowdbench:latest` and `CROWDBENCH_IMAGE`.
