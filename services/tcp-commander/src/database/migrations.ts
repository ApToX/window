import { type Migration, outboxMigration } from '@window/database';

/** tcp-commander owns the `commander` schema; no other service reads or writes it. */
export const SCHEMA = 'commander';

export const MIGRATIONS: readonly Migration[] = [
  outboxMigration(SCHEMA),
  {
    id: '001-commands',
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
    `,
  },
  {
    id: '002-one-open-scan-per-endpoint',
    sql: `
      -- Repeated scan requests for an endpoint that has not answered yet share one command.
      -- Earlier versions queued each request; merge those into the oldest open one.
      UPDATE commander.commands AS c SET completed_at = now()
       WHERE c.type = 'scan' AND c.completed_at IS NULL
         AND EXISTS (
           SELECT 1 FROM commander.commands AS o
            WHERE o.endpoint_uuid = c.endpoint_uuid AND o.type = 'scan'
              AND o.completed_at IS NULL AND (o.created_at, o.id) < (c.created_at, c.id)
         );
      CREATE UNIQUE INDEX commands_open_scan_idx ON commander.commands (endpoint_uuid)
        WHERE type = 'scan' AND completed_at IS NULL;
    `,
  },
];
