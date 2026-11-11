import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import type { EndpointSummary, Page, Threat } from '@window/contracts';
import { EndpointsService } from './endpoints.service.js';
import { ListEndpointsQueryDto } from './dto/list-endpoints-query.dto.js';
import { PageQueryDto } from './dto/page-query.dto.js';

/** Internal read API; the UI reaches it through api-gateway. */
@Controller('endpoints')
export class EndpointsController {
  constructor(private readonly endpoints: EndpointsService) {}

  @Get()
  list(@Query() query: ListEndpointsQueryDto): Promise<Page<EndpointSummary>> {
    return this.endpoints.list(query);
  }

  @Get(':uuid/threats')
  async threats(
    @Param('uuid', ParseUUIDPipe) uuid: string,
    @Query() query: PageQueryDto,
  ): Promise<Page<Threat>> {
    const threats = await this.endpoints.lastScanThreats(uuid, query);
    if (!threats) {
      throw new NotFoundException(`Endpoint ${uuid} is not known`);
    }
    return threats;
  }
}
