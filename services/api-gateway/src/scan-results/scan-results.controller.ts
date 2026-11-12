import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import {
  CommunicationType,
  ROUTING_KEY,
  type ScanResult,
  scanReceivedMessageId,
  scanResultSchema,
  toScanReceivedEvent,
} from '@window/contracts';
import { EventPublisher } from '../messaging/event-publisher.service.js';
import { ZodValidationPipe } from '../validation/zod-validation.pipe.js';

@Controller('scan-results')
export class ScanResultsController {
  constructor(private readonly events: EventPublisher) {}

  /**
   * Receives an endpoint device's scan result. 202 means it is durably queued; on 503 the
   * endpoint should send the same report (same scanId) again.
   */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async receive(
    @Body(new ZodValidationPipe(scanResultSchema)) report: ScanResult,
  ): Promise<{ accepted: true; scanId: string }> {
    const event = toScanReceivedEvent(report, CommunicationType.Rest);
    await this.events.publish(ROUTING_KEY.ScanReceived, event, {
      messageId: scanReceivedMessageId(event.scanId),
    });

    return { accepted: true, scanId: event.scanId };
  }
}
