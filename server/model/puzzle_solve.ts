import {pool, readPool} from './pool';
import {dayOfWeekExtract} from './sql_helpers';
import {TTLCache} from './ttl_cache';
import {getPuzzleSizeBucketSql, PUZZLE_SIZE_BUCKET_ORDER} from './puzzle';

// ---- In-memory TTL cache for in-progress games ----
const inProgressGamesCache = new TTLCache<InProgressGameItem[]>({ttlMs: 5 * 60_000, maxSize: 2_000});

export function clearInProgressGamesCache(): void {
  inProgressGamesCache.clear();
}

export function invalidateInProgressCacheForUser(userId: string): void {
  inProgressGamesCache.delete(userId);
}

// ---- In-memory TTL cache for a user's solved-pid set ----
// Drives the homepage/search Complete badge overlay. Changes infrequently
// (only on recordSolve + link-identity backfill), so caching is safe.
const solvedPidsCache = new TTLCache<string[]>({ttlMs: 10 * 60_000, maxSize: 2_000});

export function clearSolvedPidsCache(): void {
  solvedPidsCache.clear();
}

export function invalidateSolvedPidsCacheForUser(userId: string): void {
  solvedPidsCache.delete(userId);
}

export type UserSolveHistoryItem = {
  pid: string;
  gid: string;
  title: string;
  originalTitle?: string;
  author?: string;
  originalAuthor?: string;
  size: string;
  dow: string | null;
  time: number;
  solvedAt: string;
  playerCount: number;
  coSolvers: {userId: string; displayName: string}[];
  anonCount: number;
};

export type SizeStats = {
  size: string;
  count: number;
  avgTime: number | null;
};

export type DayOfWeekStats = {
  day: string;
  count: number;
  avgTime: number;
};

/**
 * Distinct pids the user has at least one puzzle_solves row for.
 *
 * Used by the homepage/search puzzle list to overlay the Complete badge.
 * Replaces overlaying from `history` (which has a row cap and was silently
 * dropping the badge for users with many solves).
 */
export async function getSolvedPidsForUser(userId: string): Promise<string[]> {
  return solvedPidsCache.getOrFetch(userId, async () => {
    const result = await readPool.query<{pid: string}>(
      `SELECT DISTINCT pid FROM puzzle_solves WHERE user_id = $1`,
      [userId]
    );
    return result.rows.map((r) => r.pid);
  });
}

