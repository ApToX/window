import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import type { EndpointSummary, Page, ScanCommandResult, Threat } from '@window/contracts';
import { gatewayConfig, type GatewayConfig } from '../config/gateway.config.js';
import { UpstreamClient, withQuery } from '../upstream/upstream.client.js';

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
  listEndpoints(@Query() query: Record<string, string>): Promise<Page<EndpointSummary>> {
    return this.upstream.request(this.config.stateManagerUrl, withQuery('/endpoints', query));
  }

  @Get(':uuid/threats')
  listLastScanThreats(
    @Param('uuid', ParseUUIDPipe) endpointUuid: string,
    @Query() query: Record<string, string>,
  ): Promise<Page<Threat>> {
    return this.upstream.request(
      this.config.stateManagerUrl,
      withQuery(`/endpoints/${endpointUuid}/threats`, query),
    );
  }

  /**
   * Asks the endpoint to scan over TCP: now when it is connected, otherwise once it connects.
   * Answered once the command is stored; a scan already waiting is reused.
   */
  @Post(':uuid/scan')
  @HttpCode(HttpStatus.ACCEPTED)
  requestScan(@Param('uuid', ParseUUIDPipe) endpointUuid: string): Promise<ScanCommandResult> {
    return this.upstream.request(
      this.config.tcpCommanderUrl,
      `/endpoints/${endpointUuid.toLowerCase()}/scan`,
      { method: 'POST' },
    );
  }
}
