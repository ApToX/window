---
name: run-window
description: Start, check and stop the Window stack (4 NestJS services + React UI, Postgres, RabbitMQ) either locally with hot reload or fully in Docker, and feed it data with the endpoint simulator. Use when asked to run, start, launch, boot or restart the app, the backend, the UI or the Docker stack, before e2e/perf tests, or before taking screenshots.
---

# Run Window locally or on Docker

Two modes. They use the **same host ports** (3000, 4000, 5432, 5672), so run one at a time.

| Mode                | UI                    | API                       | When                                  |
| ------------------- | --------------------- | ------------------------- | ------------------------------------- |
| Local (hot reload)  | http://localhost:5173 | http://localhost:3000/api | Editing code                          |
| Docker (prod build) | http://localhost:8080 | http://localhost:3000/api | e2e, perf, "does the real build work" |

RabbitMQ UI: http://localhost:15672 (window / window). TCP endpoint port: 4000.

## 0. Check what is already running

Other agents may have a stack up. Reuse it rather than restarting it.

```bash
docker compose ps -a --format '{{.Service}} {{.Status}}'
curl -s -o /dev/null -w "gateway %{http_code}\n" http://127.0.0.1:3000/api/health/ready
curl -s -o /dev/null -w "vite %{http_code}\n" http://127.0.0.1:5173
```

Also run `preview_list`: local services started by any session show up there.

- `api-gateway`/`web` containers `Up` → Docker mode is running.
- Services in `preview_list` (or gateway answers while only `postgres`/`rabbitmq` are `Up`) → local mode is running.
- Gateway `503` → it runs but lost RabbitMQ; check whether `postgres`/`rabbitmq` show `Exited` and run `npm run infra:up`. Someone may have stopped them on purpose, so check `docker events --since 10m --until 0s` and mention it to the user.
- Gateway `000` → nothing on :3000.

## 1. Local mode

1. `npm install` if `node_modules` is missing (its postinstall builds `libs/*`). Node >= 22.22.2.
2. Infra: `npm run infra:up` (Postgres + RabbitMQ, detached). Wait until `docker compose ps` shows both `healthy`.
3. Backend: four `preview_start` calls, in parallel: `state-manager` (:3001), `hash-analyzer` (:3002), `tcp-commander` (:3003 + TCP :4000), `api-gateway` (:3000).
4. UI: `preview_start {name: "web"}` (Vite :5173, proxies `/api` to :3000).
5. Ready when `curl -sf http://127.0.0.1:3000/api/health/ready` returns 200 (the others: `:300N/health/ready`). Errors: `preview_logs {serverId, level: "error"}`, one serverId per service.

Configs live in `.claude/launch.json`. Never start servers with Bash; use `preview_start`.

Gotchas:

- Don't run `npm run dev:backend` through `preview_start`: it injects `PORT=<config port>` into the environment, so all four services try to bind the same port and three die with `EADDRINUSE`. That's why the configs are per service.
- On this machine WSL's `wslrelay` also listens on `[::1]:5432` and `[::1]:5672`, and Node resolves `localhost` to `::1` first. A service then hangs after "Mapped ... route" and never listens. The launch configs pin `DATABASE_URL`/`RABBITMQ_URL` to `127.0.0.1`; do the same in any manual run.
- After editing `libs/*`, run `npm run build:libs`; services read `libs/*/dist`, and `nest start --watch` won't notice.
- New migrations run on service start; restart the service (`preview_stop` + `preview_start`) if watch mode didn't.
- A service crash-looping on `ECONNREFUSED 5672/5432` means infra isn't healthy yet.

## 2. Docker mode

Stop local services first (`preview_list` → `preview_stop` each) — ports collide. The `infra:up` containers are part of the same compose project and get reused.

Interactive: `preview_start {name: "docker"}` (runs `docker compose up --build` in the foreground, opens :8080).

Detached (e2e, or when nothing needs the logs):

```bash
docker compose up -d --build
docker compose ps        # wait for every service to be healthy
```

Common operations:

```bash
docker compose up -d --build web               # rebuild one service after a change
docker compose logs -f --tail=100 state-manager
docker compose up -d --build --scale hash-analyzer=3
docker compose down                            # stop, keep data
```

`npm run docker:down` runs `docker compose down -v` and **deletes the Postgres and RabbitMQ volumes**. Ask the user before running it.

## 3. Data: the endpoint simulator

A fresh stack is empty. The simulator connects fake endpoints over TCP and reports scans over REST, some with known-malicious hashes, some flaky.

```bash
npm run simulate                                    # works against either mode (localhost:3000 / :4000)
ENDPOINTS=3 INTERVAL_MS=5000 npm run simulate       # smaller, faster
ONCE=1 npm run simulate                             # one round, then exit
docker compose --profile simulator up -d endpoint-simulator   # inside Docker, 8 endpoints
```

Run `npm run simulate` with `run_in_background: true`. **Keep it off for e2e tests** (`npm run test:e2e` expects a quiet stack; see CLAUDE.md).

## 4. Stop

- Local: `preview_stop` each server; `docker compose stop postgres rabbitmq` to stop infra.
- Docker: `docker compose down` (or `preview_stop` if started with `preview_start`).
- Leave a stack running if another agent might be using it; say so to the user instead.