export async function getUserSolveStats(userId: string): Promise<{
  totalSolved: number;
  totalSolvedSolo: number;
  totalSolvedCoop: number;
  bySize: SizeStats[];
  byDay: DayOfWeekStats[];
  bySizeSolo: SizeStats[];
  bySizeCoop: SizeStats[];
  byDaySolo: DayOfWeekStats[];
  byDayCoop: DayOfWeekStats[];
  history: UserSolveHistoryItem[];
}> {
  const puzzleSizeBucketSql = getPuzzleSizeBucketSql('p');

  // Run size+day stats query and history query in parallel.
  // Both use lightweight JSONB extraction (no full content fetch).
  const [combinedStatsResult, historyResult] = await Promise.all([
    // Combined size + day stats split by solve mode (solo/coop/all) in a single scan.
    // mode_solves: best time per puzzle per mode; all_solves: best time per puzzle overall.
    readPool.query(
      `WITH mode_solves AS (
        SELECT DISTINCT ON (ps.pid, CASE WHEN COALESCE(ps.player_count, 1) = 1 THEN 'solo' ELSE 'coop' END)
          ps.pid,
          ps.time_taken_to_solve AS best_time,
          CASE WHEN COALESCE(ps.player_count, 1) = 1 THEN 'solo' ELSE 'coop' END AS solve_mode,
          ${puzzleSizeBucketSql} AS size,
          ${dayOfWeekExtract('p')} AS dow
        FROM puzzle_solves ps
        JOIN puzzles p ON ps.pid = p.pid
        WHERE ps.user_id = $1
        ORDER BY ps.pid, CASE WHEN COALESCE(ps.player_count, 1) = 1 THEN 'solo' ELSE 'coop' END, ps.time_taken_to_solve ASC
      ),
      all_solves AS (
        SELECT DISTINCT ON (pid) pid, best_time, size, dow
        FROM mode_solves ORDER BY pid, best_time ASC
      )
      SELECT 'size' AS stat_type, solve_mode, size AS key, COUNT(*)::int AS count, ROUND(AVG(best_time))::int AS avg_time
      FROM mode_solves GROUP BY solve_mode, size
      UNION ALL
      SELECT 'size', 'all', size, COUNT(*)::int, ROUND(AVG(best_time))::int
      FROM all_solves GROUP BY size
      UNION ALL
      SELECT 'day', solve_mode, dow, COUNT(*)::int, ROUND(AVG(best_time))::int
      FROM mode_solves WHERE dow IS NOT NULL GROUP BY solve_mode, dow
      UNION ALL
      SELECT 'day', 'all', dow, COUNT(*)::int, ROUND(AVG(best_time))::int
      FROM all_solves WHERE dow IS NOT NULL GROUP BY dow`,
      [userId]
    ),
    // Solve history — extracts needed JSONB fields. Limit is intentionally
    // generous (rather than just "recent N"): the frontend uses this list
    // to overlay 'solved' status on the puzzle list, so a low cap silently
    // drops Complete flags for heavy users. Proper fix is a separate
    // lightweight solvedPids endpoint; this LIMIT is the interim.
    readPool.query(
      `SELECT
         ps.pid, ps.gid, ps.time_taken_to_solve, ps.solved_time, ps.player_count,
         COALESCE(p.title_override, p.title_raw) AS title,
         CASE WHEN p.title_override IS NOT NULL THEN p.title_raw END AS original_title,
         COALESCE(p.author_override, p.author_raw) AS author,
         CASE WHEN p.author_override IS NOT NULL THEN p.author_raw END AS original_author,
         GREATEST(p.grid_rows, p.grid_cols)::text
           || 'x' ||
         LEAST(p.grid_rows, p.grid_cols)::text
           AS size,
         ${dayOfWeekExtract('p')} AS dow
       FROM puzzle_solves ps
       JOIN puzzles p ON ps.pid = p.pid
       WHERE ps.user_id = $1
       ORDER BY ps.solved_time DESC
       LIMIT 5000`,
      [userId]
    ),
  ]);

  // Parse combined stats result into per-mode buckets
  const statsByMode: Record<string, {bySize: SizeStats[]; byDay: DayOfWeekStats[]; total: number}> = {
    all: {bySize: [], byDay: [], total: 0},
    solo: {bySize: [], byDay: [], total: 0},
    coop: {bySize: [], byDay: [], total: 0},
  };
  for (const r of combinedStatsResult.rows) {
    const bucket = statsByMode[r.solve_mode] || statsByMode.all;
    if (r.stat_type === 'size') {
      bucket.bySize.push({
        size: r.key,
        count: r.count,
        avgTime: r.avg_time === null ? null : Number(r.avg_time),
      });
      bucket.total += r.count;
    } else {
      bucket.byDay.push({day: r.key, count: r.count, avgTime: r.avg_time});
    }
  }

  for (const mode of Object.values(statsByMode)) {
    const bySizeMap = new Map(mode.bySize.map((stat) => [stat.size, stat]));
    mode.bySize = PUZZLE_SIZE_BUCKET_ORDER.map(
      (size) => bySizeMap.get(size) || {size, count: 0, avgTime: null}
    );
  }

  // For collaborative solves, batch co-solver + count into a single query
  const collabGids = historyResult.rows.filter((r: any) => r.player_count > 1).map((r: any) => r.gid);

  const coSolverMap: Map<string, {userId: string; displayName: string}[]> = new Map();
  const solverCountMap: Map<string, number> = new Map();

  if (collabGids.length > 0) {
    // Single query for both co-solvers and solver counts
    const coSolverResult = await readPool.query(
      `SELECT ps.gid, ps.user_id, u.display_name,
              COUNT(*) OVER (PARTITION BY ps.gid) AS solver_count
       FROM puzzle_solves ps
       JOIN users u ON ps.user_id = u.id
       WHERE ps.gid = ANY($1) AND ps.user_id IS NOT NULL`,
      [collabGids]
    );
    for (const row of coSolverResult.rows) {
      solverCountMap.set(row.gid, Number(row.solver_count));
      if (row.user_id !== userId) {
        const list = coSolverMap.get(row.gid) || [];
        list.push({userId: row.user_id, displayName: row.display_name});
        coSolverMap.set(row.gid, list);
      }
    }
  }

  const history: UserSolveHistoryItem[] = historyResult.rows.map((r: any) => {
    const pc = r.player_count || 1;
    const authenticatedCount = solverCountMap.get(r.gid) || 1;
    return {
      pid: r.pid,
      gid: r.gid,
      title: r.title || 'Untitled',
      originalTitle: r.original_title || undefined,
      author: r.author || undefined,
      originalAuthor: r.original_author || undefined,
      size: r.size,
      dow: r.dow || null,
      time: Number(r.time_taken_to_solve),
      solvedAt: r.solved_time ? r.solved_time.toISOString() : '',
      playerCount: pc,
      coSolvers: coSolverMap.get(r.gid) || [],
      anonCount: Math.max(0, pc - authenticatedCount),
    };
  });

  return {
    totalSolved: statsByMode.all.total,
    totalSolvedSolo: statsByMode.solo.total,
    totalSolvedCoop: statsByMode.coop.total,
    bySize: statsByMode.all.bySize,
    byDay: statsByMode.all.byDay,
    bySizeSolo: statsByMode.solo.bySize,
    bySizeCoop: statsByMode.coop.bySize,
    byDaySolo: statsByMode.solo.byDay,
    byDayCoop: statsByMode.coop.byDay,
    history,
  };
}

