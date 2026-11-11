import { Type } from 'class-transformer';
import type { PageQuery } from '@window/contracts';
import { IsInt, Max, Min } from 'class-validator';

export class ListMaliciousHashesQueryDto implements PageQuery {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  pageSize = 50;
}
