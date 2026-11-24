import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  type EndpointSummary,
  type Page,
  type ScanCommandResult,
  type Threat,
  uuidSchema,
} from '@window/contracts';
import type { Response } from 'express';
import { gatewayConfig, type GatewayConfig } from '../config/gateway.config.js';
import { UpstreamClient, withQuery } from '../upstream/upstream.client.js';
import { ZodValidationPipe } from '../validation/zod-validation.pipe.js';

/** Validates and lowercases the endpoint UUID, the same for every route. */
const endpointUuidPipe = new ZodValidationPipe(uuidSchema);

/**
 * UI API for endpoints: reads come from state-manager (which validates the query), scan
 * commands are queued by tcp-commander.
 */
@Controller('endpoints')
export class EndpointsController {
  constructor(
    @Inject(gatewayConfig.KEY) private readonly config: GatewayConfig,
    private readonly upstream: UpstreamClient,
  ) {}

  @Get()
  listEndpoints(
    @Query() query: Record<string, string | string[]>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Page<EndpointSummary>> {
    return this.upstream.request(
      this.config.stateManagerUrl,
      withQuery('/endpoints', query),
      {},
      res,
    );
  }

  @Get(':uuid/threats')
  listLastScanThreats(
    @Param('uuid', endpointUuidPipe) endpointUuid: string,
    @Query() query: Record<string, string | string[]>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Page<Threat>> {
    return this.upstream.request(
      this.config.stateManagerUrl,
      withQuery(`/endpoints/${endpointUuid}/threats`, query),
      {},
      res,
    );
  }

  /**
   * Asks the endpoint to scan over TCP: now when it is connected, otherwise once it connects.
   * Answered once the command is stored; a scan already waiting is reused.
   */
  @Post(':uuid/scan')
  @HttpCode(HttpStatus.ACCEPTED)
  requestScan(
    @Param('uuid', endpointUuidPipe) endpointUuid: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ScanCommandResult> {
    return this.upstream.request(
      this.config.tcpCommanderUrl,
      `/endpoints/${endpointUuid}/scan`,
      { method: 'POST' },
      res,
    );
  }
}
