import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { CommunicationType, ROUTING_KEY } from '@window/contracts';
import { EventPublisher } from '../messaging/event-publisher.service.js';
import { ScanResultDto } from './dto/scan-result.dto.js';

@Controller('scan-results')
export class ScanResultsController {
  constructor(private readonly events: EventPublisher) {}

  /**
   * Receives an endpoint device's scan result. 202 means it is durably queued; on 503 the
   * endpoint should send the same report (same scanId) again.
   */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async receive(@Body() dto: ScanResultDto): Promise<{ accepted: true; scanId: string }> {
    const scanId = dto.scanId.toLowerCase();

    await this.events.publish(
      ROUTING_KEY.ScanReceived,
      {
        scanId,
        commandId: dto.commandId?.toLowerCase(),
        endpointUuid: dto.endpointUuid.toLowerCase(),
        hashes: [...new Set(dto.hashes.map((hash) => hash.toLowerCase()))],
        nextExpectedAt: new Date(dto.nextExpectedAt).toISOString(),
        communicationType: CommunicationType.Rest,
        receivedAt: new Date().toISOString(),
      },
      { messageId: `scan:${scanId}` },
    );

    return { accepted: true, scanId };
  }
}
