import {readPool} from './pool';
import {getDfacIdsForUser} from './user';
import {TTLCache} from './ttl_cache';

// The players of a solved game, as a jsonb array of dfac_ids: the keys of the
// snapshot's users map. The archive job deletes every non-create event of a
// solved game, and the create event carries no player id, so after the nightly
// run this is the only record of who played. Must match the expression of
// game_snapshots_players_idx exactly, or the planner can't use the index.
export const SNAPSHOT_PLAYERS_SQL = `jsonb_path_query_array(gs.snapshot->'users', 'strict $.keyvalue().key')`;

export type PuzzleStatusMap = {[pid: string]: 'solved' | 'started'};

export type UserGameItem = {
  gid: string;
  pid: string;
  solved: boolean;
  time: number;
  v2: boolean;
  percentComplete: number;
};

// ---- In-memory TTL caches ----
// Cache key format for userGamesForPuzzleCache: "pid:dfacId1,dfacId2:userId"
const guestPuzzleStatusCache = new TTLCache<PuzzleStatusMap>({ttlMs: 10 * 60_000, maxSize: 10_000});
const authPuzzleStatusCache = new TTLCache<PuzzleStatusMap>({ttlMs: 10 * 60_000, maxSize: 2_000});
const userGamesForPuzzleCache = new TTLCache<UserGameItem[]>({ttlMs: 3 * 60_000, maxSize: 5_000});

export function clearUserGamesCache(): void {
  guestPuzzleStatusCache.clear();
  authPuzzleStatusCache.clear();
  userGamesForPuzzleCache.clear();
}

/** Invalidate caches for a specific user/dfacId (e.g. after game creation or dismiss). */
export function invalidateUserGamesCacheForUser(dfacId: string): void {
  guestPuzzleStatusCache.delete(dfacId);
  // Cache key format: "pid:dfacId1,dfacId2:userId"
  // Match dfacId precisely within the comma-separated dfacIds segment
  userGamesForPuzzleCache.deleteWhere((key) => {
    const dfacSegment = key.split(':')[1];
    return dfacSegment !== undefined && dfacSegment.split(',').includes(dfacId);
  });
}

/** Invalidate caches for a specific user ID. */
export function invalidateUserGamesCacheForUserId(userId: string): void {
  userGamesForPuzzleCache.deleteWhere((key) => {
    const parts = key.split(':');
    const userSegment = parts[2];
    return userSegment === userId;
  });
}

/** Invalidate authenticated puzzle status cache for a specific user. */
export function invalidateAuthPuzzleStatusCache(userId: string): void {
  authPuzzleStatusCache.delete(userId);
}

/**
 * Get puzzle statuses (solved/started) for a guest user by dfac_id.
 * Returns a map of pid -> 'solved' | 'started'.
 *
 * Combines three data sources:
 *  1. game_events (v2 games tracked in PG)
 *  2. game_snapshots players (solved games the archive job has stripped)
 *  3. firebase_history (legacy games migrated from Firebase)
 */
export async function getGuestPuzzleStatuses(dfacId: string): Promise<PuzzleStatusMap> {
  return guestPuzzleStatusCache.getOrFetch(dfacId, async () => {
    const result = await readPool.query(
      `SELECT pid, CASE WHEN bool_or(solved) THEN 'solved' ELSE 'started' END AS status
       FROM (
         -- v2 games: find distinct gids for the user, then look up pid via
         -- a LATERAL subquery (limited to 1 row) instead of a full self-join
         SELECT
           COALESCE(ce.pid, gs.pid) AS pid,
           gs.gid IS NOT NULL AS solved
         FROM (
           SELECT DISTINCT gid FROM game_events
           WHERE uid = $1 OR (event_payload->'params'->>'id') = $1
         ) ug
         LEFT JOIN LATERAL (
           SELECT event_payload->'params'->>'pid' AS pid
           FROM game_events
           WHERE gid = ug.gid AND event_type = 'create'
           LIMIT 1
         ) ce ON true
         LEFT JOIN game_snapshots gs ON gs.gid = ug.gid
         WHERE COALESCE(ce.pid, gs.pid) IS NOT NULL

         UNION ALL

         -- Solved games whose events the archive job has already deleted.
         SELECT gs.pid, true AS solved
         FROM game_snapshots gs
         WHERE ${SNAPSHOT_PLAYERS_SQL} ? $1

         UNION ALL

         -- Legacy games from firebase_history
         SELECT fh.pid::text AS pid, fh.solved
         FROM firebase_history fh
         WHERE fh.dfac_id = $1
       ) combined
       GROUP BY pid`,
      [dfacId]
    );

    const statuses: PuzzleStatusMap = {};
    for (const row of result.rows as {pid: string; status: 'solved' | 'started'}[]) {
      statuses[row.pid] = row.status;
    }
    return statuses;
  });
}

