import { hashSchema, type PageQuery } from '@window/contracts';
import { z } from 'zod';

/**
 * Body of `POST /malicious-hashes`; unknown fields are rejected. For a hash already listed, an
 * omitted, null or blank `description` keeps the stored one.
 */
export const createMaliciousHashSchema = z.strictObject({
  hash: hashSchema,
  description: z.string().trim().max(500).nullish(),
});

export type CreateMaliciousHash = z.output<typeof createMaliciousHashSchema>;

/** A page may end at most this many rows in, so a request cannot make Postgres skip without bound. */
const MAX_PAGE_END = 1_000_000;

/** Query of `GET /malicious-hashes`: numbers arrive as strings, so they are coerced. */
export const listMaliciousHashesQuerySchema = z
  .strictObject({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(500).default(50),
  })
  .refine((query) => query.page * query.pageSize <= MAX_PAGE_END, {
    message: `page × pageSize must be at most ${MAX_PAGE_END}`,
    path: ['page'],
  }) satisfies z.ZodType<PageQuery, unknown>;
