# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Working alongside other agents

- Multiple agents may be working simultaneously. If you see build errors in files you did NOT edit, do not try to fix them. Wait 30 seconds and retry the build - the other agent is likely mid-edit.
- Don't share browser automation sessions. Each agent that drives a browser (e2e tests, UI checks, scraping) uses its own isolated browser instance/profile. If a browser is already in use by another agent, wait for it instead of taking it over. When running Playwright in parallel with another agent, give your run its own output dir (`npx playwright test --output <dir>`) so traces and screenshots in `e2e/test-results` don't collide.
- Use a git worktree for risky work or anything touching shared code (`libs/*`, `libs/contracts` especially, root configs, `docker-compose.yml`). The user reviews the diff and merges manually; don't merge worktree branches yourself. Run `npm install` inside a new worktree: otherwise `@window/*` imports resolve up the tree to the main checkout's `node_modules` and its built `libs/*/dist`, not the worktree's.

## Commands

npm workspaces monorepo (Node >= 22). Workspace names: `@window/{api-gateway,state-manager,hash-analyzer,tcp-commander,web,e2e,load,contracts,messaging,database}`.

```bash
npm install                 # also builds libs (postinstall -> build:libs)
npm run infra:up            # Postgres + RabbitMQ in Docker
npm run dev                 # all 4 services + web (vite on :5173, proxies /api -> :3000)
npm run simulate            # endpoint-simulator test client (REST + TCP)
docker compose up --build   # whole stack: UI :8080, API :3000/api, TCP :4000, RabbitMQ UI :15672 (window/window)

npm run lint                # eslint . (flat config, prettier-compatible)
npm run format:check
npm run typecheck
npm run build

npm test                    # unit + integration in every workspace
npm run test:unit           # src/**/*.spec.ts (+ apps/web/src/**/*.test.tsx)
npm run test:int            # test/**/*.int-spec.ts
npm run test:unit -w @window/state-manager
npm test -w @window/state-manager -- scan-events.consumer                # single file (filename filter)
npm test -w @window/state-manager -- scan-events.consumer -t "test name" # single test by name
```

