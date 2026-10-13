# CrowdBench

Distributed, voluntary evals of **skills, agents, harnesses and models** on real
project tasks — without the eval suite ever getting access to project code.

- A **registry** (a GitHub repo) holds evals (`open`/`closed`), candidates
  (harness + model + skills), versioned skills, and results.
- A **project** privately binds evals to commits of its own repo (*cases*) and
  contributes trials when it wants to, paying for its own usage.
- Results (success rate, score, cost, tokens, time) are aggregated
  client-side in a dashboard served by `crowd serve`.

Full design: [docs/design.md](docs/design.md).

## Install (local)

Requires Node ≥ 22, git and Claude Code (`claude`) on the host.

```bash
npm ci && npm run build
ln -s "$PWD/bin/crowd" ~/.local/bin/crowd   # or add bin/ to PATH (bin/crowdbench is the long name)
export CROWDBENCH_REGISTRY=~/path/to/crowdbench-registry # a clone of the registry repo
export ANTHROPIC_API_KEY=...                        # the project's key (or CLAUDE_CODE_OAUTH_TOKEN)
```

### Sandbox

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

## Contribute from a project

```bash
cd my-project
mkdir -p .crowdbench/cases
echo "contributor: my-project" > .crowdbench/config.yaml   # + maxEgress: metrics|judgment|diff|transcript
$EDITOR .crowdbench/cases/my-case.yaml                      # see docs/design.md#case-the-project-side-baseline
echo ".crowdbench/local/" >> .gitignore

crowd list                         # open evals, my cases, trials still missing
crowd check my-case --sandbox os  # initial state must fail, reference must pass
crowd contribute <eval-id>         # run missing trials (asks how to sandbox them)
crowd contribute <eval-id> --rerun <run-id>  # redo a trial that broke for outside reasons (e.g. sleep)
crowd serve                        # dashboard on http://127.0.0.1:4700
crowd site --out .demo/site        # public page: skills listed in the registry's site.yaml, scores only
cd $CROWDBENCH_REGISTRY && git add results && git commit -m "results: my-project" && git push
```

Iterate on a skill locally without publishing:

```bash
crowd run --case my-case --candidate my-candidate --trials 3 --sandbox os
```

## Skill: turn a conversation into an eval

[`skills/crowdbench-from-conversation`](skills/crowdbench-from-conversation/SKILL.md) is a
Claude Code skill that turns a finished conversation (the current one or a past
session) into a CrowdBench case: it reconstructs a self-contained task from the
user's messages and corrections, pins the start and reference commits, sets up
checks the agent never sees and judge criteria, and validates with `crowd check`.

Install it for yourself, or share it with a project's team (run from the CrowdBench repo root):

```bash
ln -s "$PWD/skills/crowdbench-from-conversation" ~/.claude/skills/crowdbench-from-conversation   # all your projects
cp -R skills/crowdbench-from-conversation my-project/.claude/skills/                        # committed with a project
```

Then, at the end of a session: *"make an eval from this conversation"*.

## Skill: build a case for a registry skill

[`skills/crowdbench-case-for-skill`](skills/crowdbench-case-for-skill/SKILL.md) goes the other way: it
takes a skill from the registry, finds the open eval that compares it, judges
whether the current project has real work where the skill could make a
difference (in its history, or a task it needs), and only then builds the
case and validates it with `crowd check`. Install it like the one above, then:
*"is this project relevant for the laya skill on CrowdBench?"*.

## Try the demo

```bash
mkdir -p .demo && cp -R examples/registry .demo/registry
examples/demo-project/create.sh "$PWD/.demo/demo-project" demo
cd .demo/demo-project && CROWDBENCH_REGISTRY=../registry ../../bin/crowd list
```

With `--sandbox docker` on macOS, the project must be under `$HOME` (trial directories are created in its `.crowdbench/local/work/`): Colima only mounts the home directory.
