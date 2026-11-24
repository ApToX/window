import { ENDPOINT_SORT_FIELDS, type EndpointQuery, type PageQuery } from '@window/contracts';
import { z } from 'zod';

/** A page may end at most this many rows in, so a request cannot make Postgres skip without bound. */
const MAX_PAGE_END = 1_000_000;

/** `page` (1-based) and `pageSize` shared by the paged read endpoints; query strings are coerced. */
const pageFields = z.strictObject({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

function withinPageEnd<T extends z.ZodType<PageQuery, unknown>>(schema: T) {
  return schema.refine((query) => query.page * query.pageSize <= MAX_PAGE_END, {
    message: `page × pageSize must be at most ${MAX_PAGE_END}`,
    path: ['page'],
  });
}

export const pageQuerySchema = withinPageEnd(pageFields) satisfies z.ZodType<PageQuery, unknown>;

/** Query of `GET /endpoints`: a page, newest contact first unless asked otherwise. */
export const listEndpointsQuerySchema = withinPageEnd(
  pageFields.extend({
    sortBy: z.enum(ENDPOINT_SORT_FIELDS).default('lastSeenAt'),
    sortDir: z.enum(['asc', 'desc']).default('desc'),
  }),
) satisfies z.ZodType<EndpointQuery, unknown>;
