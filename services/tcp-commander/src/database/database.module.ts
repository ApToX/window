import { Logger, Module } from '@nestjs/common';
import { migrate, PgDatabase } from '@window/database';
import { tcpCommanderConfig, type TcpCommanderConfig } from '../config/tcp-commander.config.js';
import { DATABASE } from './database.constants.js';
import { MIGRATIONS, SCHEMA } from './migrations.js';

@Module({
  providers: [
    {
      provide: DATABASE,
      inject: [tcpCommanderConfig.KEY],
      // Async provider: nothing that injects the database exists before the schema is migrated.
      useFactory: async (config: TcpCommanderConfig) => {
        const db = new PgDatabase(config.databaseUrl, { logger: new Logger(PgDatabase.name) });
        await migrate(db, SCHEMA, MIGRATIONS);
        return db;
      },
    },
  ],
  exports: [DATABASE],
})
export class DatabaseModule {}
