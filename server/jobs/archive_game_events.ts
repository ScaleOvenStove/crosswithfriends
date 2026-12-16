/**
 * Automated archival/cleanup of game_events.
 *
 * Four categories of cleanup:
 *   1. Solved games with snapshots (replay_retained=false) — delete non-create events
 *   2. Abandoned games (no snapshot, no solve, inactive for N days) — delete all events
 *   3. (Optional) Expire replay_retained flag after N days
 *   4. (Optional) Slim solved games' create events down to pid + creator
 *
 * All discovery queries are keyset-paginated (bounded windows over an indexed
 * key) and deletes are batched by gid, so no single statement scans the whole
 * table or can approach the statement timeout. Deletes happen as each page is
 * discovered, so progress is durable even if a run is interrupted.
 *
 * Usage:
 *   # Via dotenv-cli (recommended):
 *   dotenv -e server/.env.local -- npx ts-node -P server/tsconfig.json server/jobs/archive_game_events.ts
 *
 *   # Dry run:
 *   DRY_RUN=1 dotenv -e server/.env.local -- npx ts-node -P server/tsconfig.json server/jobs/archive_game_events.ts
 *
 * Environment variables:
 *   DRY_RUN            - Set to "1" for read-only mode (default: 0)
 *   ABANDON_DAYS       - Inactivity threshold for abandoned games in days (default: 90)
 *   ABANDON_MAX_EVENTS - Abandoned-game events deleted per run (default: 1000000)
 *   EXPIRE_REPLAY_DAYS - Auto-expire replay_retained after N days, 0 = disabled (default: 0)
 *   DELETE_BATCH_SIZE  - Gids per DELETE statement (default: 50)
 *   THROTTLE_MS        - Pause after each DELETE and discovery page, in ms (default: 250)
 *   SLIM_CREATE_EVENTS - Category 4: "dry" to report only, "1" to rewrite (default: off).
 *                        Enable only once the backend that reads slim create events is live.
 *   SLIM_MAX_GAMES     - Category 4: create events slimmed per run (default: 25000)
 *
 * Schedule this off-peak: it runs against the live gameplay database.
 */

import pg from 'pg';

const pool = new pg.Pool({
  host: process.env.PGHOST || 'localhost',
  user: process.env.PGUSER || process.env.USER,
  password: process.env.PGPASSWORD,
  database: process.env.PGDATABASE,
  ssl: process.env.NODE_ENV === 'production' ? {rejectUnauthorized: false} : undefined,
  statement_timeout: 600000, // 10 minutes
  keepAlive: true, // keep TCP alive across idle gaps between pages so NAT/firewalls don't drop the socket
});

// A managed Postgres can sever a pooled connection while it sits idle between
// pages (server restart, idle reaper, network blip). Without a listener, that
// surfaces as an 'error' event on the idle client and crashes the process.
// Log and swallow it — runQuery() will transparently open a fresh connection.
pool.on('error', (err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.warn('Idle pool client error (will reconnect on next query):', message);
});

// Transient connection-level failures that are safe to retry. Each cleanup
// statement is independently re-runnable (keyset pagination tracks progress,
// and deletes re-check their predicates), so retrying on a fresh connection
// can't double-apply or skip work.
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  '57P01', // admin_shutdown — server closed the connection
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now — server starting up
  '08006', // connection_failure
  '08003', // connection_does_not_exist
  '08001', // sqlclient_unable_to_establish_sqlconnection
]);

function isRetryable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code && RETRYABLE_ERROR_CODES.has(code)) return true;
  // pg-pool throws a plain Error with this message when a connection dies
  // mid-query; it carries no code, so match on the message.
  return /Connection terminated unexpectedly|terminating connection|server closed the connection/i.test(
    err.message
  );
}

const QUERY_MAX_ATTEMPTS = 5;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * pool.query with exponential-backoff retry on transient connection failures
 * (2s, 4s, 8s, 16s). A retried query runs on a fresh pool connection, so a
 * dropped socket no longer aborts the whole run. Statement errors (bad SQL,
 * timeouts, constraint violations) are not retryable and rethrow immediately.
 */
