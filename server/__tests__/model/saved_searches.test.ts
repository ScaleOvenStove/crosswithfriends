import {pool, resetPoolMocks} from '../../__mocks__/pool';

jest.mock('../../model/pool', () => require('../../__mocks__/pool'));

import {
  MAX_SAVED_SEARCHES,
  createSavedSearch,
  deleteSavedSearch,
  listSavedSearches,
  renameSavedSearch,
} from '../../model/saved_searches';

const filter = {
  search: 'NY Times',
  sortBy: 'default',
  minRating: 0,
  statusFilter: {},
  sizeFilter: {},
  typeFilter: {},
  dayOfWeekFilter: {},
};
const row = {id: '7', name: 'NYT', filter, created_at: new Date('2026-12-29T00:00:00Z')};

beforeEach(() => resetPoolMocks());

describe('listSavedSearches', () => {
  it("reads only the user's rows, oldest first", async () => {
    pool.query.mockResolvedValue({rows: [row]});
    const result = await listSavedSearches('u1');
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('WHERE user_id = $1');
    expect(sql).toContain('ORDER BY created_at, id');
    expect(params).toEqual(['u1']);
    expect(result).toEqual([{id: '7', name: 'NYT', filter, createdAt: '2026-12-29T00:00:00.000Z'}]);
  });
});

describe('createSavedSearch', () => {
  it('inserts under the cap', async () => {
    pool.query.mockResolvedValue({rows: [row]});
    const result = await createSavedSearch('u1', 'NYT', filter);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/count\(\*\) FROM saved_searches WHERE user_id = \$1\) < \$4/);
    expect(params).toEqual(['u1', 'NYT', JSON.stringify(filter), MAX_SAVED_SEARCHES]);
    expect(result).toEqual({ok: true, savedSearch: expect.objectContaining({id: '7'})});
  });

  it('reports the cap when nothing was inserted', async () => {
    pool.query.mockResolvedValue({rows: []});
    expect(await createSavedSearch('u1', 'NYT', filter)).toEqual({ok: false, reason: 'limit'});
  });

  it('reports a duplicate name', async () => {
    pool.query.mockRejectedValue(Object.assign(new Error('dup'), {code: '23505'}));
    expect(await createSavedSearch('u1', 'NYT', filter)).toEqual({ok: false, reason: 'duplicate'});
  });

  it('rethrows other errors', async () => {
    pool.query.mockRejectedValue(new Error('down'));
    await expect(createSavedSearch('u1', 'NYT', filter)).rejects.toThrow('down');
  });
});

describe('renameSavedSearch', () => {
  it("updates only the user's own row", async () => {
    pool.query.mockResolvedValue({rows: [{...row, name: 'Times'}]});
    const result = await renameSavedSearch('u1', '7', 'Times');
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('WHERE id = $2 AND user_id = $1');
    expect(params).toEqual(['u1', '7', 'Times']);
    expect(result).toEqual({ok: true, savedSearch: expect.objectContaining({name: 'Times'})});
  });

  it('returns null when no row matched', async () => {
    pool.query.mockResolvedValue({rows: []});
    expect(await renameSavedSearch('u1', '7', 'Times')).toBeNull();
  });

  it('reports a duplicate name', async () => {
    pool.query.mockRejectedValue(Object.assign(new Error('dup'), {code: '23505'}));
    expect(await renameSavedSearch('u1', '7', 'Times')).toEqual({ok: false, reason: 'duplicate'});
  });
});

describe('deleteSavedSearch', () => {
  it("deletes only the user's own row", async () => {
    pool.query.mockResolvedValue({rowCount: 1});
    expect(await deleteSavedSearch('u1', '7')).toBe(true);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('WHERE id = $2 AND user_id = $1');
    expect(params).toEqual(['u1', '7']);
  });

  it('reports when nothing matched', async () => {
    pool.query.mockResolvedValue({rowCount: 0});
    expect(await deleteSavedSearch('u1', '7')).toBe(false);
  });
});
