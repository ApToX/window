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

/** Query of `GET /malicious-hashes`: numbers arrive as strings, so they are coerced. */
export const listMaliciousHashesQuerySchema = z.strictObject({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
}) satisfies z.ZodType<PageQuery, unknown>;
