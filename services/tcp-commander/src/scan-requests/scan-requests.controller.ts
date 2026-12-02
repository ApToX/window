import { Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import type { ScanCommandResult } from '@window/contracts';
import { ScanRequestsService } from './scan-requests.service.js';

/** Internal API, called by api-gateway. */
@Controller('endpoints')
export class ScanRequestsController {
  constructor(private readonly scanRequests: ScanRequestsService) {}

  @Post(':uuid/scan')
  @HttpCode(HttpStatus.ACCEPTED)
  requestScan(@Param('uuid', ParseUUIDPipe) endpointUuid: string): Promise<ScanCommandResult> {
    return this.scanRequests.requestScan(endpointUuid.toLowerCase());
  }
}
