---
name: crowdbench-case-for-skill
description: Take a skill from the CrowdBench registry, judge whether the current project is a relevant place to measure it, and if so build the project's CrowdBench case for the eval that compares it, from a task found in the project's history or one it genuinely needs. Use when the user asks to contribute to CrowdBench, to "evaluate skill X on this project", whether this repo is relevant for a CrowdBench skill or eval, or to create a case for a registry skill or eval.
---

# Case for a registry skill

The registry holds skills under test, the candidates that use them and the
evals that compare those candidates. An eval only measures something once
projects bind it to real work through **cases**. This skill starts from a
registry skill, decides honestly whether this project has such work, and
if it does, turns it into a case. CrowdBench's design is in `docs/design.md` of
the CrowdBench repo.

What you produce, only if the project is relevant:

| File | Where | Shared? |
|---|---|---|
| Case `.crowdbench/cases/<id>.yaml` | this project | Never leaves the machine |
| `.crowdbench/config.yaml` (if missing) | this project | No |
| Checks, if needed: `.crowdbench/checks/<id>/` | this project | No |

This skill never edits the registry: the evals and candidates are given. If no
eval fits, say so and stop (step 2).

File formats and CLI: [references/crowdbench-formats.md](references/crowdbench-formats.md).

Work through the steps in order. Stop at step 3 if the project isn't relevant.
Show the user the draft (step 6) before writing anything, and ask before
creating branches or commits in their repo.

## 1. Get the skill

The registry clone is `$CROWDBENCH_REGISTRY` (ask for its path if unset). Pull it
first (`git -C "$CROWDBENCH_REGISTRY" pull --ff-only`) so you see the current evals.

```bash
ls "$CROWDBENCH_REGISTRY"/skills/*/                           # skills and their versions
grep -rl '<name>@' "$CROWDBENCH_REGISTRY"/candidates/        # candidates that use a skill
crowd list --all                                         # evals, their candidates and my coverage
```

If the user named no skill, list them with one line each (from the `description`
of each `SKILL.md`) and let them pick. If they named an eval instead, use the
skills of its candidates.

Read the skill fully: `SKILL.md` and whatever it references. You need to know
what it claims to improve (the tasks, stacks and traps it covers), because
that is what the case must exercise.

## 2. Find the eval that measures it

Evals whose `candidates` include a candidate using this skill. Keep those with
`status: open` (contributions to closed evals are refused). Read each one: the
`prompt` (the job), its `vars`, its evaluators and `passThreshold`.

- **None open**: there is nothing to contribute to. Tell the user; a new eval
  is a registry change (a PR), not this skill's job. Stop.
- **Several**: assess each in step 3; one case = one eval.

Note the eval's grading constraint now: if its command evaluators carry enough
weight that the judge alone can't reach `passThreshold`, the case needs a
`test` that fails before the work and passes after it.

## 3. Is this project relevant?

A case is worth having only if the task is **real for this project** and
**the skill can plausibly make a difference** on it. Look for evidence, not
keywords:

1. **The job fits**: the eval's prompt, with this project's `vars` filled in,
   describes something that was done here or genuinely needs doing here. Map
   each `{{var}}` to a concrete value from the repo. If a var can only be
   filled with something invented, the job doesn't fit.
2. **A task to anchor it**, best first:
   - **In the history**: commits where this job was done. Search
     `git log --oneline --all -i --grep=<terms>`, `git log -- <paths>`, and the
     files the skill's domain touches. A good range is self-contained, has a
     clear parent, and ideally added tests.
   - **Needed now**: an open issue, a TODO or a gap the user confirms is real.
     This has no reference solution yet: someone must write one (step 5).
3. **The skill has something to offer**: the task touches what the skill
   covers (its tools, APIs, traps). A task any competent agent does the same
   with or without the skill measures nothing for it.
4. **It can run here**: the toolchain the tests need is available to the chosen
   sandbox (see the formats reference), and setup doesn't need secrets or
   services the trial can't reach.

Check the start state doesn't give the answer away: if the repo at
`initialState` already contains the skill (`.claude/skills/<name>/`) or a
`CLAUDE.md`/docs that spell out what the skill teaches, the baseline candidate
gets it too and the comparison is void. Pick an earlier commit or drop the
task.

Report to the user: **relevant / weak / not relevant**, with the evidence
(candidate commits or the needed task, how each var would be filled, what the
skill brings, any blocker). If it's not relevant, say why and stop: a forced
case is noise in everyone's results. If it's weak, let the user decide.

## 4. Pin the start and the reference

