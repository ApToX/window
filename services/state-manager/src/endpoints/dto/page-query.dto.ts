import { Type } from 'class-transformer';
import type { PageQuery } from '@window/contracts';
import { IsInt, Max, Min } from 'class-validator';

/** `page` (1-based) and `pageSize` shared by the paged read endpoints. */
export class PageQueryDto implements PageQuery {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;
}
