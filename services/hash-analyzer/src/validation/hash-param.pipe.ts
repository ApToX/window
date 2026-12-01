import { NotFoundException, type PipeTransform } from '@nestjs/common';
import { STORED_HASH_PATTERN } from '@window/contracts';

/**
 * A string that is not a hash can never be on the list, so it answers 404 ("not found") rather
 * than 400. `STORED_HASH_PATTERN`, so a listed hash of any length the column allows stays removable.
 */
export class HashParamPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!STORED_HASH_PATTERN.test(value)) {
      throw new NotFoundException('Not a hash on the list');
    }
    return value.toLowerCase();
  }
}