export type InProgressGameItem = {
  gid: string;
  pid: string;
  title: string;
  originalTitle?: string;
  author?: string;
  originalAuthor?: string;
  size: string;
  lastActivity: string;
  percentComplete: number;
};

// ---- In-progress games query ----
//
// Two interchangeable ways to build `candidate_games` (one row per gid the
// user took part in, with their latest activity), followed by a shared tail.
// Both return the same rows; they differ only in how much they read.

/**
 * Indexes the fast candidate query depends on
 * (server/sql/alter_game_events_add_in_progress_indexes.sql). Without the
 * first one, each step of the skip scan below degrades into a scan of the
 * user's whole history — far worse than the legacy query — so the fast path
 * is only taken once both are confirmed valid.
 */
const IN_PROGRESS_INDEXES = ['game_events_uid_gid_ts_idx', 'game_events_payload_id_mismatch_idx'];
const IN_PROGRESS_INDEX_RECHECK_MS = 5 * 60_000;

let inProgressIndexesReady = false;
let inProgressIndexesNextCheck = 0;

/** Test hook: forget the cached result of the index probe. */
export function resetInProgressIndexCheck(): void {
  inProgressIndexesReady = false;
  inProgressIndexesNextCheck = 0;
}

/**
 * True once both indexes exist and are valid. A positive answer is cached for
 * the life of the process; a negative one is re-probed every few minutes, so a
 * server that started before the migration picks the indexes up on its own. A
 * failed probe counts as "not ready": the legacy query is always correct.
 */
async function hasInProgressIndexes(): Promise<boolean> {
  if (inProgressIndexesReady) return true;
  if (Date.now() < inProgressIndexesNextCheck) return false;
  inProgressIndexesNextCheck = Date.now() + IN_PROGRESS_INDEX_RECHECK_MS;
  try {
    const result = await readPool.query(
      `SELECT count(*)::int AS ready
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY($1) AND i.indisvalid AND i.indisready`,
      [IN_PROGRESS_INDEXES]
    );
    inProgressIndexesReady = result.rows[0]?.ready === IN_PROGRESS_INDEXES.length;
  } catch {
    inProgressIndexesReady = false;
  }
  return inProgressIndexesReady;
}

/**
 * Legacy candidates: reads every event the user ever wrote, twice (once by
 * uid, once by params.id), to keep MAX(ts) per gid. Every keystroke is an
 * event, so that is tens of thousands of heap rows for a regular player.
 */
