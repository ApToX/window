import { type Migration, outboxMigration } from '@window/database';

/** state-manager owns the `state` schema; no other service reads or writes it. */
export const SCHEMA = 'state';

export const MIGRATIONS: readonly Migration[] = [
  outboxMigration(SCHEMA),
  {
    id: '001-init',
    sql: `
      CREATE TABLE state.endpoints (
        uuid uuid PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_seen_at timestamptz NOT NULL,
        -- Time of the latest message that carried endpoint data: a report, a hello or a terminate
        -- answer. Presence checks and disconnects move last_seen_at but not this, so a report
        -- processed after them still sets next_expected_at and last_communication_type.
        last_contact_at timestamptz NOT NULL,
        -- Null for an endpoint first seen over TCP: it has not said when it will be back yet.
        next_expected_at timestamptz,
        last_communication_type text NOT NULL CHECK (last_communication_type IN ('REST', 'TCP')),
        -- No foreign key: scans reference endpoints, so this would be circular.
        last_scan_id uuid,
        -- The endpoint's latest TCP connection; it counts as open until connected_until.
        connection_id uuid,
        connected_at timestamptz,
        connected_until timestamptz,
        -- The endpoint's open scan command, shown in the UI until a report answers it.
        scan_command_id uuid,
        scan_requested_at timestamptz
      );
      CREATE INDEX endpoints_last_seen_idx ON state.endpoints (last_seen_at);
      CREATE INDEX endpoints_next_expected_idx ON state.endpoints (next_expected_at);

      CREATE TABLE state.scans (
        id uuid PRIMARY KEY,
        endpoint_uuid uuid NOT NULL REFERENCES state.endpoints (uuid),
        communication_type text NOT NULL CHECK (communication_type IN ('REST', 'TCP')),
        received_at timestamptz NOT NULL,
        next_expected_at timestamptz NOT NULL,
        hashes text[] NOT NULL,
        analyzed_at timestamptz,
        malicious_count integer,
        -- The command this scan answered, so a late scan.requested event does not reopen it.
        command_id uuid
      );
      CREATE INDEX scans_endpoint_idx ON state.scans (endpoint_uuid, received_at DESC);
      CREATE INDEX scans_command_idx ON state.scans (command_id) WHERE command_id IS NOT NULL;

      CREATE TABLE state.threats (
        scan_id uuid NOT NULL REFERENCES state.scans (id),
        hash text NOT NULL,
        endpoint_uuid uuid NOT NULL REFERENCES state.endpoints (uuid),
        status text NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'eliminated', 'failed')),
        detected_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        PRIMARY KEY (scan_id, hash)
      );
      CREATE INDEX threats_endpoint_idx ON state.threats (endpoint_uuid);
    `,
  },
  {
    // Lets recordScan pick the newest scan from the endpoint row itself. A subquery on scans
    // missed a newer scan committed while the upsert waited on the row lock.
    id: '002-last-scan-received-at',
    sql: `
      ALTER TABLE state.endpoints ADD COLUMN last_scan_received_at timestamptz;
      UPDATE state.endpoints e SET last_scan_received_at = s.received_at
        FROM state.scans s WHERE s.id = e.last_scan_id;
    `,
  },
  {
    // No query reads scans or threats by endpoint (checked with EXPLAIN): scans are found by id or
    // command_id, threats by (scan_id, hash). Endpoints are never deleted, so no FK check needs
    // them either; they only slowed down every insert. The endpoints indexes stay: the list uses
    // them for ascending last seen / next expected sorts. DROP INDEX locks scans and threats
    // (ACCESS EXCLUSIVE) until the migration transaction commits, which runs every pending
    // migration, 004's index builds included; short at this size, and migrations run at startup.
    id: '003-drop-unused-indexes',
    sql: `
      DROP INDEX state.scans_endpoint_idx;
      DROP INDEX state.threats_endpoint_idx;
    `,
  },
  {
    // The list sorts NULLS LAST both ways; the ascending indexes read backwards give DESC NULLS
    // FIRST, so descending sorts sorted the whole table (checked with EXPLAIN). A plain CREATE INDEX
    // blocks writes to endpoints while it builds; fine at this size, and migrations run at startup.
    id: '004-endpoints-desc-indexes',
    sql: `
      CREATE INDEX endpoints_last_seen_desc_idx ON state.endpoints (last_seen_at DESC NULLS LAST);
      CREATE INDEX endpoints_next_expected_desc_idx
        ON state.endpoints (next_expected_at DESC NULLS LAST);
    `,
  },
  {
    // last_seen_at is NOT NULL, so the list sorts it without NULLS LAST and the ascending index read
    // backwards serves the descending sort. This index was then only an extra write on every
    // last_seen_at move: reports, hellos and the connections.present batch every 30 s. DROP INDEX
    // locks endpoints (ACCESS EXCLUSIVE) until the migration transaction commits; short, and
    // migrations run at startup.
    id: '005-drop-endpoints-last-seen-desc-index',
    sql: `DROP INDEX state.endpoints_last_seen_desc_idx;`,
  },
];
