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
import type { MaliciousHash, Page } from '@window/contracts';
import { CreateMaliciousHashDto } from './dto/create-malicious-hash.dto.js';
import { ListMaliciousHashesQueryDto } from './dto/list-malicious-hashes-query.dto.js';
import { HASH_PATTERN } from './malicious-hashes.constants.js';
import { MaliciousHashesService } from './malicious-hashes.service.js';

/** Internal API managing the known-malicious list; the UI reaches it through api-gateway. */
@Controller('malicious-hashes')
export class MaliciousHashesController {
  constructor(private readonly hashes: MaliciousHashesService) {}

  @Get()
  list(@Query() query: ListMaliciousHashesQueryDto): Promise<Page<MaliciousHash>> {
    return this.hashes.list(query.page, query.pageSize);
  }

  @Post()
  create(@Body() dto: CreateMaliciousHashDto): Promise<MaliciousHash> {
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