const LEGACY_CANDIDATES_SQL = `WITH candidate_games AS (
         SELECT gid, MAX(ts) AS last_activity
         FROM (
           SELECT gid, ts FROM game_events WHERE uid = ANY($1)
           UNION ALL
           SELECT gid, ts FROM game_events WHERE (event_payload->'params'->>'id') = ANY($1)
           UNION ALL
           -- Legacy unsolved games from firebase_history not already in game_events
           SELECT fh.gid, to_timestamp(fh.activity_time / 1000) AS ts
           FROM firebase_history fh
           WHERE fh.dfac_id = ANY($1) AND fh.solved = false
             AND NOT EXISTS (
               SELECT 1 FROM game_events ge WHERE ge.gid = fh.gid AND (ge.uid = ANY($1) OR (ge.event_payload->'params'->>'id') = ANY($1))
             )
         ) all_events
         GROUP BY gid
       )`;

/**
 * Indexed candidates: the same set, read in O(games) instead of O(events).
 *
 * - uid_walk is a skip scan over game_events_uid_gid_ts_idx
 *   (uid, gid, ts DESC NULLS LAST). For each dfac_id it reads the first index
 *   entry — the lowest gid and, within it, the latest ts — then jumps straight
 *   to the next gid. One index probe per game, and what it reads for each game
 *   is exactly MAX(ts) of that user's events in it (NULLS LAST makes a NULL ts
 *   lose to any real one, as MAX does). The one row it cannot reach is an
 *   event with a NULL gid, which the app never writes (SocketManager rejects a
 *   non-string gid) and which could never be listed anyway: it has no create
 *   event, so the pid filter drops it. The legacy query still let it occupy
 *   one of the 20 slots first.
 * - The params.id branch only has to add rows the uid walk cannot see: those
 *   whose uid differs from params.id. addGameEvent writes uid = params.id, so
 *   that is only old rows written before uid was populated, and
 *   game_events_payload_id_mismatch_idx (partial, on exactly this predicate)
 *   holds just those. A row with uid = params.id matching $1 is already
 *   covered by the walk, so the extra predicate does not change the result.
 * - The firebase_history branch asked game_events, per legacy row, whether
 *   the user has an event in that gid. ge_games is precisely the set of gids
 *   where they do, so it anti-joins against that instead.
 */
const INDEXED_CANDIDATES_SQL = `WITH RECURSIVE uid_walk AS (
         SELECT d.dfac_id, f.gid, f.ts
         FROM unnest($1::text[]) AS d(dfac_id)
         CROSS JOIN LATERAL (
           SELECT gid, ts FROM game_events
           WHERE uid = d.dfac_id
           ORDER BY gid, ts DESC NULLS LAST
           LIMIT 1
         ) f
         UNION ALL
         SELECT w.dfac_id, n.gid, n.ts
         FROM uid_walk w
         CROSS JOIN LATERAL (
           SELECT gid, ts FROM game_events
           WHERE uid = w.dfac_id AND gid > w.gid
           ORDER BY gid, ts DESC NULLS LAST
           LIMIT 1
         ) n
       ),
       ge_games AS (
         SELECT gid, MAX(ts) AS last_ts
         FROM (
           SELECT gid, ts FROM uid_walk
           UNION ALL
           SELECT gid, ts FROM game_events
           WHERE (event_payload->'params'->>'id') = ANY($1)
             AND uid IS DISTINCT FROM (event_payload->'params'->>'id')
         ) user_events
         GROUP BY gid
       ),
       candidate_games AS (
         SELECT gid, MAX(ts) AS last_activity
         FROM (
           SELECT gid, last_ts AS ts FROM ge_games
           UNION ALL
           -- Legacy unsolved games from firebase_history not already in game_events
           SELECT fh.gid, to_timestamp(fh.activity_time / 1000) AS ts
           FROM firebase_history fh
           WHERE fh.dfac_id = ANY($1) AND fh.solved = false
             AND NOT EXISTS (SELECT 1 FROM ge_games g WHERE g.gid = fh.gid)
         ) all_games
         GROUP BY gid
       )`;