async function runQuery<R extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<pg.QueryResult<R>> {
  let lastErr: unknown = new Error('runQuery exhausted retries without executing');
  for (let attempt = 1; attempt <= QUERY_MAX_ATTEMPTS; attempt++) {
    try {
      return await pool.query<R>(text, params);
    } catch (err) {
      lastErr = err;
      if (attempt === QUERY_MAX_ATTEMPTS || !isRetryable(err)) break;
      const delayMs = 2000 * 2 ** (attempt - 1);
      console.warn(
        `  Query failed (attempt ${attempt}/${QUERY_MAX_ATTEMPTS}): ${
          err instanceof Error ? err.message : String(err)
        }. Retrying in ${delayMs / 1000}s...`
      );
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

const DRY_RUN = process.env.DRY_RUN === '1';
const ABANDON_DAYS = parseInt(process.env.ABANDON_DAYS || '90', 10);
const EXPIRE_REPLAY_DAYS = parseInt(process.env.EXPIRE_REPLAY_DAYS || '0', 10);

// Each discovery statement scans at most this many gids (one bounded window of
// an ordered index scan), and each DELETE targets at most DELETE_BATCH_SIZE gids.
const DISCOVERY_PAGE_SIZE = 5000;
/** Parse an integer env var, failing fast if it is non-numeric or below `min`. */
function intEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}, got "${raw}"`);
  }
  return value;
}

// A batch size of 0 would never advance processGidBatches' loop, and NaN would
// silently skip every discovered game, so both are rejected at startup.
const DELETE_BATCH_SIZE = intEnv('DELETE_BATCH_SIZE', 50, 1);

// This job shares the production database with live gameplay. A 500-gid DELETE
// commits whole event histories in one transaction, and the resulting WAL flush
// stalls concurrent game_events INSERTs for seconds — long enough to fill the
// app's pool and fail every waiting query with "timeout exceeded when trying to
// connect" (Sentry NODE-EXPRESS-H: every burst landed minutes after the 16:00 UTC
// run). Smaller batches plus a pause between statements keep each write burst
// short and give the app's inserts room to commit in between.
const THROTTLE_MS = intEnv('THROTTLE_MS', 250, 0);

// Category 2 deletes per run. Lowering ABANDON_DAYS makes every game idle
// between the new and old thresholds abandoned at once (~10M events per 30
// days of change), and a single night of that would fill the disk with WAL,
// which is held until checkpointed and archived. The cap spreads such a
// backlog over several nights; ordinary nights delete ~350k and never reach it.
const ABANDON_MAX_EVENTS = intEnv('ABANDON_MAX_EVENTS', 1_000_000, 1);

// Category 4 (create-event slimming). Off unless SLIM_CREATE_EVENTS is set:
// "dry" only reports what it would slim, "1" rewrites. The global DRY_RUN
// forces dry mode too. Gated separately because the backend must be able to
// read slim create events (getGameEvents rebuilds them from the puzzle)
// before any are written, and the backend deploys on its own schedule.
const SLIM_MODE = (process.env.SLIM_CREATE_EVENTS || '').trim().toLowerCase();
if (!['', '0', 'dry', '1'].includes(SLIM_MODE)) {
  throw new Error(`SLIM_CREATE_EVENTS must be "dry", "1" or unset, got "${process.env.SLIM_CREATE_EVENTS}"`);
}
const SLIM_ENABLED = SLIM_MODE === 'dry' || SLIM_MODE === '1';
const SLIM_DRY = DRY_RUN || SLIM_MODE === 'dry';
// Each slimmed create event is a non-HOT UPDATE (event_payload feeds
// expression indexes), so it touches the heap page, its TOAST chunks and every
// index. The WAL that produces is held on disk until checkpointed and
// archived; the nightly job already causes a ~4 GB transient spike. Cap the
// games per run so the backlog drains over several nights instead of one.
const SLIM_MAX_GAMES = intEnv('SLIM_MAX_GAMES', 25000, 1);
// A slim payload (user, timestamp, type, pid, version, creator) stays under
// ~250 bytes; even a 3x3 mini's full create event is well over this. Measured
// with pg_column_size, which reads a TOAST pointer without fetching the value,
// so discovery never pulls the multi-KB puzzle bodies off disk.
const SLIM_MIN_BYTES = 400;

interface CleanupStats {
  category: string;
  gamesProcessed: number;
  eventsDeleted: number;
}

/**
 * Run a batched DELETE (or its COUNT equivalent in dry-run mode) over the
 * given gids, DELETE_BATCH_SIZE gids per statement. Both statements take the
 * gid batch as $1. Returns total rows affected and how many gids it got
 * through: with a `budget`, it stops after the batch that reaches it, so a
 * run overshoots by at most one batch.
 */
async function processGidBatches(
  gids: string[],
  deleteSql: string,
  countSql: string,
  budget = Infinity
): Promise<{affected: number; gidsDone: number}> {
  let affected = 0;
  let gidsDone = 0;
  for (let i = 0; i < gids.length && affected < budget; i += DELETE_BATCH_SIZE) {
    const batch = gids.slice(i, i + DELETE_BATCH_SIZE);
    gidsDone += batch.length;
    if (DRY_RUN) {
      const {
        rows: [{count}],
      } = await runQuery<{count: string}>(countSql, [batch]);
      affected += Number(count);
    } else {
      const result = await runQuery(deleteSql, [batch]);
      affected += result.rowCount || 0;
      await sleep(THROTTLE_MS);
    }
  }
  return {affected, gidsDone};
}

// Category 1 delete re-checks replay_retained at delete time, so a keep-replay
// request landing between discovery and delete is still honored.
const SOLVED_DELETE_SQL = `
  DELETE FROM game_events ge
  USING game_snapshots gs
  WHERE gs.gid = ge.gid
    AND gs.replay_retained = false
    AND ge.gid = ANY($1)
    AND ge.event_type != 'create'`;
const SOLVED_COUNT_SQL = `
  SELECT COUNT(*) FROM game_events ge
  JOIN game_snapshots gs ON gs.gid = ge.gid
  WHERE gs.replay_retained = false
    AND ge.gid = ANY($1)
    AND ge.event_type != 'create'`;

// Category 2 delete re-checks that no snapshot or solve record appeared
// between discovery and delete (e.g. the game was solved in that window).
// The game's game_players rows go in the same statement: the status, game
// list and in-progress queries read players from there, and would otherwise
// keep listing a game that no longer exists. They are found by primary key
// (dfac_id, gid) from the ids on the game's own events, which are exactly the
// players an unsolved game has; game_players has no gid-leading index, so
// filtering it by gid alone would scan the whole table once per batch. Both
// deletes see the same snapshot, so the events are still there to read.
// rowCount stays the events count.
const ABANDONED_DELETE_SQL = `
  WITH players AS (
    DELETE FROM game_players gp
    USING (
      SELECT ge.uid AS player, ge.gid FROM game_events ge
      WHERE ge.gid = ANY($1) AND ge.uid IS NOT NULL
      UNION
      SELECT ge.event_payload->'params'->>'id', ge.gid FROM game_events ge
      WHERE ge.gid = ANY($1) AND ge.uid IS DISTINCT FROM (ge.event_payload->'params'->>'id')
    ) p
    WHERE gp.dfac_id = p.player AND gp.gid = p.gid
      AND NOT EXISTS (SELECT 1 FROM game_snapshots gs WHERE gs.gid = gp.gid)
      AND NOT EXISTS (SELECT 1 FROM puzzle_solves ps WHERE ps.gid = gp.gid)
  )
  DELETE FROM game_events ge
  WHERE ge.gid = ANY($1)
    AND NOT EXISTS (SELECT 1 FROM game_snapshots gs WHERE gs.gid = ge.gid)
    AND NOT EXISTS (SELECT 1 FROM puzzle_solves ps WHERE ps.gid = ge.gid)`;
const ABANDONED_COUNT_SQL = `
  SELECT COUNT(*) FROM game_events ge
  WHERE ge.gid = ANY($1)
    AND NOT EXISTS (SELECT 1 FROM game_snapshots gs WHERE gs.gid = ge.gid)
    AND NOT EXISTS (SELECT 1 FROM puzzle_solves ps WHERE ps.gid = ge.gid)`;

/**
 * Category 1: Delete non-create events for solved games with snapshots.
 * Keeps the create event (contains puzzle ID and game metadata).
 *
 * Pages over game_snapshots by gid (its PK); each page checks which snapshots
 * still have non-create events left (cheap per-gid index probes) and cleans
 * those before moving on.
 */
async function cleanupSolvedGames(): Promise<CleanupStats> {
  const stats: CleanupStats = {category: 'solved', gamesProcessed: 0, eventsDeleted: 0};

  let lastGid = '';
  for (;;) {
    const {rows} = await runQuery<{gid: string; needs_cleanup: boolean}>(
      `WITH page AS (
         SELECT gid, replay_retained
         FROM game_snapshots
         WHERE gid > $1
         ORDER BY gid
         LIMIT $2
       )
       SELECT p.gid,
              (p.replay_retained = false
               AND EXISTS (
                 SELECT 1 FROM game_events ge
                 WHERE ge.gid = p.gid AND ge.event_type != 'create'
               )) AS needs_cleanup
       FROM page p
       ORDER BY p.gid`,
      [lastGid, DISCOVERY_PAGE_SIZE]
    );
    if (rows.length === 0) break;
    lastGid = rows[rows.length - 1].gid;

    const gids = rows.filter((r) => r.needs_cleanup).map((r) => r.gid);
    if (gids.length > 0) {
      stats.gamesProcessed += gids.length;
      stats.eventsDeleted += (await processGidBatches(gids, SOLVED_DELETE_SQL, SOLVED_COUNT_SQL)).affected;
    }

    if (rows.length < DISCOVERY_PAGE_SIZE) break;
    await sleep(THROTTLE_MS);
  }

  console.log(
    `  ${DRY_RUN ? '[DRY RUN] Would delete' : 'Deleted'} ${stats.eventsDeleted} events from ${stats.gamesProcessed} solved games`
  );
  return stats;
}

/**
 * Category 2: Delete all events for abandoned games.
 * Abandoned = no snapshot, no puzzle_solves record, no activity for ABANDON_DAYS.
 *
 * Pages over distinct gids via the (gid, ts) index — each window aggregates
 * MAX(ts) for a bounded slice of gids, flags the abandoned ones with per-gid
 * snapshot/solve probes, and deletes them before advancing the keyset.
 */
async function cleanupAbandonedGames(): Promise<CleanupStats> {
  const stats: CleanupStats = {category: 'abandoned', gamesProcessed: 0, eventsDeleted: 0};
  let capped = false;

  let lastGid = '';
  for (;;) {
    const {rows} = await runQuery<{gid: string; abandoned: boolean}>(
      `WITH page AS (
         SELECT ge.gid, MAX(ge.ts) AS last_ts
         FROM game_events ge
         WHERE ge.gid > $1
         GROUP BY ge.gid
         ORDER BY ge.gid
         LIMIT $2
       )
       SELECT p.gid,
              (p.last_ts < (NOW() AT TIME ZONE 'UTC') - ($3 || ' days')::interval
               AND NOT EXISTS (SELECT 1 FROM game_snapshots gs WHERE gs.gid = p.gid)
               AND NOT EXISTS (SELECT 1 FROM puzzle_solves ps WHERE ps.gid = p.gid)) AS abandoned
       FROM page p
       ORDER BY p.gid`,
      [lastGid, DISCOVERY_PAGE_SIZE, String(ABANDON_DAYS)]
    );
    if (rows.length === 0) break;
    lastGid = rows[rows.length - 1].gid;

    const gids = rows.filter((r) => r.abandoned).map((r) => r.gid);
    if (gids.length > 0) {
      const {affected, gidsDone} = await processGidBatches(
        gids,
        ABANDONED_DELETE_SQL,
        ABANDONED_COUNT_SQL,
        ABANDON_MAX_EVENTS - stats.eventsDeleted
      );
      stats.gamesProcessed += gidsDone;
      stats.eventsDeleted += affected;
      console.log(
        `  ${DRY_RUN ? '[DRY RUN] Would delete' : 'Deleted'} ${affected} events from ${gidsDone} abandoned games (through gid ${gids[gidsDone - 1]})`
      );
      if (stats.eventsDeleted >= ABANDON_MAX_EVENTS) {
        capped = true;
        break;
      }
    }

    if (rows.length < DISCOVERY_PAGE_SIZE) break;
    await sleep(THROTTLE_MS);
  }

  console.log(
    `  ${DRY_RUN ? '[DRY RUN] Would delete' : 'Deleted'} ${stats.eventsDeleted} events from ${stats.gamesProcessed} abandoned games total` +
      (capped ? `; stopped at ABANDON_MAX_EVENTS=${ABANDON_MAX_EVENTS}, more remain` : '')
  );
  return stats;
}

// Category 4: keep pid, version and creator (moderation and the user-games
// queries read them); drop the puzzle body, which getGameEvents rebuilds from
// the puzzles table plus the snapshot. Re-checks at write time that the game
// is still eligible: no replay retention, still full-size, puzzle still there,
// and no history left (a game solved after Category 1's scan still has it).
const SLIM_UPDATE_SQL = `
  UPDATE game_events ge
  SET event_payload = json_build_object(
    'user', ge.event_payload->'user',
    'timestamp', ge.event_payload->'timestamp',
    'type', 'create',
    'params', json_strip_nulls(json_build_object(
      'pid', ge.event_payload->'params'->'pid',
      'version', ge.event_payload->'params'->'version',
      'creator', ge.event_payload->'params'->'creator'
    ))
  )
  FROM game_snapshots gs
  WHERE gs.gid = ge.gid
    AND gs.replay_retained = false
    AND EXISTS (SELECT 1 FROM puzzles pz WHERE pz.pid = gs.pid)
    AND ge.gid = ANY($1)
    AND ge.event_type = 'create'
    AND pg_column_size(ge.event_payload) > ${SLIM_MIN_BYTES}
    AND NOT EXISTS (
      SELECT 1 FROM game_events o WHERE o.gid = ge.gid AND o.event_type <> 'create'
    )`;

interface SlimStats {
  gamesSlimmed: number;
  bytesBefore: number;
  capped: boolean;
}

/**
 * Category 4: Slim the create events of solved games.
 *
 * Every create event embeds the whole puzzle, and for solved games it is
 * nearly all that Category 1 leaves behind — about 13 GB of TOAST in
 * production. Pages over game_snapshots by gid like Category 1 and probes each
 * game's create event by stored size, so already-slim games cost one heap
 * fetch and no TOAST reads. Stops after SLIM_MAX_GAMES per run.
 */
async function slimSolvedCreateEvents(): Promise<SlimStats> {
  const stats: SlimStats = {gamesSlimmed: 0, bytesBefore: 0, capped: false};

  let lastGid = '';
  for (;;) {
    const {rows} = await runQuery<{gid: string; bytes: string | null}>(
      `WITH page AS (
         SELECT gid, pid
         FROM game_snapshots
         WHERE gid > $1 AND replay_retained = false
         ORDER BY gid
         LIMIT $2
       )
       SELECT p.gid, c.bytes
       FROM page p
       LEFT JOIN LATERAL (
         SELECT pg_column_size(ge.event_payload) AS bytes
         FROM game_events ge
         WHERE ge.gid = p.gid
           AND ge.event_type = 'create'
           AND pg_column_size(ge.event_payload) > $3
           AND EXISTS (SELECT 1 FROM puzzles pz WHERE pz.pid = p.pid)
           -- Only once Category 1 has emptied the history. A slim create
           -- event is rebuilt from the final snapshot, so leftover moves would
           -- replay on top of a solved board if replay is later retained.
           AND NOT EXISTS (
             SELECT 1 FROM game_events o WHERE o.gid = p.gid AND o.event_type <> 'create'
           )
         LIMIT 1
       ) c ON true
       ORDER BY p.gid`,
      [lastGid, DISCOVERY_PAGE_SIZE, SLIM_MIN_BYTES]
    );
    if (rows.length === 0) break;
    lastGid = rows[rows.length - 1].gid;

    let candidates = rows.filter((r) => r.bytes !== null);
    const room = SLIM_MAX_GAMES - stats.gamesSlimmed;
    if (candidates.length > room) {
      candidates = candidates.slice(0, room);
      stats.capped = true;
    }

    for (let i = 0; i < candidates.length; i += DELETE_BATCH_SIZE) {
      const batch = candidates.slice(i, i + DELETE_BATCH_SIZE);
      if (SLIM_DRY) {
        stats.gamesSlimmed += batch.length;
      } else {
        const result = await runQuery(SLIM_UPDATE_SQL, [batch.map((r) => r.gid)]);
        stats.gamesSlimmed += result.rowCount || 0;
        await sleep(THROTTLE_MS);
      }
      stats.bytesBefore += batch.reduce((sum, r) => sum + Number(r.bytes), 0);
    }

    if (stats.capped || rows.length < DISCOVERY_PAGE_SIZE) break;
    await sleep(THROTTLE_MS);
  }

  const mb = (stats.bytesBefore / 1024 / 1024).toFixed(0);
  console.log(
    `  ${SLIM_DRY ? '[DRY RUN] Would slim' : 'Slimmed'} ${stats.gamesSlimmed} create events (${mb} MB of payload)` +
      (stats.capped ? `; stopped at SLIM_MAX_GAMES=${SLIM_MAX_GAMES}, more remain` : '; none left')
  );
  return stats;
}

/**
 * Category 3: Auto-expire replay_retained flag after EXPIRE_REPLAY_DAYS.
 * Disabled by default (EXPIRE_REPLAY_DAYS=0).
 */
async function expireReplayRetention(): Promise<number> {
  if (EXPIRE_REPLAY_DAYS <= 0) return 0;

  if (DRY_RUN) {
    const {
      rows: [{count}],
    } = await runQuery<{count: string}>(
      `SELECT COUNT(*) FROM game_snapshots
       WHERE replay_retained = true
         AND created_at < NOW() - ($1 || ' days')::interval`,
      [String(EXPIRE_REPLAY_DAYS)]
    );
    console.log(`  [DRY RUN] Would expire replay_retained for ${count} games`);
    return Number(count);
  }

  const result = await runQuery(
    `UPDATE game_snapshots
     SET replay_retained = false
     WHERE replay_retained = true
       AND created_at < NOW() - ($1 || ' days')::interval`,
    [String(EXPIRE_REPLAY_DAYS)]
  );
  const expired = result.rowCount || 0;
  if (expired > 0) {
    console.log(`  Expired replay_retained for ${expired} games`);
  }
  return expired;
}

async function main() {
  console.log('=== Game Events Archive Job ===');
  console.log(`Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);
  console.log(`Settings: ABANDON_DAYS=${ABANDON_DAYS}`);
  console.log(`  EXPIRE_REPLAY_DAYS=${EXPIRE_REPLAY_DAYS}`);
  console.log('');

  // Category 3 first — expire replays so they become eligible for Category 1
  console.log('--- Category 3: Replay retention expiry ---');
  const expired = await expireReplayRetention();
  if (expired === 0 && EXPIRE_REPLAY_DAYS <= 0) {
    console.log('  Disabled (EXPIRE_REPLAY_DAYS=0)');
  } else if (expired === 0) {
    console.log('  No replays to expire.');
  }
  console.log('');

  // Category 1 — solved games with snapshots
  console.log('--- Category 1: Solved games with snapshots ---');
  const solvedStats = await cleanupSolvedGames();
  if (solvedStats.eventsDeleted === 0) {
    console.log('  Nothing to clean up.');
  }
  console.log('');

  // Category 2 — abandoned games
  console.log('--- Category 2: Abandoned games ---');
  const abandonedStats = await cleanupAbandonedGames();
  if (abandonedStats.eventsDeleted === 0) {
    console.log('  Nothing to clean up.');
  }
  console.log('');

  // Category 4 — slim solved games' create events. Runs after Category 1 so
  // games solved since the last run are included.
  console.log('--- Category 4: Slim solved create events ---');
  let slimStats: SlimStats = {gamesSlimmed: 0, bytesBefore: 0, capped: false};
  if (SLIM_ENABLED) {
    slimStats = await slimSolvedCreateEvents();
  } else {
    console.log('  Disabled (SLIM_CREATE_EVENTS unset)');
  }
  console.log('');

  // Run ANALYZE after bulk deletes to update query planner statistics
  const slimWrote = !SLIM_DRY && slimStats.gamesSlimmed > 0;
  if (!DRY_RUN && (solvedStats.eventsDeleted + abandonedStats.eventsDeleted > 0 || slimWrote)) {
    console.log('--- Running ANALYZE game_events ---');
    await runQuery('ANALYZE game_events');
    console.log('  Done.');
    console.log('');
  }

  // Summary
  console.log('=== Summary ===');
  console.log(`Solved: ${solvedStats.eventsDeleted} events ${DRY_RUN ? '(would be)' : ''} deleted`);
  console.log(`Abandoned: ${abandonedStats.eventsDeleted} events ${DRY_RUN ? '(would be)' : ''} deleted`);
  if (EXPIRE_REPLAY_DAYS > 0) {
    console.log(`Replay expirations: ${expired}`);
  }
  if (SLIM_ENABLED) {
    console.log(`Slimmed create events: ${slimStats.gamesSlimmed} ${SLIM_DRY ? '(would be)' : ''}`);
  }
  console.log(
    `Total: ${solvedStats.eventsDeleted + abandonedStats.eventsDeleted} events ${DRY_RUN ? '(would be)' : ''} deleted`
  );

  await pool.end();
}

main().catch((e) => {
  console.error('Fatal error:', e);
  process.exit(1);
});
