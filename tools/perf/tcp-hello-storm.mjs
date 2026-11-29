#!/usr/bin/env node
/**
 * Benchmark for a reconnect storm on tcp-commander: N endpoints that all say hello at once.
 *
 * Runs the built EndpointConnectionsService and CommandsRepository in this process against a real
 * Postgres and, with BUS=rabbit (the default), a real RabbitMQ (BUS=noop fakes the publish). A
 * child process opens N connections first, then writes hello on every one of them in one go.
 * DUE_FRACTION of the endpoints have PER_DUE open commands (the first sent a second ago, the rest
 * never sent, all due on hello); every endpoint has HISTORY answered ones.
 *
 * One JSON line per run:
 * - welcomeAllMs / commandsAllMs: from the first hello written until every connection has its
 *   welcome / every due command arrived (measured by the clients);
 * - queries, pgExecMs, pgCpuMs (container cgroup), nodeCpuMs, eldMaxMs / eldP99Ms (this process);
 * - stalledMs: event-loop time spent in stalls longer than 50 ms;
 * - poolWaitingMax: most queries waiting for one of the pool's connections (sampled every 5 ms);
 * - publishP50Ms / publishP95Ms / publishMaxMs: `endpoint.connected` publish -> broker confirm;
 * - correct: every connection got exactly its due commands, once each, in created order;
 * - loneCommandP50Ms / loneCommandP95Ms: after the storm, LONE endpoints with one open command
 *   connect one at a time; hello written -> command frame received.
 *
 *   podman run -d --name pg -e POSTGRES_USER=window -e POSTGRES_PASSWORD=window -p 55461:5432 \
 *     postgres:17-alpine -c shared_preload_libraries=pg_stat_statements
 *   podman run -d --name mq -e RABBITMQ_DEFAULT_USER=window -e RABBITMQ_DEFAULT_PASS=window \
 *     -p 55462:5672 rabbitmq:4.1-management-alpine
 *   npm run build -w @window/tcp-commander
 *   DATABASE_URL=postgres://window:window@localhost:55461/window \
 *     RABBITMQ_URL=amqp://window:window@localhost:55462 PG_CONTAINER=pg MQ_CONTAINER=mq N=10000 \
 *     node tools/perf/tcp-hello-storm.mjs
 *
 * DIST picks another build of services/tcp-commander/dist (to compare two commits). Truncates
 * commander.commands and purges the state-manager queue: use a throwaway database and broker.
 */
import 'reflect-metadata';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Logger } from '@nestjs/common';

const env = process.env;

