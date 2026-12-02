import {
  hashSchema,
  isoDateTimeSchema,
  issueMessages,
  scanResultSchema,
  uuidSchema,
} from './validation.js';

describe('isoDateTimeSchema', () => {
  it.each([
    ['2026-11-02T10:00:00Z', '2026-11-02T10:00:00.000Z'],
    ['2026-11-02T12:00:00.5+02:00', '2026-11-02T10:00:00.500Z'],
    ['2026-11-02T10:00z', '2026-11-02T10:00:00.000Z'],
    ['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.000Z'],
  ])('reads %s as %s (UTC)', (input, expected) => {
    expect(isoDateTimeSchema.parse(input)).toBe(expected);
  });

  it.each([
    ['2026-11-02T10:00:00', 'must be an ISO-8601 date with a timezone offset'],
    ['2026-11-02', 'must be an ISO-8601 date with a timezone offset'],
    ['2026-02-30T00:00:00Z', 'must be a valid date'],
    ['2026-02-29T00:00:00Z', 'must be a valid date'],
    ['2026-13-01T00:00:00Z', 'must be a valid date'],
    ['2026-11-02T25:00:00Z', 'must be a valid date'],
    ['garbage', 'must be an ISO-8601 date with a timezone offset'],
  ])('rejects %s with exactly one message', (input, message) => {
    const result = isoDateTimeSchema.safeParse(input);

    expect(result.error?.issues.map((issue) => issue.message)).toEqual([message]);
  });
});

describe('scanResultSchema', () => {
  const report = {
    scanId: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f',
    endpointUuid: '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f',
    hashes: [],
    nextExpectedAt: '2026-11-02T10:00:00Z',
  };

  it('reads a null commandId as absent, as the class-validator rules did', () => {
    const parsed = scanResultSchema.parse({ ...report, commandId: null });

    expect(parsed.commandId).toBeUndefined();
  });
});

describe('issueMessages', () => {
  it('prefixes each message with its field path', () => {
    const result = scanResultSchema.safeParse({ scanId: 'x', hashes: ['y'] });
    if (result.success) {
      throw new Error('expected the report to be invalid');
    }

    expect(issueMessages(result.error)).toEqual(
      expect.arrayContaining([
        'scanId must be a UUID',
        'hashes 0 must be a 32-128 character hex hash',
      ]),
    );
  });
});

describe('hashSchema', () => {
  it('accepts 32 to 128 hex characters and lowercases them', () => {
    expect(hashSchema.parse('A'.repeat(32))).toBe('a'.repeat(32));
    expect(hashSchema.parse('f'.repeat(128))).toBe('f'.repeat(128));
  });

  it.each(['a'.repeat(31), 'a'.repeat(129), 'g'.repeat(32), ''])('rejects %j', (input) => {
    expect(hashSchema.safeParse(input).success).toBe(false);
  });
});

describe('uuidSchema', () => {
  it('lowercases a UUID', () => {
    expect(uuidSchema.parse('0B3F2D4E-3C1A-4A8E-9F10-1D2B3C4D5E6F')).toBe(
      '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f',
    );
  });

  it('rejects anything else', () => {
    expect(uuidSchema.safeParse('endpoint-1').error?.issues[0]?.message).toBe('must be a UUID');
  });
});