// - Exclude solved games via NOT EXISTS on game_snapshots (PK lookup)
// - Exclude user-dismissed games via NOT EXISTS on game_dismissals
// - Join create event for pid, join puzzles for title and size
const IN_PROGRESS_TAIL_SQL = `,
       user_games AS (
         -- Filter AFTER collapsing to one row per gid. Both predicates depend
         -- only on gid, so a game either passes for all its events or none —
         -- but applied inside candidate_games they ran once per event row, and
         -- a heavy user has tens of thousands of those (every keystroke is an
         -- event). Grouping first turns O(events) index probes into O(games).
         SELECT gid, last_activity
         FROM candidate_games cg
         WHERE NOT EXISTS (
           SELECT 1 FROM game_snapshots gs WHERE gs.gid = cg.gid
         )
         AND NOT EXISTS (
           SELECT 1 FROM game_dismissals gd WHERE gd.gid = cg.gid AND gd.user_id = $2
         )
         ORDER BY last_activity DESC
         LIMIT 20
       )
       SELECT
         ug.gid,
         COALESCE(ce.event_payload->'params'->>'pid', fh.pid::text) AS pid,
         COALESCE(p.title_override, p.title_raw, p2.title_override, p2.title_raw, 'Untitled') AS title,
         CASE WHEN COALESCE(p.title_override, p2.title_override) IS NOT NULL THEN COALESCE(p.title_raw, p2.title_raw) END AS original_title,
         COALESCE(p.author_override, p.author_raw, p2.author_override, p2.author_raw) AS author,
         CASE WHEN COALESCE(p.author_override, p2.author_override) IS NOT NULL THEN COALESCE(p.author_raw, p2.author_raw) END AS original_author,
         COALESCE(
           GREATEST(p.grid_rows, p.grid_cols)::text
             || 'x' ||
           LEAST(p.grid_rows, p.grid_cols)::text,
           GREATEST(p2.grid_rows, p2.grid_cols)::text
             || 'x' ||
           LEAST(p2.grid_rows, p2.grid_cols)::text
         ) AS size,
         ug.last_activity
       FROM user_games ug
       LEFT JOIN game_events ce ON ce.gid = ug.gid AND ce.event_type = 'create'
       LEFT JOIN puzzles p ON p.pid = (ce.event_payload->'params'->>'pid')
       LEFT JOIN firebase_history fh ON fh.gid = ug.gid AND fh.dfac_id = ANY($1)
       LEFT JOIN puzzles p2 ON p2.pid = fh.pid::text
       WHERE COALESCE(ce.event_payload->'params'->>'pid', fh.pid::text) IS NOT NULL
       ORDER BY ug.last_activity DESC`;

export async function getInProgressGames(userId: string): Promise<InProgressGameItem[]> {
  return inProgressGamesCache.getOrFetch(userId, async () => {
    // Look up the user's legacy dfac_id(s)
    const idResult = await readPool.query('SELECT dfac_id FROM user_identity_map WHERE user_id = $1', [
      userId,
    ]);
    const dfacIds = idResult.rows.map((r: {dfac_id: string}) => r.dfac_id);

    if (dfacIds.length === 0) {
      return [];
    }

    const candidatesSql = (await hasInProgressIndexes()) ? INDEXED_CANDIDATES_SQL : LEGACY_CANDIDATES_SQL;
    const result = await readPool.query(candidatesSql + IN_PROGRESS_TAIL_SQL, [dfacIds, userId]);

    return result.rows.map((r: any) => ({
      gid: r.gid,
      pid: r.pid,
      title: r.title || 'Untitled',
      originalTitle: r.original_title || undefined,
      author: r.author || undefined,
      originalAuthor: r.original_author || undefined,
      size: r.size,
      lastActivity: r.last_activity ? r.last_activity.toISOString() : '',
      percentComplete: 0,
    }));
  });
}

/**
 * Statement timeout for the backfill. It scans every game_events row the
 * dfac_id ever wrote, which for a long-time player runs past the main pool's
 * 30s limit (Sentry NODE-EXPRESS-Q). It runs on readPool so a slow backfill
 * can only hold a heavy-read connection, never one the gameplay write path
 * needs. The link-identity route throttles it to once per user and dfac_id
 * a day, which is what makes the longer timeout affordable.
 */
