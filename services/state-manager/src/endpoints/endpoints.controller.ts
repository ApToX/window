import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import type { EndpointQuery, EndpointSummary, Page, PageQuery, Threat } from '@window/contracts';
import { ZodValidationPipe } from '../validation/zod-validation.pipe.js';
import { EndpointsService } from './endpoints.service.js';
import { listEndpointsQuerySchema, pageQuerySchema } from './endpoints.schemas.js';

/** Internal read API; the UI reaches it through api-gateway. */
@Controller('endpoints')
export class EndpointsController {
  constructor(private readonly endpoints: EndpointsService) {}

  @Get()
  listEndpoints(
    @Query(new ZodValidationPipe(listEndpointsQuerySchema)) query: EndpointQuery,
  ): Promise<Page<EndpointSummary>> {
    return this.endpoints.listEndpoints(query);
  }

  @Get(':uuid/threats')
  listLastScanThreats(
    @Param('uuid', ParseUUIDPipe) endpointUuid: string,
    @Query(new ZodValidationPipe(pageQuerySchema)) query: PageQuery,
  ): Promise<Page<Threat>> {
    return this.endpoints.listLastScanThreats(endpointUuid, query);
  }
}
