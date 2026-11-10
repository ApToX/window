import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ListEndpointsQueryDto } from './list-endpoints-query.dto.js';

function parse(query: Record<string, string>) {
  const dto = plainToInstance(ListEndpointsQueryDto, query);
  return { dto, errors: validateSync(dto).map((error) => error.property) };
}

describe('ListEndpointsQueryDto', () => {
  it('defaults to the newest contact first, 20 per page', () => {
    expect(parse({})).toEqual({
      dto: { page: 1, pageSize: 20, sortBy: 'lastSeenAt', sortDir: 'desc' },
      errors: [],
    });
  });

  it('converts query strings to numbers', () => {
    expect(
      parse({ page: '3', pageSize: '50', sortBy: 'threatsCount', sortDir: 'asc' }).dto,
    ).toEqual({ page: 3, pageSize: 50, sortBy: 'threatsCount', sortDir: 'asc' });
  });

  it.each([
    [{ page: '0' }, 'page'],
    [{ pageSize: '101' }, 'pageSize'],
    [{ sortBy: 'password' }, 'sortBy'],
    [{ sortDir: 'sideways' }, 'sortDir'],
  ])('rejects %o', (query, property) => {
    expect(parse(query).errors).toEqual([property]);
  });
});
