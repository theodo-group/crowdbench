# eval-net

Distributed evals of skills/agents/harnesses/models. Design: `docs/design.md` — keep it in sync with the code.

## Environment

Container-first: never run `npm`/`node`/tests on the host. Colima must be running (`colima status`).

```bash
docker compose build dev                               # after dependency / Dockerfile changes
docker compose run --rm -T dev npm run typecheck
docker compose run --rm -T dev npm test
docker build --target runtime -t eval-net:latest .     # image used by bin/evalnet
```

- Base image: official `node:22.14.0-bookworm-slim` (pinned) + git + Claude Code (`CLAUDE_CODE_VERSION` build arg). No DHI images.
- `bin/evalnet` is the host entry point: it runs the CLI in `eval-net:latest`, mounting the project read-only
  (except `.evalnet/local/`) and `$EVALNET_REGISTRY` read-write.
- Mounted paths must be under `$HOME` (Colima only mounts home); use `.demo/` (gitignored) for manual runs, not /tmp.
- Dashboard: `bin/evalnet serve` publishes on `127.0.0.1:4700`, routed by portless as https://localhost
  (`portless alias evalnet 4700`).

## Code map

- `src/schema.ts` — zod schemas (Eval, Candidate, Case, ProjectConfig) and the Result type.
- `src/runner.ts` — trial lifecycle (prepare → setup → agent → diff → hidden files → evaluate), case self-check, egress filtering.
- `src/workspace.ts` — history-free workspaces via `git archive`, diffs, hidden-file injection.
- `src/harness/` — adapters (`claude-code.ts`); add new harnesses to `ADAPTERS` in `runner.ts`.
- `src/evaluators/` — `command` and `llm-judge`.
- `src/stats.ts` — aggregation (incl. skill use rate: did the agent actually load the skill?); compiled to `dist/stats.js` and imported by `dashboard/index.html` in the browser,
  so it must stay dependency-free (type-only imports).
- `skills/eval-from-conversation/` — shareable Claude Code skill; keep `references/eval-net-formats.md` in sync with `src/schema.ts`.
- Tests use a fake harness (`test/runner.test.ts`); they never call a model.