async function main() {
  const N = Number(env.N ?? 1_000);
  const DUE_FRACTION = Number(env.DUE_FRACTION ?? 0.01);
  const PER_DUE = Number(env.PER_DUE ?? 3);
  const HISTORY = Number(env.HISTORY ?? 5);
  const LONE = Number(env.LONE ?? 20);
  const TIMEOUT_MS = Number(env.TIMEOUT_MS ?? 180_000);
  const dist = resolve(env.DIST ?? 'services/tcp-commander/dist');
  const load = (path) => import(pathToFileURL(resolve(dist, path)).href);

  Logger.overrideLogger(['error', 'warn']);
  const { PgDatabase, migrate } = await import('@window/database');
  const { MessageBus } = await import('@window/messaging');
  const { QUEUE } = await import('@window/contracts');
  const { MIGRATIONS, SCHEMA } = await load('database/migrations.js');
  const { CommandsRepository } = await load('commands/commands.repository.js');
  const { EndpointConnectionsService } = await load('connections/endpoint-connections.service.js');

  const db = new PgDatabase(env.DATABASE_URL ?? 'postgres://window:window@localhost:55461/window');
  await migrate(db, SCHEMA, MIGRATIONS);
  await db.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
  await db.query('TRUNCATE commander.commands');

  const uuids = Array.from({ length: N }, () => randomUUID());
  const dueEndpoints = [...uuids]
    .sort(() => Math.random() - 0.5)
    .slice(0, Math.round(N * DUE_FRACTION));
  await db.query(
    `INSERT INTO commander.commands (id, endpoint_uuid, type, payload, created_at, sent_at, send_count, completed_at)
     SELECT gen_random_uuid(), e, 'scan', '{}', now() - interval '1 day', now() - interval '1 day', 1, now() - interval '1 day'
       FROM unnest($1::uuid[]) e, generate_series(1, $2)`,
    [uuids, HISTORY],
  );
  // Created a second apart, so created order is unambiguous; the first was sent a second ago.
  const dueRows = (
    await db.query(
      `INSERT INTO commander.commands (id, endpoint_uuid, type, payload, created_at, sent_at, send_count)
       SELECT gen_random_uuid(), e, 'terminate',
              jsonb_build_object('scanId', gen_random_uuid(), 'hashes', jsonb_build_array(md5(e::text || i))),
              now() - ($2 - i + 1) * interval '1 second',
              CASE WHEN i = 1 THEN now() - interval '1 second' END,
              CASE WHEN i = 1 THEN 1 ELSE 0 END
         FROM unnest($1::uuid[]) e, generate_series(1, $2) i
       RETURNING id::text AS id, endpoint_uuid::text AS endpoint_uuid, created_at`,
      [dueEndpoints, PER_DUE],
    )
  ).rows.sort((a, b) => a.created_at - b.created_at);
  const expected = {};
  for (const row of dueRows) (expected[row.endpoint_uuid] ??= []).push(row.id);
  await db.query('ANALYZE commander.commands');

  const BUS = env.BUS ?? 'rabbit';
  let bus = { publish: async () => undefined, on: () => undefined, close: async () => undefined };
  if (BUS === 'rabbit') {
    bus = new MessageBus({
      url: env.RABBITMQ_URL ?? 'amqp://window:window@localhost:55462',
      logger: { log() {}, warn: console.warn, error: console.error },
    });
    await bus.start();
    purgeQueue(QUEUE.StateManager);
  }
  const publishMs = [];
  const timedBus = {
    on: () => undefined,
    publish: async (key, payload, options) => {
      const t = performance.now();
      try {
        return await bus.publish(key, payload, options);
      } finally {
        if (key === 'endpoint.connected') publishMs.push(performance.now() - t);
      }
    },
  };

  const config = {
    port: 0,
    tcpPort: 0,
    databaseUrl: '',
    rabbitmqUrl: '',
    sweepIntervalMs: 2_147_483_647,
    resendAfterMs: 60_000,
    presenceIntervalMs: 2_147_483_647,
    presenceLeaseMs: 2_147_483_647,
    maxFrameBytes: 64 * 1024,
    helloTimeoutMs: 600_000,
    idleTimeoutMs: 0,
    maxConnections: N + LONE + 100,
    stallTimeoutMs: 30_000,
  };
  const store = new CommandsRepository(db);
  const server = new EndpointConnectionsService(config, store, timedBus);
  const port = await server.listen(0);

  const clients = fork(fileURLToPath(import.meta.url), ['clients'], {
    env: { ...env, PORT: String(port) },
  });
  const ask = (message) =>
    new Promise((done, fail) => {
      clients.once('message', done);
      clients.once('exit', (code) => fail(new Error(`clients exited with ${code}`)));
      clients.send(message);
    });
  await ask({ uuids, expected, timeoutMs: TIMEOUT_MS });

  const before = await snapshot(db);
  const eld = monitorEventLoopDelay({ resolution: 1 });
  eld.enable();
  let poolWaitingMax = 0;
  // Time the loop spent in stalls over 50 ms; unlike a percentile, it does not depend on how long
  // the storm took.
  let stalledMs = 0;
  let lastTick = performance.now();
  const poolSampler = setInterval(() => {
    poolWaitingMax = Math.max(poolWaitingMax, db['pool'].waitingCount);
    const now = performance.now();
    if (now - lastTick > 55) stalledMs += now - lastTick - 5;
    lastTick = now;
  }, 5);
  const cpu = process.cpuUsage();

  const storm = await ask('go');
  // The last markCommandSent runs after its frame reached the client.
  await Promise.all([...server['connections'].values()].map((c) => c['taskQueue']));
  const cpuUsed = process.cpuUsage(cpu);
  clearInterval(poolSampler);
  eld.disable();
  const after = await snapshot(db);

  let wrong = 0;
  for (const uuid of uuids) {
    const got = storm.received[uuid] ?? [];
    const want = expected[uuid] ?? [];
    if (got.length !== want.length || got.some((id, i) => id !== want[i])) wrong++;
  }

  const lone = [];
  for (let i = 0; i < LONE; i++) {
    const uuid = randomUUID();
    await store.saveCommand({ id: randomUUID(), endpointUuid: uuid, type: 'scan' });
    const probe = await Probe.connect(port, uuid);
    const t = performance.now();
    const frame = probe.waitFor('scan');
    probe.send({ type: 'hello', endpointUuid: uuid });
    await frame;
    lone.push(performance.now() - t);
    probe.socket.destroy();
  }

  publishMs.sort((a, b) => a - b);
  lone.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      variant: env.VARIANT ?? dist,
      bus: BUS,
      n: N,
      due: Object.keys(expected).length,
      welcomed: storm.welcomed,
      refused: storm.refused,
      welcomeAllMs: round(storm.welcomeAllMs),
      welcomeP50Ms: round(storm.welcomeP50Ms),
      commandsAllMs: round(storm.commandsAllMs),
      queries: after.calls - before.calls,
      pgExecMs: round(after.execMs - before.execMs),
      pgCpuMs: after.pgCpuMs == null ? null : round(after.pgCpuMs - before.pgCpuMs),
      nodeCpuMs: round((cpuUsed.user + cpuUsed.system) / 1000),
      eldMaxMs: round(eld.max / 1e6),
      eldP99Ms: round(eld.percentile(99) / 1e6),
      stalledMs: round(stalledMs),
      poolWaitingMax,
      publishP50Ms: round(quantile(publishMs, 0.5)),
      publishP95Ms: round(quantile(publishMs, 0.95)),
      publishMaxMs: round(publishMs.at(-1) ?? 0),
      correct: wrong === 0 && storm.duplicates === 0 && !storm.timedOut,
      wrong,
      duplicates: storm.duplicates,
      timedOut: storm.timedOut,
      loneCommandP50Ms: round(quantile(lone, 0.5)),
      loneCommandP95Ms: round(quantile(lone, 0.95)),
    }),
  );

  // Closing N connections publishes N disconnects, which may time out while the bus closes.
  Logger.overrideLogger(false);
  clients.kill();
  await server.onModuleDestroy();
  await bus.close();
  if (BUS === 'rabbit') purgeQueue(QUEUE.StateManager);
  await db.close();
}

