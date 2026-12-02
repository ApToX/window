import { MAX_ENDPOINT_PAGE_SIZE } from '@window/contracts';
import { listEndpointsQuerySchema } from './endpoints.schemas.js';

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
    [{ pageSize: String(MAX_ENDPOINT_PAGE_SIZE + 1) }, 'pageSize'],
    [{ sortBy: 'password' }, 'sortBy'],
    [{ sortDir: 'sideways' }, 'sortDir'],
    [{ extra: '1' }, ''],
  ])('rejects %o', (query, field) => {
    expect(invalidFields(query)).toEqual([field]);
  });
});
