import { isDbUnavailable } from './database.js';

const pgError = (code: string, message = 'error') => Object.assign(new Error(message), { code });

describe('isDbUnavailable', () => {
  it.each([
    ['administrator shutdown (restart)', pgError('57P01')],
    ['server starting up', pgError('57P03')],
    ['too many connections', pgError('53300')],
    ['connection exception', pgError('08006')],
    ['connection refused', pgError('ECONNREFUSED')],
    ['host gone', pgError('ENOTFOUND')],
    [
      'database not accepting connections',
      pgError('55000', 'database "window" is not currently accepting connections'),
    ],
    ['dropped socket', new Error('Connection terminated unexpectedly')],
    ['pool connect timeout', new Error('timeout exceeded when trying to connect')],
  ])('is true for %s', (_case, error) => {
    expect(isDbUnavailable(error)).toBe(true);
  });

  it.each([
    ['bad data', pgError('22P02')],
    ['constraint violation', pgError('23505')],
    ['unrelated 55000', pgError('55000', 'currval of sequence "s" is not yet defined')],
    ['syntax error', pgError('42601')],
    ['plain error', new Error('handler bug')],
    ['not an error', undefined],
  ])('is false for %s', (_case, error) => {
    expect(isDbUnavailable(error)).toBe(false);
  });
});
