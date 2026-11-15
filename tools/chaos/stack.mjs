/** The Docker Compose stack under test: containers, Postgres and RabbitMQ, all through the CLI. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** `docker compose …`, async so traffic keeps flowing meanwhile; a hung call fails after 3 min. */
export async function compose(...args) {
  const { stdout } = await run('docker', ['compose', ...args], {
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim();
}

async function psql(database, statement) {
  const output = await compose(
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'window',
    '-d',
    database,
    '-tAc',
    statement,
  );
  return output.split('\n').filter(Boolean);
}

/** Rows of a query on the services' database, each as `col|col|…`. */
export const sql = (statement) => psql('window', statement);

/** As the superuser on the `postgres` database, so it works while `window` is closed. */
export const adminSql = (statement) => psql('postgres', statement);

/** Messages waiting in each work, retry and parking queue (broadcast queues excluded). */
export async function queueDepths() {
  const output = await compose(
    'exec',
    '-T',
    'rabbitmq',
    'rabbitmqctl',
    '-q',
    'list_queues',
    'name',
    'messages',
  );
  return output
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([name]) => name?.startsWith('window.') && !name.startsWith('window.broadcast'))
    .map(([name, messages]) => ({ name, messages: Number(messages) }));
}

/** Up to 5 messages from each non-empty parking queue, left in place. */
export async function peekParked() {
  const lines = [];
  for (const { name, messages } of await queueDepths()) {
    if (!name.endsWith('.parking') || messages === 0) continue;
    // The management API, from inside the container; requeue keeps the messages.
    const body = await compose(
      'exec',
      '-T',
      'rabbitmq',
      'wget',
      '-qO-',
      '--header',
      'content-type: application/json',
      '--post-data',
      '{"count":5,"ackmode":"ack_requeue_true","encoding":"auto"}',
      `http://window:window@127.0.0.1:15672/api/queues/%2F/${name}/get`,
    );
    for (const message of JSON.parse(body)) {
      lines.push(`${name}: ${message.properties.type} ${message.payload.slice(0, 160)}`);
    }
  }
  return lines;
}
