import {pool, mockClient, resetPoolMocks} from '../../__mocks__/pool';

jest.mock('../../model/pool', () => require('../../__mocks__/pool'));

import {
  getInProgressGames,
  getUserSolveStats,
  backfillSolvesForDfacId,
  BACKFILL_STATEMENT_TIMEOUT_MS,
  clearInProgressGamesCache,
} from '../../model/puzzle_solve';

describe('getInProgressGames', () => {
  beforeEach(() => {
    resetPoolMocks();
    clearInProgressGamesCache();
  });

  const mockIdentity = (...dfacIds: string[]) =>
    pool.query.mockResolvedValueOnce({rows: dfacIds.map((dfac_id) => ({dfac_id}))});
  const lastSql = (): string => pool.query.mock.calls[pool.query.mock.calls.length - 1][0];

  it('returns empty array when user has no linked dfac_ids', async () => {
    pool.query.mockResolvedValueOnce({rows: []});

    const result = await getInProgressGames('user-123');

    expect(result).toEqual([]);
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query).toHaveBeenCalledWith('SELECT dfac_id FROM user_identity_map WHERE user_id = $1', [
      'user-123',
    ]);
  });

  it('returns in-progress games when user has linked dfac_ids', async () => {
    mockIdentity('dfac-abc');
    pool.query.mockResolvedValueOnce({
      rows: [
        {
          gid: 'game-1',
          pid: 'puzzle-1',
          title: 'Sunday Crossword',
          size: '15x15',
          last_activity: new Date('2026-02-22T12:00:00Z'),
        },
      ],
    });
    const result = await getInProgressGames('user-123');

    expect(result).toEqual([
      {
        gid: 'game-1',
        pid: 'puzzle-1',
        title: 'Sunday Crossword',
        size: '15x15',
        lastActivity: '2026-02-22T12:00:00.000Z',
        percentComplete: 0,
      },
    ]);
    // Identity map, then the query itself: nothing else on the way.
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(pool.query.mock.calls[1][1]).toEqual([['dfac-abc'], 'user-123']);
  });

  it('uses "Untitled" when title is null', async () => {
    mockIdentity('dfac-abc');
    pool.query.mockResolvedValueOnce({
      rows: [{gid: 'game-1', pid: 'puzzle-1', title: null, size: '15x15', last_activity: null}],
    });

    const result = await getInProgressGames('user-123');

    expect(result[0].title).toBe('Untitled');
    expect(result[0].lastActivity).toBe('');
    expect(result[0].percentComplete).toBe(0);
  });

  // Regression guard for the statement_timeout on this query (Sentry
  // NODE-EXPRESS-N). The solved/dismissed filters must run against the
  // grouped-by-gid set, not against every raw event row — a heavy user has
  // tens of thousands of events but only a handful of distinct games.
  it('applies the solved/dismissed filters after grouping by gid', async () => {
    mockIdentity('dfac-abc');
    pool.query.mockResolvedValueOnce({rows: []});

    await getInProgressGames('user-123');

    const sql = lastSql();
    const groupBy = sql.lastIndexOf('GROUP BY gid');
    const snapshotFilter = sql.indexOf('FROM game_snapshots');
    const dismissalFilter = sql.indexOf('FROM game_dismissals');

    expect(groupBy).toBeGreaterThan(-1);
    expect(snapshotFilter).toBeGreaterThan(groupBy);
    expect(dismissalFilter).toBeGreaterThan(groupBy);
    // ...and they reference the grouped CTE rather than the raw event rows.
    expect(sql).toContain('FROM candidate_games cg');
    expect(sql).not.toContain('all_events.gid');
    expect(sql).toContain('ORDER BY last_activity DESC\n         LIMIT 20');
  });

  it('reads only gid and ts by uid, so the (uid, gid, ts) index can answer without the heap', async () => {
    mockIdentity('dfac-abc');
    pool.query.mockResolvedValueOnce({rows: []});

    await getInProgressGames('user-123');

    const sql = lastSql();
    expect(sql).toContain('SELECT gid, MAX(ts) AS ts FROM game_events WHERE uid = ANY($1) GROUP BY gid');
    // No per-game probing: without its index that shape was far slower than
    // the query it replaced, and slower with it for one-event-per-game users.
    expect(sql).not.toContain('RECURSIVE');
  });

  it('narrows the params.id branch with the partial index predicate, verbatim', async () => {
    mockIdentity('dfac-abc');
    pool.query.mockResolvedValueOnce({rows: []});

    await getInProgressGames('user-123');

    const sql = lastSql();
    expect(sql).toContain(
      "WHERE (event_payload->'params'->>'id') = ANY($1)\n" +
        "             AND uid IS DISTINCT FROM (event_payload->'params'->>'id')"
    );
  });

  it('dedupes legacy firebase_history games against the games already found', async () => {
    mockIdentity('dfac-abc');
    pool.query.mockResolvedValueOnce({rows: []});

    await getInProgressGames('user-123');

    const sql = lastSql();
    expect(sql).toContain('WHERE fh.dfac_id = ANY($1) AND fh.solved = false');
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM ge_games g WHERE g.gid = fh.gid)');
    // game_events appears as a FROM target only in the two user-event branches
    // and the create-event join — not in a per-legacy-row probe.
    expect(sql.match(/FROM game_events/g)).toHaveLength(2);
    expect(sql.match(/JOIN game_events/g)).toHaveLength(1);
  });
});

