import { Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import type { ScanCommandResult } from '@window/contracts';
import { ScanRequestsService } from './scan-requests.service.js';

/** Internal API, called by api-gateway. */
@Controller('endpoints')
export class ScanRequestsController {
  constructor(private readonly scans: ScanRequestsService) {}

  @Post(':uuid/scan')
  @HttpCode(HttpStatus.ACCEPTED)
  request(@Param('uuid', ParseUUIDPipe) uuid: string): Promise<ScanCommandResult> {
    return this.scans.request(uuid.toLowerCase());
  }
}
