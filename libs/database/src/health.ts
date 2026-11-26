import type { Queryable } from './database.js';

/**
 * A readiness ping that settles within `timeoutMs` even while Postgres does not answer. Callers
 * share the query in flight, so probes against a stuck pool do not queue one more each; the pool's
 * `query_timeout` ends that query eventually.
 */
export function createDatabasePing(db: Queryable, timeoutMs = 2_000): () => Promise<void> {
  let inFlight: Promise<unknown> | undefined;
  return async () => {
    inFlight ??= db.query('SELECT 1').finally(() => {
      inFlight = undefined;
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`SELECT 1 timed out after ${timeoutMs} ms`)),
        timeoutMs,
      );
    });
    try {
      await Promise.race([inFlight, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}