describe('getUserSolveStats', () => {
  beforeEach(() => {
    resetPoolMocks();
  });

  it('returns {totalSolved, bySize, byDay, history} structure', async () => {
    // Combined stats+day CTE query (size rows then day rows via UNION ALL)
    pool.query.mockResolvedValueOnce({
      rows: [
        {stat_type: 'size', solve_mode: 'all', key: 'Standard', count: 5, avg_time: 300},
        {stat_type: 'day', solve_mode: 'all', key: 'Mon', count: 3, avg_time: 120},
      ],
    });
    // History query
    pool.query.mockResolvedValueOnce({
      rows: [],
    });

    const result = await getUserSolveStats('user-1');
    expect(result).toHaveProperty('totalSolved');
    expect(result).toHaveProperty('bySize');
    expect(result).toHaveProperty('byDay');
    expect(result).toHaveProperty('history');
    expect(result.bySize).toEqual([
      {size: 'Large', count: 0, avgTime: null},
      {size: 'Standard', count: 5, avgTime: 300},
      {size: 'Midi', count: 0, avgTime: null},
      {size: 'Mini', count: 0, avgTime: null},
    ]);
    expect(result.byDay).toEqual([{day: 'Mon', count: 3, avgTime: 120}]);
  });

  it('sums count across sizes for totalSolved', async () => {
    // Combined stats CTE returns both size rows
    pool.query.mockResolvedValueOnce({
      rows: [
        {stat_type: 'size', solve_mode: 'all', key: 'Mini', count: 3, avg_time: 60},
        {stat_type: 'size', solve_mode: 'all', key: 'Standard', count: 7, avg_time: 300},
      ],
    });
    pool.query.mockResolvedValueOnce({rows: []}); // history

    const result = await getUserSolveStats('user-1');
    expect(result.totalSolved).toBe(10);
    expect(result.bySize).toEqual([
      {size: 'Large', count: 0, avgTime: null},
      {size: 'Standard', count: 7, avgTime: 300},
      {size: 'Midi', count: 0, avgTime: null},
      {size: 'Mini', count: 3, avgTime: 60},
    ]);
  });

  it('returns four size buckets in fixed order for each mode', async () => {
    pool.query.mockResolvedValueOnce({
      rows: [
        {stat_type: 'size', solve_mode: 'solo', key: 'Midi', count: 2, avg_time: 180},
        {stat_type: 'size', solve_mode: 'coop', key: 'Large', count: 4, avg_time: 900},
        {stat_type: 'size', solve_mode: 'all', key: 'Large', count: 4, avg_time: 900},
        {stat_type: 'size', solve_mode: 'all', key: 'Midi', count: 2, avg_time: 180},
      ],
    });
    pool.query.mockResolvedValueOnce({rows: []});

    const result = await getUserSolveStats('user-1');

    expect(result.bySizeSolo).toEqual([
      {size: 'Large', count: 0, avgTime: null},
      {size: 'Standard', count: 0, avgTime: null},
      {size: 'Midi', count: 2, avgTime: 180},
      {size: 'Mini', count: 0, avgTime: null},
    ]);
    expect(result.bySizeCoop).toEqual([
      {size: 'Large', count: 4, avgTime: 900},
      {size: 'Standard', count: 0, avgTime: null},
      {size: 'Midi', count: 0, avgTime: null},
      {size: 'Mini', count: 0, avgTime: null},
    ]);
  });

  it('defaults title to "Untitled" and playerCount to 1', async () => {
    pool.query.mockResolvedValueOnce({rows: []}); // combined stats
    pool.query.mockResolvedValueOnce({
      rows: [
        {
          pid: 'p1',
          gid: 'g1',
          time_taken_to_solve: 200,
          solved_time: new Date('2026-01-15'),
          player_count: null,
          title: null,
          size: '5x5',
          dow: null,
        },
      ],
    }); // history

    const result = await getUserSolveStats('user-1');
    expect(result.history[0].title).toBe('Untitled');
    expect(result.history[0].playerCount).toBe(1);
    expect(result.history[0].dow).toBeNull();
  });

  it('includes dow field in history items', async () => {
    pool.query.mockResolvedValueOnce({rows: []}); // combined stats
    pool.query.mockResolvedValueOnce({
      rows: [
        {
          pid: 'p1',
          gid: 'g1',
          time_taken_to_solve: 200,
          solved_time: new Date('2026-01-15'),
          player_count: 1,
          title: 'Monday Puzzle',
          size: '5x5',
          dow: 'Mon',
        },
      ],
    }); // history

    const result = await getUserSolveStats('user-1');
    expect(result.history[0].dow).toBe('Mon');
  });

  it('fetches co-solvers for collaborative games (player_count > 1)', async () => {
    pool.query.mockResolvedValueOnce({rows: []}); // combined stats
    pool.query.mockResolvedValueOnce({
      rows: [
        {
          pid: 'p1',
          gid: 'g-collab',
          time_taken_to_solve: 200,
          solved_time: new Date('2026-01-15'),
          player_count: 3,
          title: 'Collab Puzzle',
          size: '15x15',
          dow: null,
        },
      ],
    }); // history
    // Combined co-solver + count query (uses window function)
    pool.query.mockResolvedValueOnce({
      rows: [
        {gid: 'g-collab', user_id: 'friend-1', display_name: 'Friend', solver_count: 2},
        {gid: 'g-collab', user_id: 'user-1', display_name: 'Me', solver_count: 2},
      ],
    });

    const result = await getUserSolveStats('user-1');
    expect(result.history[0].coSolvers).toHaveLength(1);
    expect(result.history[0].coSolvers[0].displayName).toBe('Friend');
    expect(result.history[0].anonCount).toBe(1); // 3 players - 2 authenticated = 1 anon
  });
});

