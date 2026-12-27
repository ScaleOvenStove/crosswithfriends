import * as fs from 'fs';
import * as path from 'path';
import {pool, resetPoolMocks} from '../../__mocks__/pool';

jest.mock('../../model/pool', () => require('../../__mocks__/pool'));
jest.mock('@sentry/node', () => ({captureException: jest.fn()}));

import * as Sentry from '@sentry/node';
import {
  markGamePlayersSolved,
  PLAYER_ROW_REFRESH_MS,
  recordGamePlayer,
  resetGamePlayerThrottle,
} from '../../model/game_players';
import {addGameEvent} from '../../model/game';
import {saveGameSnapshot} from '../../model/game_snapshot';

const TS = '2026-02-01T10:01:00.000Z';
const playerWrites = () =>
  pool.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO game_players'));

beforeEach(() => {
  resetPoolMocks();
  resetGamePlayerThrottle();
  (Sentry.captureException as jest.Mock).mockClear();
  pool.query.mockResolvedValue({rows: []});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('recordGamePlayer', () => {
  it('upserts the (dfac_id, gid) row with the event timestamp', async () => {
    await recordGamePlayer('g1', 'dfac-1', TS);

    expect(playerWrites()).toHaveLength(1);
    const [sql, params] = pool.query.mock.calls[0];
    expect(params).toEqual(['dfac-1', 'g1', TS]);
    expect(sql).toContain('ON CONFLICT (dfac_id, gid) DO UPDATE');
    // last_activity only moves forward, and solved can only turn on: a later
    // event repairs a markGamePlayersSolved write that failed, never undoes one
    expect(sql).toContain('GREATEST(game_players.last_activity, EXCLUDED.last_activity)');
    expect(sql).toContain('solved = game_players.solved OR EXCLUDED.solved');
  });

  it('takes pid from the create event, then the snapshot, and starts solved if a snapshot exists', async () => {
    await recordGamePlayer('g1', 'dfac-1', TS);
    const sql = String(pool.query.mock.calls[0][0]);
    expect(sql).toMatch(/COALESCE\(\s*\(SELECT event_payload->'params'->>'pid' FROM game_events/);
    expect(sql).toContain('(SELECT pid FROM game_snapshots WHERE gid = $2)');
    expect(sql).toContain('EXISTS (SELECT 1 FROM game_snapshots WHERE gid = $2)');
  });

  it('writes once per player per game within the refresh window', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await recordGamePlayer('g1', 'dfac-1', TS);
    now.mockReturnValue(1_000_000 + PLAYER_ROW_REFRESH_MS - 1);
    await recordGamePlayer('g1', 'dfac-1', TS);
    expect(playerWrites()).toHaveLength(1);

    // Another player, or another game, is a different row
    await recordGamePlayer('g1', 'dfac-2', TS);
    await recordGamePlayer('g2', 'dfac-1', TS);
    expect(playerWrites()).toHaveLength(3);

    now.mockReturnValue(1_000_000 + PLAYER_ROW_REFRESH_MS);
    await recordGamePlayer('g1', 'dfac-1', TS);
    expect(playerWrites()).toHaveLength(4);
  });

  it.each([
    ['empty string', ''],
    ['non-string', {evil: 1}],
    ['number', 42],
    ['over-long string', 'x'.repeat(129)],
  ])('ignores a %s dfac_id', async (_label, dfacId) => {
    await recordGamePlayer('g1', dfacId, TS);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('reports a failed write without throwing, and retries on the next event', async () => {
    pool.query.mockRejectedValueOnce(new Error('relation "game_players" does not exist'));
    await expect(recordGamePlayer('g1', 'dfac-1', TS)).resolves.toBeUndefined();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);

    await recordGamePlayer('g1', 'dfac-1', TS);
    expect(playerWrites()).toHaveLength(2);
  });
});

describe('markGamePlayersSolved', () => {
  it("marks every player in the game's events solved, not the snapshot's users", async () => {
    await markGamePlayersSolved('g1', 'p1');
    const [sql, params] = pool.query.mock.calls[0];
    expect(params).toEqual(['g1', 'p1']);
    expect(sql).toMatch(/SELECT uid AS player, ts FROM game_events WHERE gid = \$1/);
    // Players recorded only in params.id (old events) are marked too
    expect(sql).toContain("uid IS DISTINCT FROM (event_payload->'params'->>'id')");
    expect(sql).not.toContain('snapshot');
    expect(sql).toMatch(/DO UPDATE SET\s+solved = true/);
  });

  it('reports a failed write without throwing', async () => {
    pool.query.mockRejectedValueOnce(new Error('boom'));
    await expect(markGamePlayersSolved('g1', 'p1')).resolves.toBeUndefined();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });
});

describe('addGameEvent keeps game_players current', () => {
  it('writes the player row after the event, with the same timestamp', async () => {
    await addGameEvent('g1', {timestamp: Date.parse(TS), type: 'updateCell', params: {id: 'dfac-1'}});

    expect(pool.query.mock.calls[0][0]).toContain('INSERT INTO game_events');
    expect(pool.query.mock.calls[1][0]).toContain('INSERT INTO game_players');
    expect(pool.query.mock.calls[1][1]).toEqual(['dfac-1', 'g1', TS]);
  });

  it('does not wait for the player row, so a stalled upkeep write cannot delay the move ack', async () => {
    pool.query
      .mockResolvedValueOnce({rows: []}) // the event insert
      .mockImplementationOnce(() => new Promise(() => {})); // upkeep blocked on a row lock

    await expect(
      addGameEvent('g1', {timestamp: Date.parse(TS), type: 'updateCell', params: {id: 'dfac-1'}})
    ).resolves.toBeUndefined();
    expect(playerWrites()).toHaveLength(1);
  });

  it('writes no player row for an event without a player (the create event)', async () => {
    await addGameEvent('g1', {user: '', timestamp: Date.parse(TS), type: 'create', params: {pid: 'p1'}});
    expect(playerWrites()).toHaveLength(0);
  });

  it('writes no player row when the event itself fails', async () => {
    pool.query.mockRejectedValueOnce(new Error('insert failed'));
    await expect(
      addGameEvent('g1', {timestamp: Date.parse(TS), type: 'updateCell', params: {id: 'dfac-1'}})
    ).rejects.toThrow('insert failed');
    expect(playerWrites()).toHaveLength(0);
  });
});

describe('saveGameSnapshot marks the game solved in game_players', () => {
  it('marks players solved after the snapshot is saved', async () => {
    await saveGameSnapshot('g1', 'p1', {users: {injected: {}}});
    expect(pool.query.mock.calls[0][0]).toContain('INSERT INTO game_snapshots');
    expect(pool.query.mock.calls[1][0]).toContain('UPDATE game_snapshots');
    expect(pool.query.mock.calls[2][0]).toContain('INSERT INTO game_players');
    expect(pool.query.mock.calls[2][1]).toEqual(['g1', 'p1']);
  });

  it('does not touch game_players when the snapshot save fails', async () => {
    pool.query.mockRejectedValueOnce(new Error('save failed'));
    await expect(saveGameSnapshot('g1', 'p1', {})).rejects.toThrow('save failed');
    expect(playerWrites()).toHaveLength(0);
  });
});

describe('game_players schema files', () => {
  const sqlDir = path.join(__dirname, '../../sql');
  const read = (f: string) => fs.readFileSync(path.join(sqlDir, f), 'utf8');

  it('create_fresh_db.sql creates the table', () => {
    expect(read('create_fresh_db.sql')).toContain('\\ir create_game_players.sql');
  });

  it('the primary key carries every column the readers need', () => {
    expect(read('create_game_players.sql')).toContain(
      'PRIMARY KEY (dfac_id, gid) INCLUDE (pid, solved, last_activity)'
    );
  });

  it('every backfill insert is an idempotent upsert', () => {
    const sql = read('backfill_game_players.sql');
    const inserts = sql.match(/INSERT INTO game_players/g) ?? [];
    const upserts = sql.match(/ON CONFLICT \(dfac_id, gid\) DO UPDATE/g) ?? [];
    expect(inserts.length).toBe(3);
    expect(upserts.length).toBe(inserts.length);
  });
});
