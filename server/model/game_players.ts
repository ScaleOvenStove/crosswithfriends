import * as Sentry from '@sentry/node';
import {pool} from './pool';

/**
 * Upkeep of game_players: one row per (dfac_id, gid). See
 * server/sql/create_game_players.sql for what the table is for.
 *
 * Both writers here are best-effort. Each runs after the write it follows
 * (the event, the snapshot) has succeeded, and a failure is reported, not
 * thrown: losing a player's move or a solved grid over an index row would be
 * the wrong trade. A row missed this way is restored by re-running
 * server/sql/backfill_game_players.sql, which is idempotent.
 */

/**
 * How often one process rewrites the same player's row while they keep
 * playing. The first event of a player in a game always writes; after that,
 * last_activity is refreshed at most this often, so it can lag the player's
 * real last move by up to this long. That is enough for ordering a player's
 * game lists, and it keeps the cost to one small write per active player per
 * game every few minutes instead of one per keystroke.
 */
export const PLAYER_ROW_REFRESH_MS = 5 * 60_000;

// Bounded so a long-lived process can't grow it without limit. Clearing it
// only costs a few redundant upserts, which ON CONFLICT absorbs.
const PLAYER_ROW_SEEN_MAX = 50_000;

// game_events.uid is whatever the client sent as params.id. Only a plain,
// reasonably sized string becomes a row: the readers look rows up by the
// dfac_ids user_identity_map links to an account, and nothing else matches.
const MAX_DFAC_ID_LENGTH = 128;

const playerRowWrittenAt = new Map<string, number>();

/** Test hook: forget which rows this process has written. */
export function resetGamePlayerThrottle(): void {
  playerRowWrittenAt.clear();
}

/**
 * Record that dfacId took part in gid, as of ts (the event's ISO timestamp,
 * the same value written to game_events.ts).
 *
 * A new row takes the game's pid from its create event, or from its snapshot
 * when the create event is gone, and starts solved if the game already has a
 * snapshot (someone joining a game after it was solved). An existing row
 * moves last_activity forward, and turns solved if the game has a snapshot by
 * now: saveGameSnapshot normally sets it, but only best-effort, so this lets
 * later activity repair a write that failed. It never turns solved back off.
 */
export async function recordGamePlayer(gid: string, dfacId: unknown, ts: string): Promise<void> {
  if (typeof dfacId !== 'string' || dfacId.length === 0 || dfacId.length > MAX_DFAC_ID_LENGTH) return;

  const key = `${gid}\u0000${dfacId}`;
  const now = Date.now();
  const last = playerRowWrittenAt.get(key);
  if (last !== undefined && now - last < PLAYER_ROW_REFRESH_MS) return;
  if (playerRowWrittenAt.size >= PLAYER_ROW_SEEN_MAX) playerRowWrittenAt.clear();
  playerRowWrittenAt.set(key, now);

  try {
    await pool.query(
      `INSERT INTO game_players (dfac_id, gid, pid, solved, last_activity)
       VALUES (
         $1,
         $2,
         COALESCE(
           (SELECT event_payload->'params'->>'pid' FROM game_events
            WHERE gid = $2 AND event_type = 'create' ORDER BY ts ASC LIMIT 1),
           (SELECT pid FROM game_snapshots WHERE gid = $2)
         ),
         EXISTS (SELECT 1 FROM game_snapshots WHERE gid = $2),
         $3
       )
       ON CONFLICT (dfac_id, gid) DO UPDATE SET
         last_activity = GREATEST(game_players.last_activity, EXCLUDED.last_activity),
         pid = COALESCE(game_players.pid, EXCLUDED.pid),
         solved = game_players.solved OR EXCLUDED.solved`,
      [dfacId, gid, ts]
    );
  } catch (err) {
    // Let the next event retry instead of waiting out the refresh window.
    playerRowWrittenAt.delete(key);
    Sentry.captureException(err, {level: 'warning', extra: {gid, note: 'game_players upkeep (event)'}});
  }
}

/**
 * Mark every player of gid solved. Called once the game's snapshot is saved,
 * which is what "solved" has always meant to the status queries.
 *
 * The players are taken from the game's events, which the server stamped,
 * not from the snapshot's users map, which the solving client sent: a
 * client could put any dfac_id in that map. The events are all still there
 * at solve time; the archive job only strips games that already have a
 * snapshot, and by then their rows exist.
 */
export async function markGamePlayersSolved(gid: string, pid: string): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO game_players (dfac_id, gid, pid, solved, last_activity)
       SELECT player, $1, $2, true, MAX(ts)
       FROM (
         SELECT uid AS player, ts FROM game_events WHERE gid = $1
         UNION ALL
         -- Old events carry the player only in params.id (written before uid
         -- was populated). The backfill gives those players rows too, so the
         -- solve has to reach them.
         SELECT event_payload->'params'->>'id', ts FROM game_events
         WHERE gid = $1 AND uid IS DISTINCT FROM (event_payload->'params'->>'id')
       ) players
       WHERE player IS NOT NULL AND player <> '' AND length(player) <= ${MAX_DFAC_ID_LENGTH}
         AND ts IS NOT NULL
       GROUP BY player
       ON CONFLICT (dfac_id, gid) DO UPDATE SET
         solved = true,
         pid = COALESCE(game_players.pid, EXCLUDED.pid)`,
      [gid, pid]
    );
  } catch (err) {
    Sentry.captureException(err, {level: 'warning', extra: {gid, pid, note: 'game_players upkeep (solve)'}});
  }
}
