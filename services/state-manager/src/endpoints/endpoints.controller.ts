import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import type { EndpointQuery, EndpointSummary, Page, PageQuery, Threat } from '@window/contracts';
import { ZodValidationPipe } from '../validation/zod-validation.pipe.js';
import { EndpointsService } from './endpoints.service.js';
import { listEndpointsQuerySchema, pageQuerySchema } from './endpoints.schemas.js';

/** Internal read API; the UI reaches it through api-gateway. */
@Controller('endpoints')
export class EndpointsController {
  constructor(private readonly endpoints: EndpointsService) {}

  @Get()
  list(
    @Query(new ZodValidationPipe(listEndpointsQuerySchema)) query: EndpointQuery,
  ): Promise<Page<EndpointSummary>> {
    return this.endpoints.list(query);
  }

  @Get(':uuid/threats')
  async threats(
    @Param('uuid', ParseUUIDPipe) uuid: string,
    @Query(new ZodValidationPipe(pageQuerySchema)) query: PageQuery,
  ): Promise<Page<Threat>> {
    const threats = await this.endpoints.lastScanThreats(uuid, query);
    if (!threats) {
      throw new NotFoundException(`Endpoint ${uuid} is not known`);
    }
    return threats;
  }
}
