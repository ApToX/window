import { NotFoundException, type PipeTransform } from '@nestjs/common';
import { HASH_PATTERN } from '@window/contracts';

/**
 * Validates a `:hash` path parameter and passes it on lowercased. A string that is not a hash can
 * never be on the list, so it answers 404 ("not found") rather than 400.
 */
export class HashParamPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!HASH_PATTERN.test(value)) {
      throw new NotFoundException(`${value} is not on the list`);
    }
    return value.toLowerCase();
  }
}
