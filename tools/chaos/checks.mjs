/**
 * The guarantees the run verifies once the faults stop. Each check returns its failures, empty
 * when it holds; the run repeats them until all hold or the settle time is up.
 */
import { queueDepths, sql } from './stack.mjs';

const uuidArray = (traffic) => `'{${traffic.endpoints.map((e) => e.uuid).join(',')}}'::uuid[]`;
const count = async (statement) => Number((await sql(statement))[0]);

/** Stored scans of these endpoints: id → {analyzed, malicious (threat count, -1 if unknown)}. */
async function storedScans(traffic) {
  const rows = await sql(
    `SELECT id, analyzed_at IS NOT NULL, coalesce(malicious_count, -1) FROM state.scans
      WHERE endpoint_uuid = ANY(${uuidArray(traffic)})`,
  );
  return new Map(
    rows.map((row) => {
      const [id, analyzed, malicious] = row.split('|');
      return [id, { analyzed: analyzed === 't', malicious: Number(malicious) }];
    }),
  );
}

const acceptedReports = (traffic) => traffic.endpoints.flatMap((e) => [...e.accepted]);

/** C1: every report was accepted (202) eventually, and every accepted report is stored. */
async function noLostScan(traffic, scans) {
  const failures = [];
  const neverAccepted = traffic.endpoints.reduce((sum, e) => sum + e.neverAccepted, 0);
  if (neverAccepted) failures.push(`${neverAccepted} reports were never accepted (no 202)`);
  const lost = acceptedReports(traffic).filter(([id]) => !scans.has(id));
  if (lost.length) failures.push(`${lost.length} accepted scans not stored, e.g. ${lost[0][0]}`);
  return failures;
}

/** C2: every stored scan is analysed, with one threat exactly when it carried EICAR. */
async function everyScanAnalysed(traffic, scans) {
  const failures = [];
  const unanalysed = [...scans.values()].filter((scan) => !scan.analyzed).length;
  if (unanalysed) failures.push(`${unanalysed} scans not analysed`);
  const wrong = acceptedReports(traffic).filter(([id, malicious]) => {
    const scan = scans.get(id);
    return scan?.analyzed && scan.malicious !== (malicious ? 1 : 0);
  });
  if (wrong.length) failures.push(`${wrong.length} scans with a wrong threat count`);
  return failures;
}

/** C3: every threat was terminated, and no command is left open. */
async function everyThreatTerminated(traffic) {
  const uuids = uuidArray(traffic);
  const pending = await count(
    `SELECT count(*) FROM state.threats WHERE endpoint_uuid = ANY(${uuids}) AND status <> 'eliminated'`,
  );
  const open = await count(
    `SELECT count(*) FROM commander.commands WHERE endpoint_uuid = ANY(${uuids}) AND completed_at IS NULL`,
  );
  return [
    ...(pending ? [`${pending} threats not eliminated`] : []),
    ...(open ? [`${open} commands still open`] : []),
  ];
}

/** C4: both outboxes are drained and every work, retry and parking queue is empty. */
async function nothingStuck() {
  const unpublished = await count(
    `SELECT (SELECT count(*) FROM state.outbox WHERE published_at IS NULL)
          + (SELECT count(*) FROM commander.outbox WHERE published_at IS NULL)`,
  );
  const busy = (await queueDepths()).filter((queue) => queue.messages > 0);
  return [
    ...(unpublished ? [`${unpublished} outbox rows not published`] : []),
    ...(busy.length
      ? [`messages left: ${busy.map((q) => `${q.name}=${q.messages}`).join(', ')}`]
      : []),
  ];
}

/** C5: every endpoint is active and connected, and its last scan is its newest report. */
async function readSideRecovered(traffic) {
  const response = await fetch(`${traffic.apiUrl}/endpoints?pageSize=100`).catch(() => undefined);
  if (!response?.ok) return [`endpoint list unavailable (${response?.status ?? 'unreachable'})`];

  const listed = new Map((await response.json()).items.map((item) => [item.uuid, item]));
  const failures = traffic.endpoints
    .map((endpoint) => [endpoint.uuid, listed.get(endpoint.uuid)])
    .filter(([, item]) => item?.state !== 'active' || !item.connected)
    .map(([uuid, item]) => `${uuid} is ${item?.state ?? 'missing'}, connected=${item?.connected}`);
  const stale = await count(
    `SELECT count(*) FROM state.endpoints e
      WHERE uuid = ANY(${uuidArray(traffic)}) AND last_scan_id IS DISTINCT FROM (
        SELECT id FROM state.scans s WHERE s.endpoint_uuid = e.uuid ORDER BY received_at DESC LIMIT 1)`,
  );
  if (stale) failures.push(`${stale} endpoints whose last scan is not their newest report`);
  return failures;
}

const CHECKS = {
  C1: noLostScan,
  C2: everyScanAnalysed,
  C3: everyThreatTerminated,
  C4: nothingStuck,
  C5: readSideRecovered,
};

/** Runs every check; returns `C<n> …` lines for those that do not hold, plus simulation errors. */
export async function runChecks(traffic) {
  const scans = await storedScans(traffic);
  const failures = traffic.errors.map((error) => `traffic: ${error}`);
  for (const [name, check] of Object.entries(CHECKS)) {
    for (const failure of await check(traffic, scans)) failures.push(`${name} ${failure}`);
  }
  return failures;
}
