import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { HASH_PATTERN } from '@window/contracts';

export class CreateMaliciousHashDto {
  @Matches(HASH_PATTERN)
  hash!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}