describe('backfillSolvesForDfacId', () => {
  beforeEach(() => {
    resetPoolMocks();
  });

  // [BEGIN, SET LOCAL, INSERT, COMMIT] on the transaction client.
  const insertCall = () => mockClient.query.mock.calls.find(([sql]: [string]) => sql.includes('INSERT'))!;

  it('returns rowCount from INSERT...ON CONFLICT DO NOTHING', async () => {
    mockClient.query.mockImplementation(async (sql: string) => (sql.includes('INSERT') ? {rowCount: 3} : {}));
    const result = await backfillSolvesForDfacId('user-1', 'dfac-abc');
    expect(result).toBe(3);
  });

  it('passes userId and dfacId to the query', async () => {
    mockClient.query.mockResolvedValue({rowCount: 0});
    await backfillSolvesForDfacId('user-1', 'dfac-xyz');
    const params = insertCall()[1] as any[];
    expect(params[0]).toBe('user-1');
    expect(params[1]).toBe('dfac-xyz');
  });

  it('uses ON CONFLICT DO NOTHING so repeated calls are safe', async () => {
    mockClient.query.mockResolvedValue({rowCount: 0});
    await backfillSolvesForDfacId('user-1', 'dfac-abc');
    expect(insertCall()[0]).toContain('ON CONFLICT DO NOTHING');
  });

  // Sentry NODE-EXPRESS-Q: the main pool's 30s limit is too short for a heavy
  // player's history, so the backfill raises its own limit inside a transaction.
  it('raises the statement timeout for its own transaction only', async () => {
    mockClient.query.mockResolvedValue({rowCount: 0});
    await backfillSolvesForDfacId('user-1', 'dfac-abc');
    const sqls = mockClient.query.mock.calls.map(([sql]: [string]) => sql);
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls[1]).toBe(`SET LOCAL statement_timeout = ${BACKFILL_STATEMENT_TIMEOUT_MS}`);
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    expect(mockClient.release).toHaveBeenCalled();
  });

  it('rolls back and releases the client when the insert fails', async () => {
    const timeout = Object.assign(new Error('canceling statement'), {code: '57014'});
    mockClient.query.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT')) throw timeout;
      return {};
    });
    await expect(backfillSolvesForDfacId('user-1', 'dfac-abc')).rejects.toBe(timeout);
    const sqls = mockClient.query.mock.calls.map(([sql]: [string]) => sql);
    expect(sqls).toContain('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
    expect(mockClient.release).toHaveBeenCalled();
  });
});