/**
 * Get puzzle statuses (solved/started) for an authenticated user.
 * Falls back to game_snapshots (like the guest path) so puzzles completed
 * without a puzzle_solves record still show as solved.
 */
export async function getAuthenticatedPuzzleStatuses(userId: string): Promise<PuzzleStatusMap> {
  return authPuzzleStatusCache.getOrFetch(userId, async () => {
    const dfacIds = await getDfacIdsForUser(userId);
    if (dfacIds.length === 0) return {};

    // The game_dismissals NOT EXISTS filter is what makes a dismissed
    // in-progress game disappear from the homepage status overlay. Without
    // it, the puzzle keeps showing as "started" after the user dismissed
    // their only game for it — bool_or(solved=false) over the dismissed-but-
    // still-counted row → still 'started'. Snapshot games still count as
    // 'solved' even if dismissed, since the solve itself doesn't go away.
    const result = await readPool.query(
      `SELECT pid, CASE WHEN bool_or(solved) THEN 'solved' ELSE 'started' END AS status
       FROM (
         SELECT
           COALESCE(ce.pid, gs.pid) AS pid,
           gs.gid IS NOT NULL AS solved
         FROM (
           SELECT DISTINCT gid FROM game_events
           WHERE uid = ANY($1) OR (event_payload->'params'->>'id') = ANY($1)
         ) ug
         LEFT JOIN LATERAL (
           SELECT event_payload->'params'->>'pid' AS pid
           FROM game_events
           WHERE gid = ug.gid AND event_type = 'create'
           LIMIT 1
         ) ce ON true
         LEFT JOIN game_snapshots gs ON gs.gid = ug.gid
         WHERE COALESCE(ce.pid, gs.pid) IS NOT NULL
           AND (
             gs.gid IS NOT NULL
             OR NOT EXISTS (SELECT 1 FROM game_dismissals gd WHERE gd.gid = ug.gid AND gd.user_id = $2)
           )

         UNION ALL

         -- Solved games whose events the archive job has already deleted.
         -- Solved counts even when dismissed, as in the branch above.
         SELECT gs.pid, true AS solved
         FROM game_snapshots gs
         WHERE ${SNAPSHOT_PLAYERS_SQL} ?| $1

         UNION ALL

         -- Legacy firebase_history branch needs the same dismissal filter
         -- as the v2 branch above. getUserGamesForPuzzle already filters
         -- both, so dismissing a legacy in-progress game on Profile would
         -- otherwise leave the homepage overlay still showing it as
         -- started.
         SELECT fh.pid::text AS pid, fh.solved
         FROM firebase_history fh
         WHERE fh.dfac_id = ANY($1)
           AND (
             fh.solved
             OR NOT EXISTS (SELECT 1 FROM game_dismissals gd WHERE gd.gid = fh.gid AND gd.user_id = $2)
           )
       ) combined
       GROUP BY pid`,
      [dfacIds, userId]
    );

    const statuses: PuzzleStatusMap = {};
    for (const row of result.rows as {pid: string; status: 'solved' | 'started'}[]) {
      statuses[row.pid] = row.status;
    }
    return statuses;
  });
}

type UserGameRow = {
  gid: string;
  pid: string;
  solved: boolean;
  last_activity: Date | null;
  v2: boolean;
};

/**
 * Get a user's games for a specific puzzle.
 * Supports both authenticated users (userId lookup) and guests (raw dfacId).
 */
