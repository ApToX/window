#!/usr/bin/env node
/**
 * Benchmark for tcp-commander's command sweep with many held TCP connections.
 *
 * Runs the built EndpointConnectionsService and CommandsRepository in this process against a real
 * Postgres (the message bus is a no-op fake: RabbitMQ is not what is measured). A child process
 * opens N endpoint connections and says hello on each; DUE_FRACTION of them have a due terminate
 * and OPEN_FRACTION more have one that was sent recently (open, not due). Each sweep is triggered
 * by hand (the timer is off) and measured from its start until every delivery it queued finished:
 *
 * - sweepMs: wall time; queries: statements Postgres ran (pg_stat_statements);
 * - pgCpuMs: the Postgres container's CPU (cgroup), nodeCpuMs: this process's CPU;
 * - eldMaxMs / eldP99Ms: this process's event-loop delay;
 * - guards, started together with the sweep: resendMs (a terminate whose resend is due, on the
 *   connection that said hello last), deliverMs (a new command stored and handed to
 *   deliverPending, as the consumer does), helloMs (a new connection's hello -> welcome) and
 *   reportMs (a scan_result answering a scan command -> ack).
 *
 * The delivered commands are made due again (sent_at = NULL) before every sweep, outside the
 * measured window. Each sweep prints one JSON line.
 *
 *   podman run -d --name pg -e POSTGRES_USER=window -e POSTGRES_PASSWORD=window -p 55441:5432 \
 *     postgres:17-alpine -c shared_preload_libraries=pg_stat_statements
 *   npm run build -w @window/tcp-commander
 *   DATABASE_URL=postgres://window:window@localhost:55441/window PG_CONTAINER=pg N=10000 \
 *     node tools/perf/tcp-sweep.mjs
 *
 * DIST picks another build of services/tcp-commander/dist (to compare two commits). Truncates
 * commander.commands: use a throwaway database.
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
  const OPEN_FRACTION = Number(env.OPEN_FRACTION ?? 0.02);
  const HISTORY = Number(env.HISTORY ?? 5);
  const SWEEPS = Number(env.SWEEPS ?? 5);
  const WARMUP = Number(env.WARMUP ?? 1);
  const RESEND_AFTER_MS = 60_000;
  const dist = resolve(env.DIST ?? 'services/tcp-commander/dist');
  const load = (path) => import(pathToFileURL(resolve(dist, path)).href);

  Logger.overrideLogger(['error', 'warn']);
  const { PgDatabase, migrate } = await import('@window/database');
  const { MIGRATIONS, SCHEMA } = await load('database/migrations.js');
  const { CommandsRepository } = await load('commands/commands.repository.js');
  const { EndpointConnectionsService } = await load('connections/endpoint-connections.service.js');

  const db = new PgDatabase(env.DATABASE_URL ?? 'postgres://window:window@localhost:55441/window');
  await migrate(db, SCHEMA, MIGRATIONS);
  await db.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
  await db.query('TRUNCATE commander.commands');

  const uuids = Array.from({ length: N }, () => randomUUID());
  const shuffled = [...uuids].sort(() => Math.random() - 0.5);
  const dueEndpoints = shuffled.slice(0, Math.round(N * DUE_FRACTION));
  const openEndpoints = shuffled.slice(
    dueEndpoints.length,
    dueEndpoints.length + Math.round(N * OPEN_FRACTION),
  );
  // Answered history: every endpoint has HISTORY completed commands in the heap.
  await db.query(
    `INSERT INTO commander.commands (id, endpoint_uuid, type, payload, created_at, sent_at, send_count, completed_at)
     SELECT gen_random_uuid(), e, 'scan', '{}', now() - interval '1 day', now() - interval '1 day', 1, now() - interval '1 day'
       FROM unnest($1::uuid[]) e, generate_series(1, $2)`,
    [uuids, HISTORY],
  );
  const terminate = (sent) =>
    `INSERT INTO commander.commands (id, endpoint_uuid, type, payload, sent_at)
     SELECT gen_random_uuid(), e, 'terminate', jsonb_build_object('scanId', gen_random_uuid(), 'hashes', jsonb_build_array(md5(e::text))), ${sent}
       FROM unnest($1::uuid[]) e RETURNING id::text AS id`;
  const dueIds = (await db.query(terminate('NULL'), [dueEndpoints])).rows.map((row) => row.id);
  await db.query(terminate(`now()`), [openEndpoints]);
  await db.query('ANALYZE commander.commands');

  const bus = { publish: async () => undefined, on: () => undefined };
  const config = {
    port: 0,
    tcpPort: 0,
    databaseUrl: '',
    rabbitmqUrl: '',
    sweepIntervalMs: 2_147_483_647,
    resendAfterMs: RESEND_AFTER_MS,
    presenceIntervalMs: 2_147_483_647,
    presenceLeaseMs: 2_147_483_647,
    maxFrameBytes: 64 * 1024,
    helloTimeoutMs: 60_000,
    idleTimeoutMs: 0,
    maxConnections: N + 100,
    stallTimeoutMs: 30_000,
  };
  const store = new CommandsRepository(db);
  const server = new EndpointConnectionsService(config, store, bus);
  const port = await server.listen(0);

  const clients = fork(fileURLToPath(import.meta.url), ['clients'], {
    env: { ...env, PORT: String(port) },
  });
  await new Promise((done, fail) => {
    clients.once('message', done);
    clients.once('exit', (code) => fail(new Error(`clients exited with ${code}`)));
    clients.send(uuids);
  });

  // Said hello after the N clients, so it is the last connection in the sweep's order.
  const resendProbe = await Probe.hello(port);
  const deliverProbe = await Probe.hello(port);
  const reportProbe = await Probe.hello(port);
  const resendId = randomUUID();
  await store.saveCommand({
    id: resendId,
    endpointUuid: resendProbe.uuid,
    type: 'terminate',
    scanId: randomUUID(),
    hashes: ['44d88612fea8a8f36de82e1278abb02f'],
  });

  const eld = monitorEventLoopDelay({ resolution: 1 });
  eld.enable();
  const variant = env.VARIANT ?? dist;
  for (let sweep = -WARMUP; sweep < SWEEPS; sweep++) {
    await db.query(
      `UPDATE commander.commands SET sent_at = NULL WHERE id = ANY($1::uuid[]) AND completed_at IS NULL`,
      [dueIds],
    );
    await db.query(
      `UPDATE commander.commands SET sent_at = now() - $2::bigint * interval '1 millisecond' WHERE id = $1`,
      [resendId, RESEND_AFTER_MS + 1],
    );
    const reportCommandId = randomUUID();
    await db.query(
      `INSERT INTO commander.commands (id, endpoint_uuid, type, payload, sent_at) VALUES ($1, $2, 'scan', '{}', now())`,
      [reportCommandId, reportProbe.uuid],
    );
    const deliverId = randomUUID();
    const before = await snapshot(db);
    eld.reset();
    const cpu = process.cpuUsage();

    const started = performance.now();
    const resend = resendProbe.waitFor('terminate').then(() => performance.now() - started);
    const sweepDone = (async () => {
      await server['sweepDueCommands']();
      // Every delivery the sweep queued, on every connection, has run.
      await Promise.all([...server['connections'].values()].map((c) => c['taskQueue']));
      return performance.now() - started;
    })();
    const deliver = (async () => {
      const t = performance.now();
      const frame = deliverProbe.waitFor('scan');
      await store.saveCommand({ id: deliverId, endpointUuid: deliverProbe.uuid, type: 'scan' });
      server.deliverPending(deliverProbe.uuid);
      await frame;
      return performance.now() - t;
    })();
    const hello = (async () => {
      const t = performance.now();
      const probe = await Probe.hello(port);
      const ms = performance.now() - t;
      probe.socket.destroy();
      return ms;
    })();
    const report = (async () => {
      const t = performance.now();
      const ack = reportProbe.waitFor('ack');
      reportProbe.send({
        type: 'scan_result',
        scanId: randomUUID(),
        commandId: reportCommandId,
        hashes: [],
        nextExpectedAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      await ack;
      return performance.now() - t;
    })();
    const [sweepMs, resendMs, deliverMs, helloMs, reportMs] = await Promise.all([
      sweepDone,
      resend,
      deliver,
      hello,
      report,
    ]);
    const cpuUsed = process.cpuUsage(cpu);
    const eldMaxMs = eld.max / 1e6;
    const eldP99Ms = eld.percentile(99) / 1e6;
    const after = await snapshot(db);
    await db.query(`UPDATE commander.commands SET completed_at = now() WHERE id = $1`, [deliverId]);

    if (sweep >= 0) {
      console.log(
        JSON.stringify({
          variant,
          n: N,
          due: dueIds.length,
          sweep,
          sweepMs: round(sweepMs),
          queries: after.calls - before.calls,
          pgExecMs: round(after.execMs - before.execMs),
          pgCpuMs: after.pgCpuMs == null ? null : round(after.pgCpuMs - before.pgCpuMs),
          nodeCpuMs: round((cpuUsed.user + cpuUsed.system) / 1000),
          eldMaxMs: round(eldMaxMs),
          eldP99Ms: round(eldP99Ms),
          resendMs: round(resendMs),
          deliverMs: round(deliverMs),
          helloMs: round(helloMs),
          reportMs: round(reportMs),
        }),
      );
    }
  }

  const received = await new Promise((done) => {
    clients.once('message', done);
    clients.send('count');
  });
  console.error(`clients received ${JSON.stringify(received)}`);
  clients.kill();
  for (const probe of [resendProbe, deliverProbe, reportProbe]) probe.socket.destroy();
  await server.onModuleDestroy();
  await db.close();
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

function round(value) {
  return Math.round(value * 100) / 100;
}

/** One endpoint connection in this process, for the latency probes. */
class Probe {
  frames = [];
  waiters = [];
  buffer = '';

