---
name: crowdbench-from-conversation
description: Turn a Claude Code conversation (the current one or a past session) into a CrowdBench case, plus a registry eval if none fits, so the task can be replayed to compare skills, models and harnesses. Use when the user asks to make an eval, benchmark, test case or regression case from "this conversation", "this session", "what we just did", or a task an agent struggled with.
---

# Eval from conversation

A finished conversation is a real task with a known good outcome: the starting
commit, what the developer asked (including the corrections they had to make),
and the commit they accepted. This skill turns that into a CrowdBench **case** that any candidate agent
can be replayed against, with grading that doesn't depend on the original
agent. CrowdBench's design is in `docs/design.md` of the CrowdBench repo.

What you produce:

| File | Where | Shared? |
|---|---|---|
| Case `.crowdbench/cases/<id>.yaml` | this project | Never leaves the machine |
| `.crowdbench/config.yaml` (if missing) | this project | No |
| Checks, if needed: `.crowdbench/checks/<id>/` | this project | No |
| Eval `evals/<id>.yaml` (only if no existing eval fits) | registry clone | Yes: every contributor sees it |

File formats and CLI: [references/crowdbench-formats.md](references/crowdbench-formats.md).

Work through the steps in order. Show the user the draft (step 6) before
writing anything, and ask before creating branches or commits in their repo.

## 1. Find the conversation

- **This conversation**: you have it in context, but early turns may have been
  compacted. Still run the extractor on `current` to get exact timestamps,
  commits and the user's wording.
- **A past one**: list sessions and let the user pick.

```bash
# <skill-dir> is this skill's base directory, shown when the skill loads
python3 <skill-dir>/scripts/session.py list                # recent sessions of this project
python3 <skill-dir>/scripts/session.py extract current     # or a session id prefix / .jsonl path
```

The script is read-only and uses only the Python standard library.

The extract gives: start/end times, the last commit before the session, commits
made during it, every human message in order (including ones sent mid-turn),
files the agent edited, test commands it ran, skills it loaded, and its last
message. Read all human messages: they are the raw material of the task.

If the conversation contains several unrelated tasks, ask which one to capture.
One case = one task.

## 2. Pin the start and the reference solution

- **initialState**: the commit the work started from. Usually the extractor's
  "last commit before the session". If the user had uncommitted work at that
  point, the agent in the replay won't have it: pick a commit that includes it,
  or ask the user to commit it.
- **endState.ref**: the commit the user accepted as done. Prefer the final
  state after the user's corrections, not the agent's first attempt. If the
  work is uncommitted, ask the user to commit it (or to point at the commit
  where it landed, e.g. after review or a squash-merge).

Use full SHAs. Both commits must stay reachable: warn if the ref only exists on
a branch that is likely to be deleted after merge, and prefer the merged commit.

Check the diff between them (`git diff --stat <initial> <ref>`) matches what
the conversation was about. Unrelated changes in that range make the reference
noisy: mention them in `expected` as out of scope, or pick tighter commits.

## 3. Write the task as the agent will receive it

The replayed agent can't ask questions and has not seen the conversation.
Write one self-contained instruction that a competent developer new to the
repo could act on:

- Start from the user's first request, then **fold in every clarification and
  correction** they gave later ("no, keep the old endpoint", "use the existing
  helper"). Corrections are exactly what a better agent should get right
  without being told, but *requirements* discovered along the way belong in
  the task, or the eval tests mind-reading.
- Replace references to the conversation ("as discussed", "the file I pasted",
  "like before") with the actual content. Inline pasted snippets or error
  messages the user provided.
- Name files, commands and constraints the user named. Don't add ones they
  didn't: describing *how* to solve it turns a hard eval into an easy one.
- **Never leak the solution**: no code from the reference commit, no function
  bodies, no check contents.
- Keep the user's intent and tone of request; it's a real task, not a spec.

Separately, write down the **quality criteria** the conversation revealed: every
time the user pushed back, asked for a redo or rejected an approach, there is
a criterion ("must not change the public API", "reuse `formatMoney`", "no new
dependencies"). Only the judge sees them. If the eval's judge has `criteria`, make
each one a case criterion (`endState.criteria`: a short `name`, a `description`
if needed, weight 2 for must-haves and 0.5 for nice-to-haves), so results show
which ones each run missed; otherwise they go into the case's `expected`. Context
the judge needs, and what must not be graded, stays in `expected`.

Keep the task and `expected` consistent: the judge must not grade on anything
the task doesn't ask for or clearly imply. If the user required something
(e.g. "add tests"), it belongs in the task text too; otherwise leave it out of
`expected`.

The agent receives the eval's prompt with the case's `vars` filled in. So split
the task: the job itself goes in the eval prompt, the same for every case, and
what depends on this repo (names, paths, the domain, the user's specifics) goes
in `vars`. Check that the rendered prompt still carries every requirement you
grade on.

## 4. Decide how a run is graded

Deterministic checks first, the LLM judge for the rest.

1. **Tests added or changed at `ref`** that fail at `initialState` and pass at
   `ref` are ideal. Put a copy in `.crowdbench/checks/<case-id>/`: CrowdBench
   copies that directory into the workspace only after the agent finishes, so the
   agent can't see them or game them (`.crowdbench/` is never in its workspace).
   Put the command that runs *just those tests* in the case's `test`; relative
   imports must reach the repo from `.crowdbench/checks/<case-id>/`, or the
   command copies the files where the suite expects them.
2. **No such tests**: propose writing them in `.crowdbench/checks/<case-id>/`
   (they are visible and editable there, no branch needed), verify they pass at
   `ref` and fail at `initialState`. Test observable behavior, not the
   reference's internal structure: a different correct implementation must pass too.
3. **Nothing testable** (docs, refactors, UI tone): rely on the judge. Make
   `expected` concrete and checkable, and keep the eval's `passThreshold`
   reachable through the judge's weight.

Make the tests robust: no network, no wall-clock or random dependencies, no
reliance on files the agent is likely to rename. A flaky test turns the eval into noise.

## 5. Pick or create the eval

Look at the registry (`$CROWDBENCH_REGISTRY/evals/`, `crowd list --all`):

- **Reuse** an eval whose prompt states the same job with placeholders this
  repo can fill. This is the common case: an eval is a job, cases are the repos
  and contexts it's done in. Match its `vars` exactly.
- **Create** one only when no eval fits, usually because the user wants to
  compare specific candidates (a skill's versions) on this kind of task. The
  prompt states the job in a sentence or two, with `{{placeholders}}` for what
  changes from repo to repo. Never a bare `{{task}}`: the eval would have no job
  of its own and every case would test something different. Don't put hints
  about how to do it well in the prompt: that's what the skills are compared on.
  The eval file is shared with every contributor, so project names, paths and
  project-specific criteria stay in the case. Give the judge a `criteria` list
  rather than one `rubric`: one short, generic check per item (e.g. "Reuses
  existing helpers"), so results show which ones each run missed. Leave `run`
  out of command evaluators so they run the case's `test`. Ask which candidates to
  compare and which is the baseline. List existing ones in
  `$CROWDBENCH_REGISTRY/candidates/` (subfolders included), and create candidate
  files for new skill versions if needed, next to the skill's other candidates. Start with `status: open`, `version: 1`.

Never edit an existing eval's prompt, evaluators or threshold without bumping
its `version`: that would silently mix incomparable results.

## 6. Show the draft, then write the files

Show the user, in one message: the task text, the two commits with the diff
stat, the grading plan (checks, test command, judge criteria), the eval
you're reusing or creating, and the egress level (default `metrics`; say what
it means). Adjust according to their answer, then write:

- `.crowdbench/config.yaml` if missing. **Contributor** defaults to the project's GitHub
  repository, `owner/repo` from `git remote get-url origin`, lowercased (e.g. `marekkalnik/MarekAI`
  → `marekkalnik/marekai`). Ask only when there is no GitHub remote
  and `.crowdbench/local/` in `.gitignore`;
- `.crowdbench/cases/<id>.yaml`;
- `.crowdbench/checks/<id>/`, if the grading needs files the agent mustn't see;
- the eval (and candidates) in the registry clone, if created.

## 7. Validate

```bash
crowd validate            # schemas, eval/candidate references, case vars
crowd check <case-id> --sandbox <mode>   # initial state must fail, reference must pass
```

`check` and `run` execute commands from the case and the eval, so they need
`--sandbox os|docker|none`. That is the user's call: ask which mode, never
choose it yourself. Without the flag the CLI prompts, which fails with no terminal.

If `check` fails:
- *initial state already passes*: the tests don't cover the change. Tighten them.
- *reference fails*: wrong `ref`, missing `setup` (dependencies), a test command
  that runs more than the checks, or a toolchain the sandbox can't reach
  (`sandbox.allowRead`/`allowedDomains` for `os`, the image for `docker`; see
  the formats reference).

Offer, don't impose, one real trial to confirm the task is solvable and
not trivial: `crowd run --case <id> --candidate <baseline> --sandbox <mode>` (it calls the
model and costs money). A task every candidate aces or fails tells nothing.
Several runs per candidate are needed before comparing.

## Done when

- [ ] the task is self-contained, faithful to the conversation, and leaks nothing from `ref`;
- [ ] `initialState` and `endState.ref` are full, durable SHAs;
- [ ] grading is deterministic where possible, and `expected` captures the user's corrections without asking for anything the task doesn't;
- [ ] `crowd check` passes;
- [ ] shared files (eval, candidates) contain nothing project-specific;
- [ ] the user knows what's left: commit the case, open a registry PR for a new eval, contribute runs.
