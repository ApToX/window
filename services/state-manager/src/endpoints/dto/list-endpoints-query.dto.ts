import { Type } from 'class-transformer';
import { IsIn, IsInt, Max, Min } from 'class-validator';
import {
  ENDPOINT_SORT_FIELDS,
  type EndpointSortField,
  type SortDirection,
} from '@window/contracts';

export class ListEndpointsQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;

  @IsIn(ENDPOINT_SORT_FIELDS)
  sortBy: EndpointSortField = 'lastSeenAt';

  @IsIn(['asc', 'desc'])
  sortDir: SortDirection = 'desc';
}