  constructor(socket, uuid) {
    this.socket = socket;
    this.uuid = uuid;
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

  static async hello(port) {
    const socket = connect(port, '127.0.0.1');
    await new Promise((done) => socket.once('connect', done));
    const probe = new Probe(socket, randomUUID());
    const welcome = probe.waitFor('welcome');
    probe.send({ type: 'hello', endpointUuid: probe.uuid });
    await welcome;
    return probe;
  }

  waitFor(type) {
    return new Promise((resolve) => this.waiters.push({ type, resolve }));
  }

  send(frame) {
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }
}

/** Child process: holds one connection per uuid, says hello on each, and counts commands. */
function runClients() {
  const port = Number(env.PORT);
  const received = { scan: 0, terminate: 0, other: 0 };
  const sockets = [];
  process.on('message', async (message) => {
    if (message === 'count') {
      process.send(received);
      return;
    }
    const uuids = message;
    const BATCH = 200;
    for (let i = 0; i < uuids.length; i += BATCH) {
      await Promise.all(uuids.slice(i, i + BATCH).map((uuid) => helloOne(uuid)));
    }
    process.send('ready');
  });

  function helloOne(uuid) {
    return new Promise((done, fail) => {
      const socket = connect(port, '127.0.0.1');
      sockets.push(socket);
      let buffer = '';
      let welcomed = false;
      socket.on('error', fail);
      socket.on('connect', () =>
        socket.write(`${JSON.stringify({ type: 'hello', endpointUuid: uuid })}\n`),
      );
      socket.on('data', (chunk) => {
        const lines = (buffer + chunk.toString()).split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines.filter(Boolean)) {
          const { type } = JSON.parse(line);
          if (type === 'welcome' && !welcomed) {
            welcomed = true;
            done();
          } else if (type === 'scan' || type === 'terminate') {
            received[type]++;
          } else {
            received.other++;
          }
        }
      });
    });
  }
}

if (process.argv[2] === 'clients') {
  runClients();
} else {
  await main();
}
