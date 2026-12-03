# CrowdBench

Distributed, voluntary evals of **skills, agents, harnesses and models** on real
project tasks — without the eval suite ever getting access to project code.

## How it works

Two sides, two git repos:

- **The registry** (a shared GitHub repo) says *what* to measure:
  - an **eval** is a portable task: a prompt template with a few `{{vars}}`, how
    to grade it (tests and/or an LLM judge with criteria), and the **candidates**
    to compare;
  - a **candidate** is the thing you swap: harness + model + skills (e.g. Claude
    Code + Sonnet + `my-skill@v2`);
  - `results/` holds one JSON file per trial.
- **Your project** says *where* to measure it. A **case**, in
  `.crowdbench/cases/<id>.yaml`, binds an eval to your repo: the commit the agent
  starts from, the values of the eval's vars, the reference commit where the job
  was done, and the checks that grade it. Cases stay on your machine.

When you **contribute**, `crowd` runs each candidate on your case, in a sandbox,
with your own API key:

```
git archive <initialState>  →  fresh workspace (no history, no .crowdbench/, no solution)
setup                       →  e.g. npm ci
agent                       →  the candidate works on the eval's prompt, vars filled in
inject checks               →  your hidden tests are copied in only after the agent stops
evaluate                    →  tests + LLM judge → score, passed
write result                →  metrics only (score, cost, tokens, time) unless you allow more
```

You push the result files to the registry; the dashboard (`crowd serve`)
aggregates success rate, score, cost and time per candidate, across every
project that contributed. Your code, commits, vars and checks never leave the
machine; how much of the judge's reasoning, diff or transcript is shared is
capped by your project config (`maxEgress`).

Full design: [docs/design.md](docs/design.md).

## Install

Requires Node ≥ 22, git and Claude Code (`claude`) on the host.

```bash
npm ci && npm run build
ln -s "$PWD/bin/crowd" ~/.local/bin/crowd   # or add bin/ to PATH (bin/crowdbench is the long name)
git clone <registry-url> ~/path/to/crowdbench-registry
export CROWDBENCH_REGISTRY=~/path/to/crowdbench-registry
export ANTHROPIC_API_KEY=...                # the project's key (or CLAUDE_CODE_OAUTH_TOKEN): it pays for the trials
```

Install the two case-building skills for Claude Code (from the CrowdBench repo root):

```bash
ln -s "$PWD/skills/crowdbench-case-for-skill" ~/.claude/skills/        # all your projects
ln -s "$PWD/skills/crowdbench-from-conversation" ~/.claude/skills/
cp -R skills/crowdbench-* my-project/.claude/skills/                  # or commit them with a project
```

## Build a case

A good case is a task the project really had, with a commit before and a commit
after, and a test that fails before and passes after. Pick the route that matches
where you start from.

### From a registry skill: "is my project a good place to measure it?"

In your project, with [`crowdbench-case-for-skill`](skills/crowdbench-case-for-skill/SKILL.md) installed, ask Claude Code:

> *is this project relevant for the laya skill on CrowdBench?*

It reads the skill, finds the open eval whose candidates use it, and looks for
real work in your project where the skill could make a difference: a range of
commits in the history, or a task the project needs now. If there is none, it
says so and stops. Otherwise it fills the eval's vars from the repo, pins
`initialState` and `endState.ref`, writes hidden checks if needed, shows you the
draft, writes the case and validates it with `crowd check`. It never edits the
registry.

### From a conversation: "replay what we just did"

At the end of a Claude Code session on your project (or about a past one), with
[`crowdbench-from-conversation`](skills/crowdbench-from-conversation/SKILL.md) installed:

> *make an eval from this conversation*

It rebuilds a self-contained task from your messages and corrections, pins the
start commit and the commit you accepted, sets up checks and judge criteria, and
validates with `crowd check`. If no registry eval fits the task, it also drafts
one in your registry clone (to propose as a PR).

### By hand

