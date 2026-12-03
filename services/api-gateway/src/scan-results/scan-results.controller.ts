import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  CommunicationType,
  ROUTING_KEY,
  type ScanResult,
  scanReceivedMessageId,
  scanReceivedRoutingKey,
  scanResultSchema,
  toScanReceivedEvent,
} from '@window/contracts';
import { MessageBus, NonRetryableError } from '@window/messaging';
import { ZodValidationPipe } from '../validation/zod-validation.pipe.js';

@Controller('scan-results')
export class ScanResultsController {
  private readonly logger = new Logger(ScanResultsController.name);

  constructor(private readonly bus: MessageBus) {}

  /**
   * Receives an endpoint device's scan result. 202 means RabbitMQ confirmed it is durably queued;
   * on 503 the endpoint should send the same report (same scanId) again, so a report is never
   * silently dropped.
   */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async receiveScanResult(
    @Body(new ZodValidationPipe(scanResultSchema)) report: ScanResult,
  ): Promise<{ accepted: true; scanId: string }> {
    const scanReceived = toScanReceivedEvent(report, CommunicationType.Rest);

    try {
      await this.bus.publish(ROUTING_KEY.ScanReceived, scanReceived, {
        messageId: scanReceivedMessageId(scanReceived.scanId),
        routingKey: scanReceivedRoutingKey(scanReceived),
      });
    } catch (error) {
      if (error instanceof NonRetryableError) {
        throw error; // An event the schema refuses is a bug (500): retrying cannot fix it.
      }
      this.logger.error(
        `Could not publish ${ROUTING_KEY.ScanReceived}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new ServiceUnavailableException('Message broker unavailable, retry later');
    }

    return { accepted: true, scanId: scanReceived.scanId };
  }
}
