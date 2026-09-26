# eval-net

Distributed, voluntary evals of **skills, agents, harnesses and models** on real
project tasks — without the eval suite ever getting access to project code.

- A **registry** (a GitHub repo) holds evals (`open`/`closed`), candidates
  (harness + model + skills), versioned skills, and results.
- A **project** privately binds evals to commits of its own repo (*cases*) and
  contributes trials when it wants to, paying for its own usage.
- Results (success rate, score, cost, tokens, time) are aggregated
  client-side in a dashboard served by `evalnet serve`.

Full design: [docs/design.md](docs/design.md).

## Install (local)

Requires Docker (Colima on macOS). Trials run inside the `eval-net` image, which is the sandbox.

```bash
docker build --target runtime -t eval-net:latest .
ln -s "$PWD/bin/evalnet" ~/.local/bin/evalnet     # or add bin/ to PATH
export EVALNET_REGISTRY=~/path/to/eval-net-registry  # a clone of the registry repo
export ANTHROPIC_API_KEY=...                        # the project's key (or CLAUDE_CODE_OAUTH_TOKEN)
```

## Contribute from a project

```bash
cd my-project
mkdir -p .evalnet/cases
echo "contributor: my-project" > .evalnet/config.yaml   # + maxEgress: metrics|judgment|diff|transcript
$EDITOR .evalnet/cases/my-case.yaml                      # see docs/design.md#case-the-project-side-baseline
echo ".evalnet/local/" >> .gitignore

evalnet list                         # open evals, my cases, trials still missing
evalnet check my-case                # initial state must fail, reference must pass
evalnet contribute <eval-id>         # run missing trials, write results to the registry clone
evalnet serve                        # dashboard on http://127.0.0.1:4700
cd $EVALNET_REGISTRY && git add results && git commit -m "results: my-project" && git push
```

Iterate on a skill locally without publishing:

```bash
evalnet run --case my-case --candidate my-candidate --trials 3
```

## Skill: turn a conversation into an eval

[`skills/eval-from-conversation`](skills/eval-from-conversation/SKILL.md) is a
Claude Code skill that turns a finished conversation (the current one or a past
session) into an eval-net case: it reconstructs a self-contained task from the
user's messages and corrections, pins the start and reference commits, sets up
hidden tests and judge criteria, and validates with `evalnet check`.

Install it for yourself, or share it with a project's team (run from the eval-net repo root):

```bash
ln -s "$PWD/skills/eval-from-conversation" ~/.claude/skills/eval-from-conversation   # all your projects
cp -R skills/eval-from-conversation my-project/.claude/skills/                        # committed with a project
```

Then, at the end of a session: *"make an eval from this conversation"*.

## Try the demo

```bash
mkdir -p .demo && cp -R examples/registry .demo/registry
examples/demo-project/create.sh "$PWD/.demo/demo-project" demo
cd .demo/demo-project && EVALNET_REGISTRY=../registry ../../bin/evalnet list
```

The demo directory must be under `$HOME`: Colima only mounts the home directory.
