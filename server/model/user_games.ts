import {readPool} from './pool';
import {getDfacIdsForUser} from './user';
import {TTLCache} from './ttl_cache';

/**
 * A game_players row's solved state. saveGameSnapshot marks every player
 * solved, but best-effort, so a row whose write failed falls back to the
 * snapshot itself: a primary-key probe, made only for rows not already
 * marked solved (OR stops at the first true operand).
 */
export const GP_SOLVED_SQL = '(gp.solved OR EXISTS (SELECT 1 FROM game_snapshots gs WHERE gs.gid = gp.gid))';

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
 * Combines two data sources:
 *  1. game_players (every v2 game the dfac_id played; solved once the game
 *     has a snapshot, and kept after the archive job strips its events)
 *  2. firebase_history (legacy games migrated from Firebase)
 */
export async function getGuestPuzzleStatuses(dfacId: string): Promise<PuzzleStatusMap> {
  return guestPuzzleStatusCache.getOrFetch(dfacId, async () => {
    const result = await readPool.query(
      `SELECT pid, CASE WHEN bool_or(solved) THEN 'solved' ELSE 'started' END AS status
       FROM (
         -- An index-only scan of the player's game_players entries
         SELECT gp.pid, ${GP_SOLVED_SQL} AS solved
         FROM game_players gp
         WHERE gp.dfac_id = $1 AND gp.pid IS NOT NULL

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
 * Same sources as the guest path, across every dfac_id linked to the account.
 */
export async function getAuthenticatedPuzzleStatuses(userId: string): Promise<PuzzleStatusMap> {
  return authPuzzleStatusCache.getOrFetch(userId, async () => {
    const dfacIds = await getDfacIdsForUser(userId);
    if (dfacIds.length === 0) return {};

    // The game_dismissals NOT EXISTS filter is what makes a dismissed
    // in-progress game disappear from the homepage status overlay. Without
    // it, the puzzle keeps showing as "started" after the user dismissed
    // their only game for it — bool_or(solved=false) over the dismissed-but-
    // still-counted row → still 'started'. Solved games still count as
    // 'solved' even if dismissed, since the solve itself doesn't go away.
    const result = await readPool.query(
      `SELECT pid, CASE WHEN bool_or(solved) THEN 'solved' ELSE 'started' END AS status
       FROM (
         -- One index-only scan per linked dfac_id
         SELECT g.pid, g.solved
         FROM (
           SELECT gp.gid, gp.pid, ${GP_SOLVED_SQL} AS solved
           FROM game_players gp
           WHERE gp.dfac_id = ANY($1) AND gp.pid IS NOT NULL
         ) g
         WHERE g.solved
           OR NOT EXISTS (SELECT 1 FROM game_dismissals gd WHERE gd.gid = g.gid AND gd.user_id = $2)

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
    // Combines game_players (v2) with firebase_history (legacy).
    // Pass pid as integer for firebase_history comparison (pid column is integer).
    // If pid is non-numeric, pass null so the legacy branch returns no rows.
    const pidInt = Number.isFinite(Number(pid)) ? Number(pid) : null;
    const pidIntParam = options.userId ? '$4' : '$3';
    const result = await readPool.query(
      `WITH user_games AS (
         -- v2 games. game_players outlives the archive job, which strips a
         -- solved game's events; without that, the user's own solved game
         -- becomes "unfindable" and Play.js autocreates a fresh empty game on
         -- revisit (Maladroit's "puzzle revisits with empty grid" report).
         -- puzzle_solves stays as a second source for signed-in solvers.
         SELECT gid, MAX(last_activity) AS last_activity, true AS v2, bool_or(solved) AS solved
         FROM (
           SELECT gp.gid, gp.last_activity, ${GP_SOLVED_SQL} AS solved
           FROM game_players gp
           WHERE gp.dfac_id = ANY($1) AND gp.pid = $2
           ${
             options.userId
               ? 'UNION ALL SELECT gid, solved_time AS last_activity, true AS solved FROM puzzle_solves WHERE user_id = $3 AND pid = $2'
               : ''
           }
         ) v2_games
         ${options.userId ? 'WHERE NOT EXISTS (SELECT 1 FROM game_dismissals gd WHERE gd.gid = v2_games.gid AND gd.user_id = $3)' : ''}
         GROUP BY gid

         UNION ALL

         -- Legacy games from firebase_history, unless the same player also
         -- has the gid as a v2 game.
         SELECT fh.gid, to_timestamp(fh.activity_time / 1000) AS last_activity, false AS v2, fh.solved
         FROM firebase_history fh
         WHERE fh.dfac_id = ANY($1) AND fh.pid = ${pidIntParam}
           AND NOT EXISTS (
             SELECT 1 FROM game_players gp WHERE gp.gid = fh.gid AND gp.dfac_id = ANY($1)
           )
           ${options.userId ? 'AND NOT EXISTS (SELECT 1 FROM game_dismissals gd WHERE gd.gid = fh.gid AND gd.user_id = $3)' : ''}
       )
       SELECT gid, $2::text AS pid, solved, last_activity, v2
       FROM user_games
       ORDER BY last_activity DESC`,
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
