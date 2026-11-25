import { isDbUnavailable, isPermanentDbError } from './errors.js';

const pgError = (code: string, message = 'error') => Object.assign(new Error(message), { code });

describe('isDbUnavailable', () => {
  it.each([
    ['administrator shutdown (restart)', pgError('57P01')],
    ['server starting up', pgError('57P03')],
    ['too many connections', pgError('53300')],
    ['insufficient resources', pgError('53000')],
    ['disk full', pgError('53100')],
    ['a statement the server cancelled at statement_timeout (saturated)', pgError('57014')],
    ['connection exception', pgError('08006')],
    ['connection refused', pgError('ECONNREFUSED')],
    ['host gone', pgError('ENOTFOUND')],
    ['host unreachable', pgError('EHOSTUNREACH')],
    [
      'database not accepting connections',
      pgError('55000', 'database "window" is not currently accepting connections'),
    ],
    ['dropped socket', new Error('Connection terminated unexpectedly')],
    ['pool connect timeout', new Error('timeout exceeded when trying to connect')],
    [
      'a server that stopped answering (client-side query timeout)',
      new Error('Query read timeout'),
    ],
    [
      'a client broken by a dropped connection',
      new Error('Client has encountered a connection error and is not queryable'),
    ],
    [
      'a dropped socket from a driver that sets its own code',
      pgError('ERR_DRIVER', 'Connection terminated unexpectedly'),
    ],
    ['a wrapped cause', new Error('query failed', { cause: pgError('ECONNREFUSED') })],
    [
      'one error per address tried (IPv6 and IPv4)',
      new AggregateError([pgError('ECONNREFUSED'), pgError('ECONNREFUSED')], ''),
    ],
  ])('is true for %s', (_case, error) => {
    expect(isDbUnavailable(error)).toBe(true);
  });

  it.each([
    ['bad data', pgError('22P02')],
    ['constraint violation', pgError('23505')],
    ['protocol violation (a bug, not an outage)', pgError('08P01')],
    ['a configured limit this work exceeds every time', pgError('53400')],
    ['out of memory, which one oversized message can cause every time', pgError('53200')],
    ['unrelated 55000', pgError('55000', 'currval of sequence "s" is not yet defined')],
    ['a client closed by our own code', new Error('Client was closed and is not queryable')],
    ['syntax error', pgError('42601')],
    ['plain error', new Error('handler bug')],
    ['a wrapped permanent error', new Error('query failed', { cause: pgError('23505') })],
    ['not an error', undefined],
    ['a string', 'ECONNREFUSED'],
  ])('is false for %s', (_case, error) => {
    expect(isDbUnavailable(error)).toBe(false);
  });

  it('works as an array callback, which passes an index as the second argument', () => {
    expect([new Error('x'), pgError('ECONNREFUSED')].some(isDbUnavailable)).toBe(true);
  });

  it('stops on an error that is its own cause', () => {
    const loop: Error & { cause?: unknown } = new Error('loop');
    loop.cause = loop;

    expect(isDbUnavailable(loop)).toBe(false);
  });
});

describe('isPermanentDbError', () => {
  it.each([
    ['bad data', pgError('22P02'), true],
    ['constraint violation', pgError('23505'), true],
    ['outage', pgError('57P01'), false],
    [
      'a wrapped constraint violation',
      new Error('insert failed', { cause: pgError('23505') }),
      true,
    ],
    ['one of several errors', new AggregateError([new Error('x'), pgError('22P02')], ''), true],
    ['not an error', null, false],
  ])('%s -> %s', (_case, error, expected) => {
    expect(isPermanentDbError(error)).toBe(expected);
  });
});
