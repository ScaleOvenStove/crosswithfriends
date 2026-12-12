import {pool, mockClient, resetPoolMocks} from '../../__mocks__/pool';

jest.mock('../../model/pool', () => require('../../__mocks__/pool'));

import {
  getInProgressGames,
  getUserSolveStats,
  backfillSolvesForDfacId,
  BACKFILL_STATEMENT_TIMEOUT_MS,
  clearInProgressGamesCache,
  resetInProgressIndexCheck,
} from '../../model/puzzle_solve';

describe('getInProgressGames', () => {
  beforeEach(() => {
    resetPoolMocks();
    clearInProgressGamesCache();
    resetInProgressIndexCheck();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // Query order: identity map, then (until it has answered yes once) the
  // index probe, then the in-progress query itself.
  const mockIdentity = (...dfacIds: string[]) =>
    pool.query.mockResolvedValueOnce({rows: dfacIds.map((dfac_id) => ({dfac_id}))});
  const mockIndexProbe = (ready: number) => pool.query.mockResolvedValueOnce({rows: [{ready}]});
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
    mockIndexProbe(2);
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
    expect(pool.query).toHaveBeenCalledTimes(3);
    expect(pool.query.mock.calls[2][1]).toEqual([['dfac-abc'], 'user-123']);
  });

  it('uses "Untitled" when title is null', async () => {
    mockIdentity('dfac-abc');
    mockIndexProbe(2);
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
  it.each([
    ['indexed', 2],
    ['legacy', 0],
  ])('applies the solved/dismissed filters after grouping by gid (%s query)', async (_name, ready) => {
    mockIdentity('dfac-abc');
    mockIndexProbe(ready);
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
    // Both shapes keep the page size and the ordering.
    expect(sql).toContain('ORDER BY last_activity DESC\n         LIMIT 20');
  });

  describe('choosing the candidate query', () => {
    it('probes for both indexes by name and requires them to be valid', async () => {
      mockIdentity('dfac-abc');
      mockIndexProbe(2);
      pool.query.mockResolvedValueOnce({rows: []});

      await getInProgressGames('user-123');

      const [probeSql, probeParams] = pool.query.mock.calls[1];
      expect(probeSql).toContain('i.indisvalid');
      expect(probeParams).toEqual([['game_events_uid_gid_ts_idx', 'game_events_payload_id_mismatch_idx']]);
    });

    it('uses the skip scan once both indexes are valid', async () => {
      mockIdentity('dfac-abc');
      mockIndexProbe(2);
      pool.query.mockResolvedValueOnce({rows: []});

      await getInProgressGames('user-123');

      const sql = lastSql();
      expect(sql).toMatch(/^WITH RECURSIVE uid_walk AS/);
      // One probe per game: first entry of a gid, then jump past it. The
      // ORDER BY has to match the index's column order for that to be a probe.
      expect(sql).toContain('WHERE uid = w.dfac_id AND gid > w.gid');
      expect(sql.match(/ORDER BY gid, ts DESC NULLS LAST\s+LIMIT 1/g)).toHaveLength(2);
      // The params.id branch must carry the partial index's predicate
      // verbatim, or the planner cannot use that index.
      expect(sql).toContain("AND uid IS DISTINCT FROM (event_payload->'params'->>'id')");
      // No scan of the user's whole history by uid.
      expect(sql).not.toContain('WHERE uid = ANY($1)');
      // The legacy branch dedupes against the games already found, not game_events.
      expect(sql).toContain('NOT EXISTS (SELECT 1 FROM ge_games g WHERE g.gid = fh.gid)');
    });

    it.each([
      ['neither index exists', 0],
      ['only one index is valid', 1],
    ])('keeps the legacy query when %s', async (_name, ready) => {
      mockIdentity('dfac-abc');
      mockIndexProbe(ready);
      pool.query.mockResolvedValueOnce({rows: [{gid: 'g1', pid: 'p1', title: 'T', size: '5x5'}]});

      const result = await getInProgressGames('user-123');

      expect(lastSql()).toMatch(/^WITH candidate_games AS/);
      expect(lastSql()).not.toContain('RECURSIVE');
      expect(result).toHaveLength(1);
    });

    it('keeps the legacy query when the probe itself fails', async () => {
      mockIdentity('dfac-abc');
      pool.query.mockRejectedValueOnce(new Error('permission denied for pg_index'));
      pool.query.mockResolvedValueOnce({rows: []});

      await expect(getInProgressGames('user-123')).resolves.toEqual([]);

      expect(lastSql()).toMatch(/^WITH candidate_games AS/);
    });

    it('stops probing once the indexes have been seen', async () => {
      mockIdentity('dfac-abc');
      mockIndexProbe(2);
      pool.query.mockResolvedValueOnce({rows: []});
      await getInProgressGames('user-1');

      mockIdentity('dfac-def');
      pool.query.mockResolvedValueOnce({rows: []});
      await getInProgressGames('user-2');

      // 3 queries for the first user, 2 for the second: no second probe.
      expect(pool.query).toHaveBeenCalledTimes(5);
      expect(lastSql()).toMatch(/^WITH RECURSIVE uid_walk AS/);
    });

    it('re-probes a missing index only after the recheck interval', async () => {
      jest.useFakeTimers({now: new Date('2026-12-01T00:00:00Z')});

      mockIdentity('dfac-abc');
      mockIndexProbe(0);
      pool.query.mockResolvedValueOnce({rows: []});
      await getInProgressGames('user-1');
      expect(pool.query).toHaveBeenCalledTimes(3);

      // A minute later: no probe, still the legacy query.
      jest.setSystemTime(new Date('2026-12-01T00:01:00Z'));
      mockIdentity('dfac-def');
      pool.query.mockResolvedValueOnce({rows: []});
      await getInProgressGames('user-2');
      expect(pool.query).toHaveBeenCalledTimes(5);
      expect(lastSql()).toMatch(/^WITH candidate_games AS/);

      // Past the interval, with the migration now applied: probe, then switch.
      jest.setSystemTime(new Date('2026-12-01T00:06:00Z'));
      mockIdentity('dfac-ghi');
      mockIndexProbe(2);
      pool.query.mockResolvedValueOnce({rows: []});
      await getInProgressGames('user-3');
      expect(pool.query).toHaveBeenCalledTimes(8);
      expect(lastSql()).toMatch(/^WITH RECURSIVE uid_walk AS/);
    });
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