function purgeQueue(queue) {
  if (!env.MQ_CONTAINER) return;
  execFileSync('podman', ['exec', env.MQ_CONTAINER, 'rabbitmqctl', '-q', 'purge_queue', queue], {
    stdio: 'ignore',
  });
}

/** Statements run so far (excluding these reads) and the Postgres container's CPU. */
async function snapshot(db) {
  const { rows } = await db.query(
    `SELECT coalesce(sum(calls), 0)::bigint AS calls, coalesce(sum(total_exec_time), 0) AS exec_ms
       FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND query NOT ILIKE '%pg_stat_statements%'`,
  );
  return {
    calls: Number(rows[0].calls),
    execMs: Number(rows[0].exec_ms),
    pgCpuMs: containerCpuMs(),
  };
}

function containerCpuMs() {
  if (!env.PG_CONTAINER) return null;
  // Read from outside the container: `podman exec` would add its own CPU to the container's.
  const nanos = execFileSync(
    'podman',
    ['stats', '--no-stream', '--no-reset', '--format', '{{.CPUNano}}', env.PG_CONTAINER],
    { encoding: 'utf8' },
  );
  return Number(nanos.trim()) / 1e6;
}

function quantile(sorted, q) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function round(value) {
  return Math.round(value * 100) / 100;
}

