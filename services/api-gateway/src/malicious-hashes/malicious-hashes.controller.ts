import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { MaliciousHash, Page } from '@window/contracts';
import type { Response } from 'express';
import { gatewayConfig, type GatewayConfig } from '../config/gateway.config.js';
import { UpstreamClient, type UpstreamJson, withQuery } from '../upstream/upstream.client.js';

/** UI API for the known-malicious list; hash-analyzer owns and validates it. */
@Controller('malicious-hashes')
export class MaliciousHashesController {
  constructor(
    @Inject(gatewayConfig.KEY) private readonly config: GatewayConfig,
    private readonly upstream: UpstreamClient,
  ) {}

  @Get()
  listMaliciousHashes(
    @Query() query: Record<string, string | string[]>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<UpstreamJson<Page<MaliciousHash>>> {
    return this.upstream.request(
      this.config.hashAnalyzerUrl,
      withQuery('/malicious-hashes', query),
      {},
      res,
    );
  }

  @Post()
  addMaliciousHash(
    @Body() newHash: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<UpstreamJson<MaliciousHash>> {
    return this.upstream.request(
      this.config.hashAnalyzerUrl,
      '/malicious-hashes',
      { method: 'POST', body: JSON.stringify(newHash) },
      res,
    );
  }

  @Delete(':hash')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeMaliciousHash(
    @Param('hash') hash: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.upstream.request(
      this.config.hashAnalyzerUrl,
      `/malicious-hashes/${encodeURIComponent(hash)}`,
      { method: 'DELETE' },
      res,
    );
  }
}