- **Libs are consumed from `dist/`.** After editing anything in `libs/*`, run `npm run build:libs` or the services keep using the old build.
- Integration tests need no Docker: Postgres is in-process PGlite (`createInProcessDatabase()` from `@window/database/testing`). The one exception is the RabbitMQ test in `libs/messaging`, skipped unless `RABBITMQ_URL` is set: `RABBITMQ_URL=amqp://window:window@localhost:5672 npm run test:int -w @window/messaging`. Tests that need a real Postgres server (`*-concurrency.int-spec.ts`, `connection-loss.int-spec.ts`; `createServerDatabase()`) run only with `POSTGRES_SERVER_URL` set (each test creates and drops its own database), since PGlite has one connection and cannot drop it.
- Service tests use `unplugin-swc` so Nest's `emitDecoratorMetadata` works under Vitest; keep it in any new service `vitest.config.ts`.
- E2E (Playwright) runs against the Docker stack with the simulator **off**: `docker compose up -d --build`, `npm run install-browsers -w @window/e2e`, `npm run test:e2e`. Targets via `E2E_BASE_URL`, `E2E_TCP_HOST`, `E2E_TCP_PORT`. Tests create fresh endpoint UUIDs, so they can share a stack.
- `npm run stress` (`tools/stress/hash-list.mjs`) is not part of `npm test`; use a throwaway stack (`--scale hash-analyzer=3`).
- `npm run chaos` (`tools/chaos/chaos.mjs`) kills, restarts and freezes containers under endpoint traffic, then checks nothing was lost or stuck; throwaway stack only (`SEED` replays a fault sequence).
- `npm run test:load` (`load/`, k6) runs `load/tests/mixed.ts` in the `grafana/k6` image (Compose profile `load`, `--no-deps`) against the running stack; `PROFILE=smoke|load|stress|soak` (default `smoke`), `npm run test:load:smoke` for a quick check. Not part of `npm test`; throwaway stack with the simulator off. k6 runs the `.ts` files itself, so imports inside `load/` keep their `.ts` extension, and `@window/contracts` may be imported for types only (`import type`).
- `npm run test:perf` (`e2e/perf/`, own config `playwright.perf.config.ts`, one worker) measures the UI's CPU, frames, memory and network against the Docker stack; not part of `npm test` or `test:e2e`. Don't run it alongside other browser or load work: it measures CPU.
- CI (`.github/workflows/ci.yml`) runs on every PR to `dev` and push to `dev`: `static` (`npm ci`, lint, format:check, typecheck, build, `npm audit --omit=dev --audit-level=high`), `test` (`npm test` with `POSTGRES_SERVER_URL` and `RABBITMQ_URL` set against Compose's Postgres and RabbitMQ, so the real-server tests run), then `e2e` (whole Docker stack + `npm run test:e2e`). Run it locally with `npx run-local-ci run --workflow .github/workflows/ci.yml` (about 30 min; Linux or macOS with Docker, on Windows inside a WSL2 distro with its own Docker Engine and a clone in the Linux filesystem; needs ports 5432, 5672, 15672, 3000, 4000, 8080 free). `.github/local-ci.Dockerfile` is local-ci's runner image only (adds Compose and port forwards); GitHub ignores it. local-ci ignores `on:` filters, `timeout-minutes` and `concurrency`.
- `package-lock.json` must keep the `linux-x64-gnu` entries for `@swc/core` and `lightningcss`: a lockfile rewritten on Windows can drop them, and `npm ci` on Linux then fails every service test with `Cannot find module '@swc/core-linux-x64-gnu'`. After any lockfile change, check with `grep -c "linux-x64-gnu" package-lock.json`.

## Architecture

Event-driven NestJS microservices over one RabbitMQ topic exchange (`window.events`), one Postgres with a schema per service, and a React + MUI + TanStack Query UI. Full design: `docs/architecture.md` (flows, topology, state, data model, scalability, known limitations). Domain terms: `GLOSSARY.md` (use its canonical words). Hard-to-reverse decisions: `docs/adr/` (add one when a decision is hard to reverse, surprising and a real trade-off). Each service/lib has its own README.

Scan event chain (routing keys):

```
api-gateway (REST) / tcp-commander (TCP) --scan.received--> state-manager --scan.persisted--> hash-analyzer
  --scan.analyzed--> state-manager --threats.detected--> tcp-commander (sends terminate) --elimination.reported--> state-manager
```

Plus `endpoint.connected` / `endpoint.disconnected` / `connections.present` (tcp-commander -> state-manager), `scan.requested` (on-demand scans), and `hashes.updated` on the separate `window.broadcast` exchange (every hash-analyzer instance reloads its in-memory list).

Rules that span files and are easy to break:

- **state-manager is the only writer** of endpoints, scans and threats (schema `state`). Other services publish events; they never write that data. api-gateway has no database: it validates, publishes with broker confirms (202, or 503 on confirm timeout), and proxies reads to state-manager / hash-analyzer (`upstream/`).
- **A service never touches another service's schema** (`state`, `intel` for hash-analyzer, `commander` for tcp-commander).
- **At-least-once delivery, so every handler must be idempotent**: `scanId` / `commandId` primary keys with `ON CONFLICT DO NOTHING`, `analyzed_at IS NULL` guards, forward-only `last_seen_at` / `last_contact_at` (presence moves only `last_seen_at`; endpoint fields follow `last_contact_at`). Failed messages go to `Q.retry` (5 s, 10 attempts) then `Q.parking`, except Postgres-unavailable errors (`isDbUnavailable`, passed as `isDependencyOutage`), which retry without limit; throw `NonRetryableError` (or a permanent DB error, see `isPermanentDbError`) to park at once.
- **DB write + publish must go through the transactional outbox** (`enqueue(tx, schema, key, payload)` inside the same transaction, `OutboxRelay` publishes). Never publish directly after a commit in state-manager or tcp-commander.
- **Contracts are the single source** for event payloads, routing keys, TCP frames and the queue <-> routing-key map (`SUBSCRIPTIONS` in `libs/contracts`). A new event needs: the type in `EventMap`, the routing key, its zod schema in `EVENT_SCHEMAS` (a compile error until added), the `SUBSCRIPTIONS` binding for each consuming queue (`bus.on` throws otherwise), then `npm run build:libs`.
- **Endpoint state (active/unstable/inactive) is computed in SQL at query time**, never stored. TCP connections are leases (`connected_until`, extended by `connections.present` every 30 s, expiring after 90 s).
- tcp-commander persists commands in `commander.commands` until answered (one open `scan` per endpoint; `terminate` delivered at least once). TCP protocol is newline-delimited JSON (`hello`, `scan`, `terminate`, `terminate_result`); scan answers come back over REST with `commandId`.

Service layout (every service the same): `main.ts` bootstrap only; `config/` typed `registerAs` configs injected via `<name>Config.KEY`; `database/` async provider that runs migrations before anything injects the DB; `messaging/`; `health/`; one module per feature. Consumers register handlers in `onModuleInit`; `MessagingModule` calls `bus.start()` in `onApplicationBootstrap`. Migrations are `{id, sql}`, ids sort and are never renamed once shipped.

Web (`apps/web/src`): `app/` shell, `features/<name>/` (`api.ts`, `hooks.ts`, page, `components/`), `shared/`. Features import only from `shared/`, never from each other or from `app/`.

## Conventions

- Conventional commits with scope: `feat(web): ...`, `fix(scans): ...`, `test(e2e): ...`, `docs(repo): ...`. PRs target `dev`.
- Prettier (`.prettierrc`) + ESLint; `noUnusedLocals`/`noUnusedParameters` are on.
- `docs/requirements.md` lists the task, clarified questions and open assumptions; update it when behavior changes one of them.

## Pull requests

- Write the Problem section for a reader who does not know the code. Open with a short **Background** that explains the few terms the problems use. State each problem as a bold consequence ("After a reconnect, an ack could delete the wrong message"), then numbered steps with concrete actors (message A, message B; endpoint A).
- A description states only what the base branch really did. Check each "before" claim against the base before writing it.
- Keep the description true to the branch head: when a commit changes tests, behavior or a merge, update Evidence, Behaviour changes and Merge notes in the same push. The PR stands on its own: no rebase, retarget or branch-history notes and no old SHAs; Merge notes say only what the merger must do.
- A PR shows only its own commits. When its base changes, rebase it onto the new base; when its base merges, retarget it to the branch the base merged into.
- Resolve a review comment by changing the code, then reply on its thread with what changed. Write as one engineer to another who knows the code: short, plain, light markdown (code spans, at most a short list), no headings or tables. When the fix differs from the reviewer's suggestion, give the trade-off and leave the call open with a question.
- Draft review replies and PR comments for the user; post them, or merge a PR, only when asked. Merge one PR at a time.

## Tests

- No test that only restates what the compiler or another test already proves (e.g. a type-only spec for shapes that `typecheck` checks). Before adding a test, name the bug it would catch that no existing test does.

## Comments

- Default to no comment. Keep one only when it gives a reason the code cannot show: a non-obvious constraint, a trade-off, or a library quirk.
- Remove comments that say what a function, type, parameter or line does, that say where a value was validated, that repeat a name in prose, or that restate a trade-off already recorded in `docs/requirements.md`, an ADR or the PR description.