/** One endpoint connection in this process, for the lone-hello guard. */
class Probe {
  waiters = [];
  buffer = '';

  constructor(socket) {
    this.socket = socket;
    socket.on('data', (chunk) => {
      const lines = (this.buffer + chunk.toString()).split('\n');
      this.buffer = lines.pop() ?? '';
      for (const line of lines.filter(Boolean)) {
        const frame = JSON.parse(line);
        const waiter = this.waiters.findIndex((w) => w.type === frame.type);
        if (waiter >= 0) this.waiters.splice(waiter, 1)[0].resolve(frame);
      }
    });
  }

  static async connect(port) {
    const socket = connect(port, '127.0.0.1');
    await new Promise((done) => socket.once('connect', done));
    return new Probe(socket);
  }

  waitFor(type) {
    return new Promise((resolve) => this.waiters.push({ type, resolve }));
  }

  send(frame) {
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }
}

/**
 * Child process: connects one socket per uuid, then on 'go' writes every hello at once and
 * reports when all are welcomed and all expected commands arrived (or the timeout passed).
 */
function runClients() {
  const port = Number(env.PORT);
  const sockets = new Map();
  let setup;
  process.on('message', async (message) => {
    if (message === 'go') {
      process.send(await storm());
      return;
    }
    setup = message;
    const BATCH = 500;
    for (let i = 0; i < setup.uuids.length; i += BATCH) {
      await Promise.all(setup.uuids.slice(i, i + BATCH).map((uuid) => open(uuid)));
    }
    process.send('connected');
  });

  function open(uuid) {
    return new Promise((done, fail) => {
      const socket = connect(port, '127.0.0.1');
      sockets.set(uuid, socket);
      socket.once('error', fail);
      socket.once('connect', done);
    });
  }

  function storm() {
    const { uuids, expected, timeoutMs } = setup;
    const expectedTotal = Object.values(expected).reduce((sum, ids) => sum + ids.length, 0);
    const received = {};
    const welcomeMs = [];
    let commands = 0;
    let duplicates = 0;
    let refused = 0;
    let welcomeAllMs = NaN;
    let commandsAllMs = expectedTotal === 0 ? 0 : NaN;
    return new Promise((done) => {
      const t0 = performance.now();
      const finish = (timedOut) => {
        clearTimeout(timer);
        welcomeMs.sort((a, b) => a - b);
        done({
          welcomed: welcomeMs.length,
          refused,
          welcomeAllMs,
          welcomeP50Ms: quantile(welcomeMs, 0.5),
          commandsAllMs,
          received,
          duplicates,
          timedOut,
        });
      };
      const check = () => {
        const now = performance.now() - t0;
        if (Number.isNaN(welcomeAllMs) && welcomeMs.length === uuids.length) welcomeAllMs = now;
        if (Number.isNaN(commandsAllMs) && commands >= expectedTotal) commandsAllMs = now;
        if (!Number.isNaN(welcomeAllMs) && !Number.isNaN(commandsAllMs)) finish(false);
      };
      const timer = setTimeout(() => finish(true), timeoutMs);
      for (const uuid of uuids) {
        const socket = sockets.get(uuid);
        let buffer = '';
        socket.on('data', (chunk) => {
          const lines = (buffer + chunk.toString()).split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines.filter(Boolean)) {
            const frame = JSON.parse(line);
            if (frame.type === 'welcome') {
              welcomeMs.push(performance.now() - t0);
            } else if (frame.type === 'scan' || frame.type === 'terminate') {
              const ids = (received[uuid] ??= []);
              if (ids.includes(frame.commandId)) duplicates++;
              ids.push(frame.commandId);
              commands++;
            } else if (frame.type === 'error') {
              refused++;
            }
          }
          check();
        });
      }
      for (const uuid of uuids) {
        sockets.get(uuid).write(`${JSON.stringify({ type: 'hello', endpointUuid: uuid })}\n`);
      }
    });
  }
}

if (process.argv[2] === 'clients') {
  runClients();
} else {
  await main();
}
