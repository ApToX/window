import { NotFoundException, type PipeTransform } from '@nestjs/common';
import { STORED_HASH_PATTERN } from '@window/contracts';

/**
 * A string that is not a hash can never be on the list, so it answers 404, not 400. The stored
 * pattern keeps a listed hash of a non-standard length removable.
 */
export class HashParamPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!STORED_HASH_PATTERN.test(value)) {
      throw new NotFoundException('Not a hash on the list');
    }
    return value.toLowerCase();
  }
}
