import { Logger, Module } from '@nestjs/common';
import { migrate, PgDatabase } from '@window/database';
import { stateManagerConfig, type StateManagerConfig } from '../config/state-manager.config.js';
import { DATABASE } from './database.constants.js';
import { MIGRATIONS, SCHEMA } from './migrations.js';

@Module({
  providers: [
    {
      provide: DATABASE,
      inject: [stateManagerConfig.KEY],
      // Async provider: nothing that injects the database exists before the schema is migrated.
      useFactory: async (config: StateManagerConfig) => {
        const logger = new Logger(PgDatabase.name);
        // Its own connection without the query timeout: a migration (an index build on a large
        // table) may run longer than any runtime query should.
        const migrationDb = new PgDatabase(config.databaseUrl, {
          maxConnections: 1,
          queryTimeoutMs: 0,
          logger,
        });
        try {
          await migrate(migrationDb, SCHEMA, MIGRATIONS);
        } finally {
          await migrationDb.close();
        }
        return new PgDatabase(config.databaseUrl, { logger });
      },
    },
  ],
  exports: [DATABASE],
})
export class DatabaseModule {}
