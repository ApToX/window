import type { Migration } from '@window/database';

/** hash-analyzer owns the `intel` schema; no other service reads or writes it. */
export const SCHEMA = 'intel';

export const MIGRATIONS: readonly Migration[] = [
  {
    id: '001-malicious-hashes',
    sql: `
      CREATE TABLE intel.malicious_hashes (
        hash text PRIMARY KEY CHECK (hash ~ '^[a-f0-9]{32,128}$'),
        description text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: '002-seed-malicious-hashes',
    sql: `
      INSERT INTO intel.malicious_hashes (hash, description) VALUES
        ('44d88612fea8a8f36de82e1278abb02f', 'EICAR test file (MD5)'),
        ('3395856ce81f2b7382dee72602f798b642f14140', 'EICAR test file (SHA-1)'),
        ('275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f', 'EICAR test file (SHA-256)'),
        ('a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90', 'Window demo sample A'),
        ('0f9e8d7c6b5a49382716051f0e9d8c7b6a5948372615041f3e2d1c0b9a897867', 'Window demo sample B')
      ON CONFLICT DO NOTHING;
    `,
  },
  {
    // The list pages newest first; this index lets a page stop after its rows, not sort them all.
    id: '003-malicious-hashes-newest-first',
    sql: `
      CREATE INDEX malicious_hashes_newest_first
        ON intel.malicious_hashes (created_at DESC, hash);
    `,
  },
];
