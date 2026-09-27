# eval-net file formats (quick reference)

Source of truth: `docs/design.md` and `src/schema.ts` in the eval-net repo.

## Case: `<project>/.evalnet/cases/<id>.yaml` (private, never leaves the project)

```yaml
id: invoices-endpoint            # kebab-case, = file name
eval: add-api-endpoint           # registry eval id; "id@2" pins a version
initialState: a1b2c3d            # commit the agent starts from (full sha preferred)
setup: ["npm ci"]                # run in the workspace before the agent; not counted as agent time
vars:                            # fills {{placeholders}} in the eval prompt and command evaluators
  task: |
    ...
  testCommand: npm test -- invoices
endState:
  ref: e4f5g6h                   # reference solution commit (needed for hiddenFiles and self-check)
  hiddenFiles:                   # copied from ref AFTER the agent finishes, overwriting its versions
    - test/invoices.test.js
  expected: |                    # shown to the LLM judge only
    What a good result must do / must not do.
egress: metrics                  # what may be shared: metrics | judgment | diff | transcript
```

Rules enforced by the runner:
- the workspace is `git archive initialState` in a fresh repo: no history, no remote, no refs;
- `hiddenFiles` require `endState.ref`, and every listed path must exist at `ref`;
- every eval `vars` entry must be provided by the case;
- `evalnet check <case>` must pass: command evaluators fail on `initialState` and pass on `ref`.

## Project config: `<project>/.evalnet/config.yaml`

```yaml
contributor: acme/billing        # lowercase GitHub owner/repo (or a kebab-case name); prefix of case ids (acme/billing/<case>)
maxEgress: metrics               # upper bound on what any case may share
sandbox:                         # optional, widens --sandbox os
  allowedDomains: []             # beyond api.anthropic.com, e.g. registry.npmjs.org
  allowRead: []                  # toolchains under $HOME, e.g. ~/.cargo
```

`.evalnet/local/` (runs, checks) must be gitignored.

## Eval: `<registry>/evals/<id>.yaml` (shared with every contributor)

```yaml
id: repo-task                    # = file name
version: 1                       # bump on any change to prompt/evaluators/threshold
status: open                     # open | closed
title: Implement a change described by a developer
prompt: |
  {{task}}
vars: [task, testCommand]
candidates: [cc-sonnet-plain, cc-sonnet-my-skill-v2]   # ids from candidates/
baseline: cc-sonnet-plain
trialsPerCase: 3
limits: { timeoutSec: 1200, maxCostUsd: 3 }
evaluators:
  - type: command                # score 1 on exit 0, else 0; or last stdout line {"score": 0.5}
    run: "{{testCommand}}"
    weight: 0.7
  - type: llm-judge              # sees task, rubric, agent diff, reference diff, case `expected`
    model: sonnet
    rubric: |
      The change does what the task asks and meets every point of the expected result.
      It follows the conventions of the surrounding code and adds nothing unrequested.
    weight: 0.3
passThreshold: 0.8               # weighted score needed to pass (default 1)
```

The prompt, rubric and titles are visible to every contributor: keep project
specifics in case `vars` and `expected`.

## Candidate: `<registry>/candidates/<id>.yaml`

```yaml
id: cc-sonnet-my-skill-v2
harness: { type: claude-code, args: [] }
model: sonnet
skills: [my-skill@v2]            # → <registry>/skills/my-skill/v2/SKILL.md
```

## CLI (`bin/evalnet`, host-native Node CLI)

```bash
export EVALNET_REGISTRY=~/path/to/registry-clone
evalnet validate                  # registry + project config + case/eval bindings
evalnet check <case> --sandbox <mode>     # self-check; required before contributing
evalnet run --case <case> --candidate <id> [--trials N] --sandbox <mode>   # local only, costs money
evalnet list                      # coverage of open evals
```

`--sandbox os|docker|none` is the user's choice: never pick it for them. Without
the flag the CLI asks, and fails when there is no terminal (e.g. run by an
agent), so ask the user which mode to pass. With `os`, `setup` runs unconfined
but command evaluators only see the trial dir and toolchains, and reach only
the API plus `sandbox.allowedDomains`. With `docker`, the image ships Node 22 +
git only: other toolchains need an image `FROM eval-net:latest` and `EVALNET_IMAGE`.
