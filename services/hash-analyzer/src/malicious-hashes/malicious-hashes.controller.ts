import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import type { MaliciousHash, Page, PageQuery } from '@window/contracts';
import { HashParamPipe } from '../validation/hash-param.pipe.js';
import { ZodValidationPipe } from '../validation/zod-validation.pipe.js';
import {
  type CreateMaliciousHash,
  createMaliciousHashSchema,
  listMaliciousHashesQuerySchema,
} from './malicious-hashes.schemas.js';
import { MaliciousHashesService } from './malicious-hashes.service.js';

/** Internal API managing the known-malicious list; the UI reaches it through api-gateway. */
@Controller('malicious-hashes')
export class MaliciousHashesController {
  constructor(private readonly maliciousHashes: MaliciousHashesService) {}

  @Get()
  listMaliciousHashes(
    @Query(new ZodValidationPipe(listMaliciousHashesQuerySchema)) query: PageQuery,
  ): Promise<Page<MaliciousHash>> {
    return this.maliciousHashes.listMaliciousHashes(query.page, query.pageSize);
  }

  @Post()
  addMaliciousHash(
    @Body(new ZodValidationPipe(createMaliciousHashSchema)) newHash: CreateMaliciousHash,
  ): Promise<MaliciousHash> {
    return this.maliciousHashes.addMaliciousHash(newHash.hash, newHash.description ?? null);
  }

  @Delete(':hash')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeMaliciousHash(@Param('hash', HashParamPipe) hash: string): Promise<void> {
    return this.maliciousHashes.removeMaliciousHash(hash);
  }
}