export async function getUserGamesForPuzzle(
  pid: string,
  options: {userId?: string; dfacId?: string}
): Promise<UserGameItem[]> {
  const dfacIds: string[] = [];

  if (options.userId) {
    const userDfacIds = await getDfacIdsForUser(options.userId);
    dfacIds.push(...userDfacIds);
  }

  if (options.dfacId && !dfacIds.includes(options.dfacId)) {
    dfacIds.push(options.dfacId);
  }

  if (dfacIds.length === 0) {
    return [];
  }

  const cacheKey = `${pid}:${dfacIds.sort().join(',')}:${options.userId || ''}`;

  return userGamesForPuzzleCache.getOrFetch(cacheKey, async () => {
    // Find games where the user participated AND the game is for the requested puzzle.
    // Combines game_events (v2) with firebase_history (legacy).
    // Pass pid as integer for firebase_history comparison (pid column is integer).
    // If pid is non-numeric, pass null so the legacy branch returns no rows.
    const pidInt = Number.isFinite(Number(pid)) ? Number(pid) : null;
    const pidIntParam = options.userId ? '$4' : '$3';
    const result = await readPool.query(
      `WITH user_games AS (
         -- v2 games from game_events. The inner UNION ALL also pulls in
         -- gids from puzzle_solves for authenticated users so we still find
         -- solved games after the archival job has deleted their
         -- updateCell/check/reveal events. The create event's uid and
         -- params.id don't carry a player identity, so without the
         -- puzzle_solves branch the user's own solved game becomes
         -- "unfindable" post-archival and Play.js autocreates a fresh
         -- empty game on revisit (Maladroit's "puzzle revisits with empty
         -- grid" report).
         SELECT gid, MAX(ts) AS last_activity, true AS v2, false AS fh_solved
         FROM (
           SELECT gid, ts FROM game_events WHERE uid = ANY($1)
           UNION ALL
           SELECT gid, ts FROM game_events WHERE (event_payload->'params'->>'id') = ANY($1)
           -- Archived solved games, for guests too: puzzle_solves below only
           -- knows signed-in solvers. gs.pid narrows this to one puzzle's
           -- snapshots before the players check.
           UNION ALL
           SELECT gs.gid, gs.created_at AS ts FROM game_snapshots gs
           WHERE gs.pid = $2 AND ${SNAPSHOT_PLAYERS_SQL} ?| $1
           ${
             options.userId
               ? 'UNION ALL SELECT gid, solved_time AS ts FROM puzzle_solves WHERE user_id = $3 AND pid = $2'
               : ''
           }
         ) all_events
         ${options.userId ? 'WHERE NOT EXISTS (SELECT 1 FROM game_dismissals gd WHERE gd.gid = all_events.gid AND gd.user_id = $3)' : ''}
         GROUP BY gid

         UNION ALL

         -- Legacy games from firebase_history
         SELECT fh.gid, to_timestamp(fh.activity_time / 1000) AS last_activity, false AS v2, fh.solved AS fh_solved
         FROM firebase_history fh
         WHERE fh.dfac_id = ANY($1) AND fh.pid = ${pidIntParam}
           -- Split into two NOT EXISTS instead of one with an OR. A correlated
           -- NOT EXISTS whose predicate ORs two different columns can't use a
           -- single index, so Postgres re-scans game_events per firebase_history
           -- row — pathological for users with large legacy histories (the
           -- statement_timeout offenders, NODE-EXPRESS-E). De Morgan makes these
           -- equivalent: NOT EXISTS(A OR B) == NOT EXISTS(A) AND NOT EXISTS(B),
           -- and each anti-join can now use its own index (uid / params->id).
           AND NOT EXISTS (
             SELECT 1 FROM game_events ge WHERE ge.gid = fh.gid AND ge.uid = ANY($1)
           )
           AND NOT EXISTS (
             SELECT 1 FROM game_events ge WHERE ge.gid = fh.gid AND (ge.event_payload->'params'->>'id') = ANY($1)
           )
           ${options.userId ? 'AND NOT EXISTS (SELECT 1 FROM game_dismissals gd WHERE gd.gid = fh.gid AND gd.user_id = $3)' : ''}
       )
       SELECT
         ug.gid,
         COALESCE(ce.event_payload->'params'->>'pid', gs.pid, fh.pid::text) AS pid,
         CASE WHEN gs.gid IS NOT NULL OR ug.fh_solved THEN true ELSE false END AS solved,
         ug.last_activity,
         ug.v2
       FROM user_games ug
       LEFT JOIN game_events ce ON ce.gid = ug.gid AND ce.event_type = 'create'
       LEFT JOIN game_snapshots gs ON gs.gid = ug.gid
       LEFT JOIN LATERAL (
         SELECT pid FROM firebase_history WHERE gid = ug.gid AND dfac_id = ANY($1) LIMIT 1
       ) fh ON true
       WHERE COALESCE(ce.event_payload->'params'->>'pid', gs.pid, fh.pid::text) = $2
       ORDER BY ug.last_activity DESC`,
      options.userId ? [dfacIds, pid, options.userId, pidInt] : [dfacIds, pid, pidInt]
    );

    const rows: UserGameRow[] = result.rows;

    return rows.map((r) => ({
      gid: r.gid,
      pid: r.pid,
      solved: r.solved,
      time: r.last_activity ? new Date(r.last_activity).getTime() : 0,
      v2: r.v2,
      percentComplete: r.solved ? 100 : 0,
    }));
  });
}
