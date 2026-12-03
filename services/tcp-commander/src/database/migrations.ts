import { type Migration, outboxMigration } from '@window/database';

/** tcp-commander owns the `commander` schema; no other service reads or writes it. */
export const SCHEMA = 'commander';

export const MIGRATIONS: readonly Migration[] = [
  outboxMigration(SCHEMA),
  {
    id: '001-init',
    sql: `
      CREATE TABLE commander.commands (
        id uuid PRIMARY KEY,
        endpoint_uuid uuid NOT NULL,
        type text NOT NULL CHECK (type IN ('scan', 'terminate')),
        payload jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        sent_at timestamptz,
        send_count integer NOT NULL DEFAULT 0,
        completed_at timestamptz
      );
      CREATE INDEX commands_open_idx ON commander.commands (endpoint_uuid, created_at)
        WHERE completed_at IS NULL;
      -- Repeated scan requests for an endpoint that has not answered yet share one command.
      CREATE UNIQUE INDEX commands_open_scan_idx ON commander.commands (endpoint_uuid)
        WHERE type = 'scan' AND completed_at IS NULL;
    `,
  },
  {
    id: '002-command-failed-reason',
    sql: `
      -- Set when a command is closed without an answer (e.g. its stored payload is corrupt).
      ALTER TABLE commander.commands ADD COLUMN failed_reason text;
    `,
  },
];
