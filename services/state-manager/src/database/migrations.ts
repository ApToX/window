import { type Migration, outboxMigration } from '@window/database';

/** state-manager owns the `state` schema; no other service reads or writes it. */
export const SCHEMA = 'state';

export const MIGRATIONS: readonly Migration[] = [
  outboxMigration(SCHEMA),
  {
    id: '001-endpoints-scans-threats',
    sql: `
      CREATE TABLE state.endpoints (
        uuid uuid PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_seen_at timestamptz NOT NULL,
        next_expected_at timestamptz NOT NULL,
        last_communication_type text NOT NULL CHECK (last_communication_type IN ('REST', 'TCP')),
        -- No foreign key: scans reference endpoints, so this would be circular.
        last_scan_id uuid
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
        malicious_count integer
      );
      CREATE INDEX scans_endpoint_idx ON state.scans (endpoint_uuid, received_at DESC);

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
    id: '002-endpoint-connections',
    sql: `
      -- An endpoint first seen over TCP has not said when it will be back yet.
      ALTER TABLE state.endpoints ALTER COLUMN next_expected_at DROP NOT NULL;

      -- The endpoint's latest TCP connection; it counts as open until connected_until.
      ALTER TABLE state.endpoints
        ADD COLUMN connection_id uuid,
        ADD COLUMN connected_at timestamptz,
        ADD COLUMN connected_until timestamptz;
    `,
  },
  {
    id: '003-pending-scan',
    sql: `
      -- The endpoint's open scan command, shown in the UI until a report answers it.
      ALTER TABLE state.endpoints
        ADD COLUMN scan_command_id uuid,
        ADD COLUMN scan_requested_at timestamptz;

      -- The command a scan answered, so a late scan.requested event does not reopen it.
      ALTER TABLE state.scans ADD COLUMN command_id uuid;
      CREATE INDEX scans_command_idx ON state.scans (command_id) WHERE command_id IS NOT NULL;
    `,
  },
  {
    id: '004-last-contact',
    sql: `
      -- Time of the latest message that carried endpoint data: a report, a hello or a terminate
      -- answer. Presence checks and disconnects move last_seen_at but not this, so a report
      -- processed after them still sets next_expected_at and last_communication_type.
      ALTER TABLE state.endpoints ADD COLUMN last_contact_at timestamptz;
      UPDATE state.endpoints SET last_contact_at = last_seen_at;
      ALTER TABLE state.endpoints ALTER COLUMN last_contact_at SET NOT NULL;
    `,
  },
];
