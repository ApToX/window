#!/usr/bin/env node
/**
 * Chaos test: keeps endpoint traffic flowing while it kills, restarts, freezes or (Postgres)
 * closes the stack's containers at random, then checks that every guarantee in
 * docs/architecture.md held (checks.mjs):
 *
 * - C1 no lost scan: every report was eventually accepted (202), and every accepted one is stored.
 * - C2 every stored scan is analysed, and its EICAR hash became a threat.
 * - C3 every threat was terminated, and no command is left open in tcp-commander.
 * - C4 nothing is stuck: both outboxes are drained, every work, retry and parking queue is empty.
 * - C5 the read side recovered: every endpoint is active and connected, its last scan the newest.
 *
 * Run it only against a throwaway stack: it kills Postgres and RabbitMQ too. It drives the stack
 * through `docker compose`, so COMPOSE_PROJECT_NAME / COMPOSE_FILE select the stack. On Ctrl-C or
 * an error it puts the stack back (unpauses containers, reopens Postgres) before exiting.
 *
 *   docker compose up -d --build       # 8 endpoints stay under the gateway's 600 reports/min;
 *                                      # with more, add SCAN_RESULTS_RATE_LIMIT=0
 *   npm run chaos                          # DURATION_S=120 by default
 *   SEED=42 TARGETS=rabbitmq,postgres npm run chaos
 *   TARGETS=postgres ACTIONS=refuse MIN_DOWN_S=60 MAX_DOWN_S=90 npm run chaos   # long DB outage
 *
 * Settings (config.mjs): API_URL, TCP_HOST, TCP_PORT, ENDPOINTS (8), DURATION_S (120),
 * FAULT_EVERY_S (8), MIN_DOWN_S / MAX_DOWN_S (2 / 12, per kill, pause or refuse), SETTLE_S (180,
 * time allowed to converge), TARGETS (all six), ACTIONS (kill,restart,pause,refuse), SEED.
 *
 * Files: config.mjs settings · traffic.mjs simulated endpoints · faults.mjs faults and healing ·
 * checks.mjs C1-C5 · stack.mjs docker, psql and rabbitmqctl · util.mjs timing, logging, seeded RNG.
 *
 * Exit code 0 when every check held, 1 when one failed or the run crashed, 130 when interrupted.
 * No dependencies; Node 22+ and the docker CLI.
 */
import { runChecks } from './checks.mjs';
import { config } from './config.mjs';
import { ChaosMonkey } from './faults.mjs';
import { peekParked } from './stack.mjs';
import { Traffic } from './traffic.mjs';
import { log, seededRandom, sleep } from './util.mjs';

const interrupt = new AbortController();
const traffic = new Traffic(config);
const monkey = new ChaosMonkey({
  ...config,
  random: seededRandom(config.seed),
  signal: interrupt.signal,
});

/** Stops the faults, puts the stack back, and exits; the stack is never left broken. */
async function abort(reason, exitCode) {
  if (interrupt.signal.aborted) return;
  interrupt.abort();
  log(`Aborting (${reason}); putting the stack back first`);
  await monkey.heal().catch((error) => log(`could not put the stack back: ${error.message}`));
  process.exit(exitCode);
}
process.once('SIGINT', () => abort('SIGINT', 130));
process.once('SIGTERM', () => abort('SIGTERM', 130));
process.on('unhandledRejection', (error) => abort(`unhandled: ${error?.stack ?? error}`, 1));
process.on('uncaughtException', (error) => abort(`crash: ${error.stack ?? error}`, 1));

log(
  `Seed ${config.seed}; ${config.endpoints} endpoints; faults on ${config.targets.join(', ')} ` +
    `for ${config.durationS} s`,
);
traffic.start();
try {
  await monkey.run(config.durationS);
} finally {
  log('Faults stopped; bringing every container back up');
  await monkey.heal();
}

const deadline = Date.now() + config.settleS * 1000;
await traffic.stop(deadline);
log(`Traffic stopped: ${JSON.stringify(traffic.stats)}`);

let failures;
for (;;) {
  failures = await runChecks(traffic).catch((error) => [`checks could not run: ${error.message}`]);
  if (failures.length === 0 || Date.now() > deadline) break;
  const more = failures.length > 1 ? ` (+${failures.length - 1})` : '';
  log(`Waiting to converge: ${failures[0]}${more}`);
  await sleep(5_000);
}
const parked = await peekParked().catch((error) => [`could not read parking: ${error.message}`]);
traffic.disconnect();

console.log(`\nFaults (${monkey.applied.length}): ${monkey.applied.join(', ')}`);
console.log(`Traffic: ${JSON.stringify(traffic.stats)}`);
if (parked.length) console.log(`Parked:\n  ${parked.join('\n  ')}`);
if (failures.length) {
  console.log(`\nFAILED (seed ${config.seed}):\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log(`\nPASSED: C1-C5 held after ${monkey.applied.length} faults (seed ${config.seed})`);