```bash
cd my-project
mkdir -p .crowdbench/cases
echo "contributor: my-org/my-project" > .crowdbench/config.yaml   # + maxEgress: metrics|judgment|diff|transcript
echo ".crowdbench/local/" >> .gitignore
crowd list --all                     # evals in the registry: read their prompt and vars
$EDITOR .crowdbench/cases/my-case.yaml
```

```yaml
id: my-case
eval: add-api-endpoint               # the registry eval this case is for
initialState: a1b2c3d                # commit the agent starts from
setup: ["npm ci"]
vars:                                # every var of the eval, filled with this repo's specifics
  method: POST
  path: /invoices
  behavior: creates a draft invoice
test: node --test .crowdbench/checks/my-case/invoices.test.js   # grades the result; the agent never sees .crowdbench/
endState:
  ref: e4f5g6h                       # reference solution: the checks must pass here
  expected: |                        # optional, for the judge only
    A new route in src/routes/invoices.js with input validation.
```

Then validate it — the checks must fail on `initialState` and pass on `endState.ref`:

```bash
crowd check my-case --sandbox os
```

Formats in full: [docs/design.md#case-the-project-side-baseline](docs/design.md#case-the-project-side-baseline)
and [the skills' quick reference](skills/crowdbench-case-for-skill/references/crowdbench-formats.md).

## Contribute

Once a case passes `crowd check`:

```bash
cd my-project
git -C "$CROWDBENCH_REGISTRY" pull     # current evals and results
crowd list                             # open evals × my cases: trials still missing
crowd contribute <eval-id>             # runs exactly the missing trials (asks how to sandbox them)
crowd serve                            # dashboard on http://127.0.0.1:4700
cd "$CROWDBENCH_REGISTRY" && git add results && git commit -m "results: my-project" && git push
```

- `crowd rescore <eval-id>` grades your recorded trials again after you fix a
  case's checks: the agents' saved diffs are replayed on a rebuilt workspace, no
  model is called.
- `crowd contribute <eval-id> --rerun <run-id>` redoes a trial that broke for
  outside reasons (e.g. the laptop went to sleep).
- `crowd run --case my-case --candidate my-candidate --trials 3 --sandbox os`
  runs anything ad hoc, results kept locally: for iterating on a skill before
  proposing it.
- `crowd site --out .demo/site` renders the public page: skills listed in the
  registry's `site.yaml`, scores only.

To compare a new version of a skill, add `skills/<name>/<version>/` and a
candidate that uses it to the registry, and add the candidate to an eval (a PR on
the registry); projects with cases for that eval then see the missing trials in
`crowd list`.

## Sandbox

Trials run an agent with all permissions, and commands written by eval authors.
`check`, `run` and `contribute` make you choose how they are confined, every
time: pass `--sandbox os|docker|none`, or answer the prompt.

| Mode | Needs | Confinement |
|---|---|---|
| `os` | macOS: `brew install ripgrep`; Linux: `bubblewrap socat ripgrep` | OS sandbox ([sandbox-runtime](https://github.com/anthropics/sandbox-runtime)): only the trial dir is readable/writable, your home is hidden, network limited to the Anthropic API |
| `docker` | Docker (Colima on macOS) and `docker build --target runtime -t crowdbench:latest .` | each command (setup, agent, evals) runs in its own CrowdBench container that sees only the trial directory: not your project, its `.crowdbench/` or its git history |
| `none` | nothing | none: the agent and the eval's commands run as you |

With `os`, widen access for your project's toolchain in `.crowdbench/config.yaml`:

```yaml
sandbox:
  allowedDomains: [registry.npmjs.org]   # beyond api.anthropic.com
  allowRead: [~/.cargo, ~/.rustup]       # toolchains under $HOME
```

With `docker` on macOS, the project must be under `$HOME` (trial directories are
created in its `.crowdbench/local/work/`): Colima only mounts the home directory.

## Try the demo

```bash
mkdir -p .demo && cp -R examples/registry .demo/registry
examples/demo-project/create.sh "$PWD/.demo/demo-project" demo
cd .demo/demo-project && CROWDBENCH_REGISTRY=../registry ../../bin/crowd list
```

## License

CrowdBench is licensed under the [Apache License 2.0](LICENSE).
