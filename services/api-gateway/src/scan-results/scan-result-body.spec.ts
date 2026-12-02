import { scanResultSchema } from '@window/contracts';

const valid = {
  scanId: '11111111-1111-4111-8111-111111111111',
  endpointUuid: '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f',
  hashes: ['44d88612fea8a8f36de82e1278abb02f'],
  nextExpectedAt: '2026-11-02T10:05:00Z',
};

function invalidFields(body: object): string[] {
  const result = scanResultSchema.safeParse(body);
  // An unknown field is reported on the object itself, so with an empty path.
  const fields = result.success ? [] : result.error.issues.map((issue) => issue.path[0] ?? '');
  return [...new Set(fields)].map(String);
}

describe('POST /scan-results body (scanResultSchema)', () => {
  it('accepts a report, with or without the scan command it answers', () => {
    expect(invalidFields(valid)).toEqual([]);
    expect(invalidFields({ ...valid, commandId: '22222222-2222-4222-8222-222222222222' })).toEqual(
      [],
    );
  });

  it('accepts a clean scan with no hashes', () => {
    expect(invalidFields({ ...valid, hashes: [] })).toEqual([]);
  });

  it.each([
    [{ scanId: undefined }, 'scanId'],
    [{ commandId: 'abc' }, 'commandId'],
    [{ endpointUuid: 'endpoint-1' }, 'endpointUuid'],
    [{ hashes: ['not-hex'] }, 'hashes'],
    [{ hashes: ['ab'] }, 'hashes'],
    [{ hashes: Array.from({ length: 10_001 }, () => 'a'.repeat(32)) }, 'hashes'],
    [{ nextExpectedAt: 'tomorrow' }, 'nextExpectedAt'],
    [{ nextExpectedAt: '2026-11-02T10:05:00' }, 'nextExpectedAt'],
    [{ extra: true }, ''],
  ])('rejects %o', (change, field) => {
    expect(invalidFields({ ...valid, ...change })).toEqual([field]);
  });
});