- **From history**: `initialState` = the parent of the first commit of the
  range; `endState.ref` = the last commit of the range (after fixes and
  review, not a first attempt; prefer the merged commit over a branch that
  may be deleted). Check `git diff --stat <initial> <ref>` covers this job only;
  unrelated changes go in `expected` as out of scope, or pick tighter commits.
- **Needed now**: `initialState` = the current commit (uncommitted work won't be
  in the replay: ask the user to commit it). The reference is written in step 5.

Use full SHAs.

## 5. Write the vars, the grading and the reference

**Vars.** The agent receives the eval's prompt with the case's `vars` filled in.
Write them as the project's developer would state the task: the repo's names,
paths, domain and constraints, self-contained (the agent can't ask questions).
Name what the user or the original work required; never how to do it, and never
code from `ref`. Hints about the approach are exactly what the skill is being
compared on. Render the prompt and read it as the agent would.

**Expected and criteria** (seen only by the judge): concrete must / credit /
not-graded points drawn from the reference and from what the project cares
about. Nothing the rendered prompt doesn't ask for or clearly imply. If the
eval's judge has `criteria`, write the must and credit points as case
`endState.criteria` (short `name`, `description` if needed, weight 2 for musts,
0.5 for credit) so results show which ones each run missed; keep context and
not-graded points in `expected`.

**Grading**, deterministic first:

1. Tests added at `ref` that fail at `initialState` and pass at `ref`: copy
   them to `.crowdbench/checks/<case-id>/` (injected after the agent stops,
   never in its workspace) and put the command running just those in `test`.
2. No such tests: propose writing them in `.crowdbench/checks/<case-id>/`, test
   observable behavior so another correct implementation passes too.
3. **Needed-now task**: the reference and its tests don't exist. The user (or
   you, with them, on `crowdbench/<case-id>` from `initialState`) writes the
   reference solution and its tests. Do it **without this skill's guidance**
   where you can, or at least say it was used: a reference shaped by the skill
   makes the judge favor it.
4. Nothing testable: rely on the judge, if the eval's weights allow reaching
   `passThreshold` without the command evaluator. Otherwise the case can't
   pass and isn't worth adding.

Tests must be robust: no network, no wall-clock or random dependencies, no
reliance on file names the agent is likely to choose differently.

**Setup** installs dependencies (`npm ci`, …) so agent time measures the task.

## 6. Show the draft, then write the files

Show the user, in one message: the eval and the skill it measures, the rendered
prompt, the two commits with the diff stat, the grading plan (checks,
test command, judge criteria), and the egress level (default `metrics`: only
numbers leave the machine). Adjust according to their answer, then write:

- `.crowdbench/config.yaml` if missing. **Contributor** defaults to the project's GitHub
  repository, `owner/repo` from `git remote get-url origin`, lowercased. Ask
  only when there is no GitHub remote. Add `.crowdbench/local/` to `.gitignore`;
- `.crowdbench/cases/<id>.yaml`, with `eval: <eval-id>` (pin `@<version>` only if
  the user wants the case tied to this version).

## 7. Validate

```bash
crowd validate                           # schemas, eval binding, vars
crowd check <case-id> --sandbox <mode>   # initial state must fail, reference must pass
```

`--sandbox os|docker|none` is the user's call: ask which mode, never choose it.
Without the flag the CLI prompts, which fails with no terminal.

If `check` fails:
- *initial state already passes*: the tests don't cover the change. Tighten them.
- *reference fails*: wrong `ref`, missing `setup`, a `test` running more than
  the checks, or a toolchain the sandbox can't reach.

Then tell the user how to contribute, and that it runs every candidate and
costs money: `crowd contribute <eval-id> --dry-run` to see the plan, then
without `--dry-run` (with `--sandbox <mode>`), then commit and push `results/`
in the registry clone. Offer, don't impose, one trial of the baseline first
(`crowd run --case <id> --candidate <baseline> --sandbox <mode>`) to confirm
the task is solvable and not trivial.

## Done when

- [ ] the relevance verdict was given with evidence, and the user agreed to go on;
- [ ] the start state doesn't contain the skill or its knowledge;
- [ ] every var is filled from the real project, and the rendered prompt leaks nothing from `ref`;
- [ ] `initialState` and `endState.ref` are full, durable SHAs;
- [ ] grading can reach `passThreshold`, deterministically where possible;
- [ ] `crowd check` passes;
- [ ] the user knows what's left: commit the case (and any `crowdbench/<id>` branch), contribute runs, push results.
