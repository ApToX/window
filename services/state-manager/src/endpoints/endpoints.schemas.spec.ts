import { listEndpointsQuerySchema, pageQuerySchema } from './endpoints.schemas.js';

function invalidFields(query: Record<string, string>): string[] {
  const result = listEndpointsQuerySchema.safeParse(query);
  return result.success ? [] : result.error.issues.map((issue) => String(issue.path[0] ?? ''));
}

describe('listEndpointsQuerySchema', () => {
  it('defaults to the newest contact first, 20 per page', () => {
    expect(listEndpointsQuerySchema.parse({})).toEqual({
      page: 1,
      pageSize: 20,
      sortBy: 'lastSeenAt',
      sortDir: 'desc',
    });
  });

  it('converts query strings to numbers', () => {
    expect(
      listEndpointsQuerySchema.parse({
        page: '3',
        pageSize: '50',
        sortBy: 'threatsCount',
        sortDir: 'asc',
      }),
    ).toEqual({ page: 3, pageSize: 50, sortBy: 'threatsCount', sortDir: 'asc' });
  });

  it.each([
    [{ page: '0' }, 'page'],
    [{ page: 'two' }, 'page'],
    [{ page: '10001', pageSize: '100' }, 'page'],
    [{ pageSize: '101' }, 'pageSize'],
    [{ sortBy: 'password' }, 'sortBy'],
    [{ sortDir: 'sideways' }, 'sortDir'],
    [{ extra: '1' }, ''],
  ])('rejects %o', (query, field) => {
    expect(invalidFields(query)).toEqual([field]);
  });

  it('accepts any page that ends within the first million rows', () => {
    expect(listEndpointsQuerySchema.parse({ page: '50000', pageSize: '20' })).toMatchObject({
      page: 50_000,
    });
  });
});

describe('pageQuerySchema', () => {
  it('rejects a page that ends past the first million rows', () => {
    expect(pageQuerySchema.safeParse({ page: '1000001', pageSize: '1' }).success).toBe(false);
    expect(pageQuerySchema.safeParse({ page: '1000000', pageSize: '1' }).success).toBe(true);
  });
});
