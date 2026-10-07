# CrowdBench

Distributed evals of skills/agents/harnesses/models. Design: `docs/design.md` — keep it in sync with the code.

## Environment

Container-first: never run `npm`/`node`/tests on the host. Colima must be running (`colima status`).

```bash
docker compose build dev                               # after dependency / Dockerfile changes
docker compose run --rm -T dev npm run typecheck
docker compose run --rm -T dev npm test
docker build --target runtime -t crowdbench:latest .     # image used by --sandbox docker
```

- Base image: official `node:22.14.0-bookworm-slim` (pinned) + git + Claude Code (`CLAUDE_CODE_VERSION` build arg). No DHI images.
- The shipped CLI is host-native (`bin/crowd` → `dist/cli.js`); development still happens in the container.
- `check`/`run`/`contribute` need `--sandbox os|docker|none` or ask for it: a conscious choice, never defaulted.
  `docker` runs each command (setup, agent, evaluators, judge) in its own `crowdbench:latest` container that mounts
  only the trial dir, under `<project>/.crowdbench/local/work/` (so under `$HOME` for Colima); the CLI stays on the host
  and the project is never mounted. Use `.demo/` (gitignored) for manual runs, not /tmp.
- `--sandbox os` can't run inside a container (no user namespaces): test it on the host.
- Dashboard: `bin/crowd serve` listens on `127.0.0.1:4700`, routed by portless as https://localhost
  (`portless alias crowdbench 4700`).
- Hosted dashboard: Cloud Run in GCP `GCP_PROJECT`, behind IAP, deployed by crowdbench-registry — see the
  `hosted-dashboard` project skill (`.claude/skills/hosted-dashboard/`).

## Code map

- `src/schema.ts` — zod schemas (Eval, Candidate, Case, ProjectConfig) and the Result type.
- `src/runner.ts` — trial lifecycle (prepare → setup → agent → diff → inject checks → evaluate), case self-check, egress filtering.
- `src/sandbox.ts` — sandbox modes; confines the agent, command evaluators and judge (not setup) to the trial dir.
  `src/docker.ts` — `--sandbox docker`: one container per confined command.
- `src/workspace.ts` — history-free workspaces via `git archive`, diffs, `.crowdbench/` stripped from workspaces, case checks injected after the agent.
- `src/harness/` — adapters (`claude-code.ts`); add new harnesses to `ADAPTERS` in `runner.ts`.
- `src/evaluators/` — `command` and `llm-judge`.
- `src/stats.ts` — aggregation (incl. skill use rate: did the agent actually load the skill?); compiled to `dist/stats.js` and imported by `dashboard/index.html` in the browser,
  so it must stay dependency-free (type-only imports).
- `src/site.ts` + `site/index.html` — public marketing page (`crowd site`): only what the registry's `site.yaml` lists,
  rendered from an allowlisted view (no ids, contributors, prompts, rubrics, skill files).
- `skills/` — shareable Claude Code skills: `crowdbench-from-conversation` (case from a session), `crowdbench-case-for-skill` (case for a
  registry skill, if the project is relevant). Keep their identical `references/crowdbench-formats.md` in sync with `src/schema.ts` (a test compares the copies).
- Tests use a fake harness (`test/runner.test.ts`); they never call a model.
