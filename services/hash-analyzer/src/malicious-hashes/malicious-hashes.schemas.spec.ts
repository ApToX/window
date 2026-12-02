import { MAX_HASH_DESCRIPTION_LENGTH, MAX_MALICIOUS_HASH_PAGE_SIZE } from '@window/contracts';
import {
  createMaliciousHashSchema,
  listMaliciousHashesQuerySchema,
} from './malicious-hashes.schemas.js';

function invalidFields(body: object): string[] {
  const result = createMaliciousHashSchema.safeParse(body);
  return result.success ? [] : result.error.issues.map((issue) => String(issue.path[0] ?? ''));
}

describe('createMaliciousHashSchema', () => {
  it.each([
    ['MD5', 'a'.repeat(32)],
    ['SHA-1', 'B'.repeat(40)],
    ['SHA-256', 'c'.repeat(64)],
    ['SHA-512', 'd'.repeat(128)],
  ])('accepts a %s digest', (_, hash) => {
    expect(invalidFields({ hash })).toEqual([]);
  });

  it('accepts a missing or null description', () => {
    expect(invalidFields({ hash: 'a'.repeat(32), description: null })).toEqual([]);
  });

  it('trims the description, so a blank one counts as empty and keeps the stored one', () => {
    const parse = (description: string) =>
      createMaliciousHashSchema.parse({ hash: 'a'.repeat(32), description }).description;
    expect(parse('   ')).toBe('');
    expect(parse(' dropper ')).toBe('dropper');
  });

  it.each([
    [{ hash: 'a'.repeat(31) }, 'hash'],
    [{ hash: 'a'.repeat(129) }, 'hash'],
    [{ hash: 'a'.repeat(33) }, 'hash'],
    [{ hash: 'g'.repeat(32) }, 'hash'],
    [
      { hash: 'a'.repeat(32), description: 'x'.repeat(MAX_HASH_DESCRIPTION_LENGTH + 1) },
      'description',
    ],
    [{ hash: 'a'.repeat(32), extra: 1 }, ''],
  ])('rejects %o', (body, field) => {
    expect(invalidFields(body)).toEqual([field]);
  });
});

describe('listMaliciousHashesQuerySchema', () => {
  it('defaults to the first page of 50 and converts query strings to numbers', () => {
    expect(listMaliciousHashesQuerySchema.parse({})).toEqual({ page: 1, pageSize: 50 });
    expect(listMaliciousHashesQuerySchema.parse({ page: '2', pageSize: '500' })).toEqual({
      page: 2,
      pageSize: 500,
    });
  });

  it.each([
    { page: '0' },
    { page: 'abc' },
    { page: '1.5' },
    { pageSize: String(MAX_MALICIOUS_HASH_PAGE_SIZE + 1) },
    { sortBy: 'x' },
  ])('rejects %o', (query) => {
    expect(listMaliciousHashesQuerySchema.safeParse(query).success).toBe(false);
  });
});
