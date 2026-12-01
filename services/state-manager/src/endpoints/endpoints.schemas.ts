import {
  ENDPOINT_SORT_FIELDS,
  type EndpointQuery,
  MAX_ENDPOINT_PAGE_SIZE,
  type PageQuery,
} from '@window/contracts';
import { z } from 'zod';

/** `page` (1-based) and `pageSize` shared by the paged read endpoints; query strings are coerced. */
export const pageQuerySchema = z.strictObject({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_ENDPOINT_PAGE_SIZE).default(20),
}) satisfies z.ZodType<PageQuery, unknown>;

/** Query of `GET /endpoints`: a page, newest contact first unless asked otherwise. */
export const listEndpointsQuerySchema = pageQuerySchema.extend({
  sortBy: z.enum(ENDPOINT_SORT_FIELDS).default('lastSeenAt'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
}) satisfies z.ZodType<EndpointQuery, unknown>;
