import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { CommandsRepository } from './commands.repository.js';

/** Commands waiting for, or sent to, endpoint devices. */
@Module({
  imports: [DatabaseModule],
  providers: [CommandsRepository],
  exports: [CommandsRepository],
})
export class CommandsModule {}
