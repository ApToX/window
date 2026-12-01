import {
  hashSchema,
  MAX_HASH_DESCRIPTION_LENGTH,
  MAX_MALICIOUS_HASH_PAGE_SIZE,
  type PageQuery,
} from '@window/contracts';
import { z } from 'zod';

/** Body of `POST /malicious-hashes`; unknown fields are rejected. */
export const createMaliciousHashSchema = z.strictObject({
  hash: hashSchema,
  description: z.string().max(MAX_HASH_DESCRIPTION_LENGTH).nullish(),
});

export type CreateMaliciousHash = z.output<typeof createMaliciousHashSchema>;

/** Query of `GET /malicious-hashes`: numbers arrive as strings, so they are coerced. */
export const listMaliciousHashesQuerySchema = z.strictObject({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_MALICIOUS_HASH_PAGE_SIZE).default(50),
}) satisfies z.ZodType<PageQuery, unknown>;
