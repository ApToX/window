import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { HASH_PATTERN, type MaliciousHash, type Page, type PageQuery } from '@window/contracts';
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
  constructor(private readonly hashes: MaliciousHashesService) {}

  @Get()
  list(
    @Query(new ZodValidationPipe(listMaliciousHashesQuerySchema)) query: PageQuery,
  ): Promise<Page<MaliciousHash>> {
    return this.hashes.list(query.page, query.pageSize);
  }

  @Post()
  create(
    @Body(new ZodValidationPipe(createMaliciousHashSchema)) dto: CreateMaliciousHash,
  ): Promise<MaliciousHash> {
    return this.hashes.add(dto.hash, dto.description ?? null);
  }

  @Delete(':hash')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('hash') hash: string): Promise<void> {
    if (!HASH_PATTERN.test(hash) || !(await this.hashes.remove(hash))) {
      throw new NotFoundException(`${hash} is not on the list`);
    }
  }
}
