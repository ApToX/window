/** Injects faults into the stack at random, and puts it back afterwards. */
import { adminSql, compose } from './stack.mjs';
import { log, wait } from './util.mjs';

/**
 * Each fault takes a target container and how long it stays broken.
 * `refuse` applies to Postgres only: it stays up but refuses connections, so every query fails at
 * once (a stopped container makes connects wait for the pool's timeout instead).
 */
const FAULTS = {
  async kill(target, downMs, signal) {
    await compose('kill', '-s', 'SIGKILL', target);
    await wait(downMs, signal);
    await compose('start', target);
  },
  async restart(target) {
    await compose('restart', '-t', '10', target);
  },
  async pause(target, downMs, signal) {
    await compose('pause', target);
    try {
      await wait(downMs, signal);
    } finally {
      await compose('unpause', target);
    }
  },
  async refuse(_target, downMs, signal) {
    await adminSql('ALTER DATABASE "window" ALLOW_CONNECTIONS false');
    try {
      const end = Date.now() + downMs;
      while (!signal.aborted && Date.now() < end) {
        // Existing connections would keep working: end them too.
        await adminSql(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'window'",
        );
        await wait(2_000, signal);
      }
    } finally {
      await adminSql('ALTER DATABASE "window" ALLOW_CONNECTIONS true');
    }
  },
};

export class ChaosMonkey {
  /** `signal` stops the faults early (Ctrl-C); the fault in progress then undoes itself. */
  constructor({ targets, actions, minDownS, maxDownS, faultEveryS, random, signal }) {
    this.targets = targets;
    this.actions = actions;
    this.minDownS = minDownS;
    this.maxDownS = maxDownS;
    this.faultEveryS = faultEveryS;
    this.random = random;
    this.signal = signal;
    /** Every fault applied, as "action target", for the report. */
    this.applied = [];
    /** The fault in progress; healing waits for it rather than racing it. */
    this.current = Promise.resolve();
  }

  /** Applies one random fault every `faultEveryS` (± 50 %) for `durationS`. */
  async run(durationS) {
    const until = Date.now() + durationS * 1000;
    for (;;) {
      const gap = this.random.between(0.5, 1.5) * this.faultEveryS * 1000;
      await wait(Math.min(gap, until - Date.now()), this.signal);
      if (this.signal.aborted || Date.now() >= until) return;

      const target = this.random.pick(this.targets);
      const picked = this.random.pick(this.actions);
      const action = picked === 'refuse' && target !== 'postgres' ? 'kill' : picked;
      const downMs = Math.round(this.random.between(this.minDownS, this.maxDownS) * 1000);
      this.applied.push(`${action} ${target}`);
      log(`FAULT ${action} ${target}${action === 'restart' ? '' : ` for ${downMs} ms`}`);
      this.current = FAULTS[action](target, downMs, this.signal).catch((error) =>
        log(`fault command failed: ${error.message}`),
      );
      await this.current;
    }
  }

  /**
   * Puts every container back up, whatever the faults left behind. Runs once, however many paths
   * ask (end of the run, Ctrl-C, a crash), and only after the fault in progress has finished.
   */
  heal() {
    this.healing ??= this.putBack();
    return this.healing;
  }

  async putBack() {
    await this.current;
    if (this.targets.includes('postgres')) {
      // Only an interrupted `refuse` can leave it closed; after a kill Postgres may still be starting.
      await adminSql('ALTER DATABASE "window" ALLOW_CONNECTIONS true').catch(() => undefined);
    }
    for (const target of this.targets) {
      await compose('unpause', target).catch(() => undefined); // fails when not paused
    }
    try {
      await compose('up', '-d', '--wait', ...this.targets);
    } catch (error) {
      // A service still connecting can fail its health check; the checks wait for it anyway.
      log(`not every container is healthy yet: ${String(error.stderr).trim().split('\n').at(-1)}`);
    }
  }
}