export const BACKFILL_STATEMENT_TIMEOUT_MS = 60000;

export async function backfillSolvesForDfacId(userId: string, dfacId: string): Promise<number> {
  const client = await readPool.connect();
  try {
    await client.query('BEGIN');
    // SET LOCAL takes no bind parameters; the value is a module constant.
    await client.query(`SET LOCAL statement_timeout = ${BACKFILL_STATEMENT_TIMEOUT_MS}`);
    // Find anonymous puzzle_solves for games where this dfac_id participated
    const result = await client.query(
      `INSERT INTO puzzle_solves (pid, gid, solved_time, time_taken_to_solve, user_id, player_count)
       SELECT ps.pid, ps.gid, ps.solved_time, ps.time_taken_to_solve, $1, ps.player_count
       FROM puzzle_solves ps
       WHERE ps.user_id IS NULL
         AND ps.gid IN (
           SELECT gid FROM game_events WHERE uid = $2
           UNION
           SELECT gid FROM game_events WHERE event_payload->'params'->>'id' = $2
         )
       ON CONFLICT DO NOTHING`,
      [userId, dfacId]
    );
    await client.query('COMMIT');
    return result.rowCount || 0;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export type SolvedPuzzleType = {
  pid: string;
  gid: string;
  solved_time: Date;
  time_taken_to_solve: number;
  revealed_squares_count: number;
  checked_squares_count: number;
  title: string;
  size: string;
};

export async function getPuzzleSolves(gids: string[]): Promise<SolvedPuzzleType[]> {
  if (gids.length === 0) return [];

  // Two separate queries instead of a cartesian JOIN:
  // 1. Get solve records with lightweight puzzle metadata (no full content)
  // 2. Get aggregated check/reveal counts per game

  const [{rows: solveRows}, {rows: eventRows}] = await Promise.all([
    pool.query(
      `SELECT
        ps.pid, ps.gid, ps.solved_time, ps.time_taken_to_solve,
        COALESCE(p.title_override, p.title_raw) AS title,
        p.grid_rows AS grid_rows,
        p.grid_cols AS grid_cols
      FROM puzzle_solves ps
      JOIN puzzles p ON ps.pid = p.pid
      WHERE ps.gid = ANY($1)
      ORDER BY ps.solved_time DESC`,
      [gids]
    ),
    pool.query(
      `SELECT gid, event_type, event_payload->'params'->'scope' AS scope
      FROM game_events
      WHERE gid = ANY($1) AND event_type IN ('check', 'reveal')`,
      [gids]
    ),
  ]);

  // Build reveal/check sets per puzzle
  const revealedSquareByGid = new Map<string, Set<string>>();
  const checkedSquareByGid = new Map<string, Set<string>>();
  for (const row of eventRows) {
    const cells: string[] = (row.scope || []).map((c: {r: number; c: number}) => JSON.stringify(c));
    if (row.event_type === 'reveal') {
      const set = revealedSquareByGid.get(row.gid) || new Set();
      cells.forEach(set.add, set);
      revealedSquareByGid.set(row.gid, set);
    } else if (row.event_type === 'check') {
      const set = checkedSquareByGid.get(row.gid) || new Set();
      cells.forEach(set.add, set);
      checkedSquareByGid.set(row.gid, set);
    }
  }

  // Deduplicate by pid (keep first seen)
  const seen = new Set<string>();
  const puzzleSolves: SolvedPuzzleType[] = [];
  for (const row of solveRows) {
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    puzzleSolves.push({
      pid: row.pid,
      gid: row.gid,
      title: row.title || 'Untitled',
      size: `${row.grid_rows || 0}x${row.grid_cols || 0}`,
      solved_time: new Date(row.solved_time),
      time_taken_to_solve: Number(row.time_taken_to_solve),
      revealed_squares_count: (revealedSquareByGid.get(row.gid) || new Set()).size,
      checked_squares_count: (checkedSquareByGid.get(row.gid) || new Set()).size,
    });
  }

  return puzzleSolves;
}
