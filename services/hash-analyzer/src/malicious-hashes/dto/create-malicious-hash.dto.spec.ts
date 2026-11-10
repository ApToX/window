import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateMaliciousHashDto } from './create-malicious-hash.dto.js';

function invalidFields(body: object): string[] {
  return validateSync(plainToInstance(CreateMaliciousHashDto, body)).map((error) => error.property);
}

describe('CreateMaliciousHashDto', () => {
  it.each([
    ['MD5', 'a'.repeat(32)],
    ['SHA-1', 'B'.repeat(40)],
    ['SHA-256', 'c'.repeat(64)],
    ['SHA-512', 'd'.repeat(128)],
  ])('accepts a %s digest', (_, hash) => {
    expect(invalidFields({ hash })).toEqual([]);
  });

  it.each([
    [{ hash: 'a'.repeat(31) }, 'hash'],
    [{ hash: 'a'.repeat(129) }, 'hash'],
    [{ hash: 'g'.repeat(32) }, 'hash'],
    [{ hash: 'a'.repeat(32), description: 'x'.repeat(501) }, 'description'],
  ])('rejects %o', (body, field) => {
    expect(invalidFields(body)).toEqual([field]);
  });
});
