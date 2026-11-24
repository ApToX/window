import { ENDPOINT_SORT_FIELDS, type EndpointQuery, type PageQuery } from '@window/contracts';
import { z } from 'zod';

/**
 * `page` (1-based) and `pageSize` shared by the paged read endpoints; query strings are coerced.
 * `page` is capped so a request cannot make Postgres skip an unbounded number of rows.
 */
export const pageQuerySchema = z.strictObject({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
}) satisfies z.ZodType<PageQuery, unknown>;

/** Query of `GET /endpoints`: a page, newest contact first unless asked otherwise. */
export const listEndpointsQuerySchema = pageQuerySchema.extend({
  sortBy: z.enum(ENDPOINT_SORT_FIELDS).default('lastSeenAt'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
}) satisfies z.ZodType<EndpointQuery, unknown>;
