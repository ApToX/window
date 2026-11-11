import { IsIn } from 'class-validator';
import {
  ENDPOINT_SORT_FIELDS,
  type EndpointSortField,
  type SortDirection,
} from '@window/contracts';
import { PageQueryDto } from './page-query.dto.js';

export class ListEndpointsQueryDto extends PageQueryDto {
  @IsIn(ENDPOINT_SORT_FIELDS)
  sortBy: EndpointSortField = 'lastSeenAt';

  @IsIn(['asc', 'desc'])
  sortDir: SortDirection = 'desc';
}
