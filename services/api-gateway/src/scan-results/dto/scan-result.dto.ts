import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
} from 'class-validator';
import { HASH_PATTERN, ISO_DATE_TIME_WITH_OFFSET } from '@window/contracts';

export class ScanResultDto {
  /** Generated on the endpoint, so a retried report is recognised and counted once. */
  @IsUUID()
  scanId!: string;

  /** Set when this report answers a `scan` command received over TCP. */
  @IsOptional()
  @IsUUID()
  commandId?: string;

  /** UUID generated on the endpoint device, not on Window. */
  @IsUUID()
  endpointUuid!: string;

  /** Hashes of the files which executed on the endpoint; empty when nothing ran. */
  @IsArray()
  @ArrayMaxSize(10_000)
  @IsString({ each: true })
  @Matches(HASH_PATTERN, { each: true })
  hashes!: string[];

  /** When this endpoint will contact Window next. */
  @IsDateString()
  @Matches(ISO_DATE_TIME_WITH_OFFSET, { message: 'nextExpectedAt must include a timezone offset' })
  nextExpectedAt!: string;
}
