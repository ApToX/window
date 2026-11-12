import { BadRequestException, type PipeTransform } from '@nestjs/common';
import type { z } from 'zod';

/**
 * Parses a request body or query with a zod schema and passes on the parsed value (defaults and
 * coercions applied). A failure answers 400 with one `field message` line per problem.
 */
export class ZodValidationPipe<T extends z.ZodType> implements PipeTransform<unknown, z.output<T>> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.output<T> {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new BadRequestException(
        result.error.issues.map((issue) => [...issue.path, issue.message].join(' ')),
      );
    }
    return result.data;
  }
}
