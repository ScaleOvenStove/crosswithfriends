import crypto from 'crypto';
import _ from 'lodash';
import Joi from 'joi';
import {PuzzleJson, ListPuzzleRequestFilters, AddPuzzleResult} from '@shared/types';
import {pool, readPool} from './pool';
import {dayOfWeekExtract} from './sql_helpers';
import {TTLCache} from './ttl_cache';

// ================ Read and Write methods used to interface with postgres ========== //

type PuzzleListRow = {
  pid: string;
  content: PuzzleJson;
  times_solved: number;
  is_public: boolean;
  rating_avg: number | null;
  rating_count: number;
  median_solve_ms: number | null;
  solve_sample_count: number;
};

// ---- Puzzle list cache ----
const puzzleListCache = new TTLCache<PuzzleListRow[]>({
  ttlMs: 5 * 60 * 1000, // 5 minutes
  maxSize: 5_000,
  sweepIntervalMs: 10 * 60 * 1000,
});

function buildCacheKey(
  filter: ListPuzzleRequestFilters,
  limit: number,
  offset: number,
  userId?: string
): string {
  return `${JSON.stringify(filter)}:${limit}:${offset}:${userId || 'anon'}`;
}

function clearCacheForUser(userId: string): void {
  const suffix = `:${userId}`;
  puzzleListCache.deleteWhere((key) => key.endsWith(suffix));
}

export function clearPuzzleListCache(): void {
  puzzleListCache.clear();
}

// ---- Puzzle stats cache ----
// Median solve time moves glacially; aggressive caching is safe and cuts repeat queries on
// popular puzzles to a single DB hit per TTL window. Keyed by pid.
const puzzleStatsCache = new TTLCache<PuzzleStats>({
  ttlMs: 5 * 60 * 1000,
  maxSize: 5_000,
  sweepIntervalMs: 10 * 60 * 1000,
});

export function clearPuzzleStatsCache(): void {
  puzzleStatsCache.clear();
}

export async function getPuzzle(pid: string): Promise<PuzzleJson | null> {
  const {rows} = await pool.query(
    `
      SELECT content
      FROM puzzles
      WHERE pid = $1
    `,
    [pid]
  );
  const row = _.first(rows);
  return row ? row.content : null;
}

export const PUZZLE_SIZE_BUCKET_ORDER = ['Large', 'Standard', 'Midi', 'Mini'] as const;

// These read the puzzle list columns (alter_puzzles_add_list_columns.sql),
// which hold the same values as the content->'...' paths they replace, so the
// filters and buckets are unchanged without de-TOASTing content per row.
// `tableAlias` is the puzzles alias in the query ('' for none).
const col = (tableAlias: string, name: string) => (tableAlias ? `${tableAlias}.${name}` : name);

export function getPuzzleGridMaxDimSql(tableAlias = ''): string {
  return `GREATEST(${col(tableAlias, 'grid_rows')}, ${col(tableAlias, 'grid_cols')})`;
}

export function getPuzzleTitleHasMiniSql(tableAlias = ''): string {
  return `(${col(tableAlias, 'title_raw')}) ~* '\\mmini\\M'`;
}

export function getPuzzleTitleHasMidiSql(tableAlias = ''): string {
  return `(${col(tableAlias, 'title_raw')}) ~* '\\mmidi\\M'`;
}

export function getPuzzleSizeBucketSql(tableAlias = ''): string {
  const gridMaxDim = getPuzzleGridMaxDimSql(tableAlias);
  const titleHasMini = getPuzzleTitleHasMiniSql(tableAlias);
  const titleHasMidi = getPuzzleTitleHasMidiSql(tableAlias);

  return `CASE
    WHEN ${titleHasMidi} OR (${gridMaxDim} BETWEEN 9 AND 12 AND NOT ${titleHasMini}) THEN 'Midi'
    WHEN (${titleHasMini} AND NOT ${titleHasMidi}) OR (${gridMaxDim} <= 8 AND NOT ${titleHasMidi}) THEN 'Mini'
    WHEN ${gridMaxDim} BETWEEN 13 AND 16 AND NOT ${titleHasMini} AND NOT ${titleHasMidi} THEN 'Standard'
    ELSE 'Large'
  END`;
}

const buildSizeFilterClause = (sizeFilter: ListPuzzleRequestFilters['sizeFilter']): string => {
  const allSelected = sizeFilter.Mini && sizeFilter.Midi && sizeFilter.Standard && sizeFilter.Large;
  const noneSelected = !sizeFilter.Mini && !sizeFilter.Midi && !sizeFilter.Standard && !sizeFilter.Large;
  if (allSelected || noneSelected) return '';

  const gridMaxDim = getPuzzleGridMaxDimSql();
  const titleHasMini = getPuzzleTitleHasMiniSql();
  const titleHasMidi = getPuzzleTitleHasMidiSql();

  // Size classification: title takes priority over grid size
  // Mini: title contains "mini" (not "midi"), OR grid ≤8 without "midi" in title
  // Midi: title contains "midi", OR grid 9-12 without "mini" in title
  // Standard: 13-16 without mini/midi in title
  // Large: ≥17 without mini/midi in title
  const conditions: string[] = [];
  if (sizeFilter.Mini) {
    conditions.push(
      `(${titleHasMini} AND NOT ${titleHasMidi}) OR (${gridMaxDim} <= 8 AND NOT ${titleHasMidi})`
    );
  }
  if (sizeFilter.Midi) {
    conditions.push(`${titleHasMidi} OR (${gridMaxDim} BETWEEN 9 AND 12 AND NOT ${titleHasMini})`);
  }
  if (sizeFilter.Standard)
    conditions.push(`${gridMaxDim} BETWEEN 13 AND 16 AND NOT ${titleHasMini} AND NOT ${titleHasMidi}`);
  if (sizeFilter.Large)
    conditions.push(`${gridMaxDim} >= 17 AND NOT ${titleHasMini} AND NOT ${titleHasMidi}`);

  return `AND (${conditions.join(' OR ')})`;
};

const IS_CRYPTIC = `title_raw ~* '(cryptic|quiptic)'`;
const IS_CONTEST = `contest IS TRUE`;

const buildTypeFilterClause = (typeFilter: ListPuzzleRequestFilters['typeFilter']): string => {
  const allSelected = typeFilter.Standard && typeFilter.Cryptic && typeFilter.Contest;
  const noneSelected = !typeFilter.Standard && !typeFilter.Cryptic && !typeFilter.Contest;
  if (allSelected || noneSelected) return '';

  const conditions: string[] = [];
  if (typeFilter.Standard) conditions.push(`(NOT ${IS_CRYPTIC} AND NOT ${IS_CONTEST})`);
  if (typeFilter.Cryptic) conditions.push(IS_CRYPTIC);
  if (typeFilter.Contest) conditions.push(IS_CONTEST);

  return `AND (${conditions.join(' OR ')})`;
};

// Day-of-week extraction from puzzle titles — no alias needed here since queries reference `content` directly
const DAY_EXTRACT = dayOfWeekExtract('');

const buildDayOfWeekFilterClause = (
  dayFilter: ListPuzzleRequestFilters['dayOfWeekFilter'],
  paramOffset: number
): {clause: string; params: string[]} => {
  const dayKeys = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
  const selectedDays = dayKeys.filter((k) => dayFilter[k]);
  const includeUnknown = dayFilter.Unknown;

  const allSelected = selectedDays.length === 7 && includeUnknown;
  const noneSelected = selectedDays.length === 0 && !includeUnknown;
  if (allSelected || noneSelected) return {clause: '', params: []};

  const conditions: string[] = [];

  if (selectedDays.length > 0) {
    const dayList = selectedDays.map((_day, i) => `$${paramOffset + i}`);
    conditions.push(`${DAY_EXTRACT} IN (${dayList.join(', ')})`);
  }

  if (includeUnknown) {
    conditions.push(`${DAY_EXTRACT} IS NULL`);
  }

  return {
    clause: `AND (${conditions.join(' OR ')})`,
    params: [...selectedDays],
  };
};

export const MIN_RANKED_PHRASE_LENGTH = 5;

export async function listPuzzles(
  filter: ListPuzzleRequestFilters,
  limit: number,
  offset: number,
  userId?: string
): Promise<PuzzleListRow[]> {
  const cacheKey = buildCacheKey(filter, limit, offset, userId);

  return puzzleListCache.getOrFetch(cacheKey, async () => {
    const parametersForTitleAuthorFilter = filter.nameOrTitleFilter.split(/\s/).map((s) => `%${s}%`);
    const parameterOffset = 3;
    // we create the query this way as POSTGRES optimizer does not use the index for an ILIKE ALL clause, but will for multiple ANDs
    // note this is not vulnerable to SQL injection because this string is just dynamically constructing params of the form $#
    const parameterizedTitleAuthorFilter = parametersForTitleAuthorFilter
      .map(
        (_s, idx) =>
          `AND (COALESCE(title_override, title_raw) || ' ' || COALESCE(author_override, author_raw)) ILIKE $${
            idx + parameterOffset
          }`
      )
      .join('\n');

    const sizeClause = buildSizeFilterClause(filter.sizeFilter);
    const typeClause = buildTypeFilterClause(filter.typeFilter);
    const dayParamOffset = parameterOffset + parametersForTitleAuthorFilter.length;
    const {clause: dayClause, params: dayParams} = buildDayOfWeekFilterClause(
      filter.dayOfWeekFilter,
      dayParamOffset
    );

    // If authenticated, also show the user's own unlisted puzzles
    const userIdParamIndex = dayParamOffset + dayParams.length;
    const visibilityClause = userId
      ? `(is_public = true OR uploaded_by = $${userIdParamIndex})`
      : 'is_public = true';
    const userIdParams = userId ? [userId] : [];

    const rawMinRating = filter.minRating;
    const minRating =
      typeof rawMinRating === 'number' && rawMinRating >= 1 && rawMinRating <= 5 ? rawMinRating : 0;
    const ratingFilterClause =
      minRating > 0 ? `AND rating_avg IS NOT NULL AND rating_avg >= ${minRating}` : '';

    let orderByClause: string;
    if (filter.sortBy === 'rating_desc') {
      orderByClause = `ORDER BY rating_weighted DESC NULLS LAST, pid_numeric DESC`;
    } else if (filter.sortBy === 'rating_asc') {
      orderByClause = `ORDER BY rating_weighted ASC NULLS LAST, pid_numeric DESC`;
    } else if (filter.sortBy === 'time_desc') {
      // median_solve_ms is NULL below PUZZLE_STATS_MIN_SAMPLES, so puzzles
      // without a stable median sink to the end in both directions.
      orderByClause = `ORDER BY median_solve_ms DESC NULLS LAST, pid_numeric DESC`;
    } else if (filter.sortBy === 'time_asc') {
      orderByClause = `ORDER BY median_solve_ms ASC NULLS LAST, pid_numeric DESC`;
    } else if (filter.sortBy === 'solves_desc') {
      orderByClause = `ORDER BY times_solved DESC NULLS LAST, pid_numeric DESC`;
    } else if (filter.sortBy === 'solves_asc') {
      orderByClause = `ORDER BY times_solved ASC NULLS LAST, pid_numeric DESC`;
    } else {
      // NULLS LAST must match puzzle_pid_numeric_desc (pid_numeric DESC NULLS
      // LAST). Plain DESC means NULLS FIRST, which that index can't produce,
      // so the default page fell back to a seq scan + sort of every public
      // puzzle (20 ms) instead of reading the first rows of the index
      // (0.2 ms). No puzzle has a NULL pid_numeric, so results are unchanged.
      orderByClause = `ORDER BY pid_numeric DESC NULLS LAST`;
    }

    // Each search word matches anywhere on its own, so "NY Times" also finds
    // every "Seattle Times" puzzle by "Penny Dell". Put puzzles that contain
    // the words as typed, in order, ahead of those, then sort as asked.
    // Ranking costs a sort of every match instead of an index walk (~35 ms
    // for "NY Times" on prod vs ~2 ms), so short phrases, which would match
    // nearly everything anyway, are left unranked.
    const searchWords = filter.nameOrTitleFilter.trim().split(/\s+/).filter(Boolean);
    const searchPhrase = searchWords.join(' ');
    const rankByPhrase = searchWords.length > 1 && searchPhrase.length >= MIN_RANKED_PHRASE_LENGTH;
    const phraseParams = rankByPhrase ? [`%${searchPhrase}%`] : [];
    if (rankByPhrase) {
      const phraseParamIndex = userIdParamIndex + userIdParams.length;
      orderByClause = orderByClause.replace(
        'ORDER BY ',
        `ORDER BY ((COALESCE(title_override, title_raw) || ' ' || COALESCE(author_override, author_raw)) ILIKE $${phraseParamIndex}) DESC, `
      );
    }

    // Rating and solve-time aggregates are denormalized onto puzzles
    // (maintained transactionally by recordSolve / upsertRating /
    // deleteRating). Reading them as plain columns is what makes this
    // query cheap enough to run on every filter change — see
    // alter_puzzles_add_denorm_stats.sql.
    const {rows} = await pool.query(
      `
      SELECT puzzles.pid, uploaded_at, is_public, times_solved,
        info,
        grid_rows,
        grid_cols,
        contest,
        rating_avg,
        rating_count,
        median_solve_ms,
        solve_sample_count
      FROM puzzles
      WHERE ${visibilityClause}
      ${sizeClause}
      ${typeClause}
      ${parameterizedTitleAuthorFilter}
      ${dayClause}
      ${ratingFilterClause}
      ${orderByClause}
      LIMIT $1
      OFFSET $2
    `,
      [limit, offset, ...parametersForTitleAuthorFilter, ...dayParams, ...userIdParams, ...phraseParams]
    );
    const puzzles: PuzzleListRow[] = rows.map(
      (row: {
        pid: string;
        uploaded_at: string;
        is_public: boolean;
        info: PuzzleJson['info'];
        grid_rows: number;
        grid_cols: number;
        contest: boolean | null;
        times_solved: string;
        rating_avg: number | null;
        rating_count: number;
        median_solve_ms: number | string | null;
        solve_sample_count: number | string;
        // NOTE: numeric returns as string in pg-promise
        // See https://stackoverflow.com/questions/39168501/pg-promise-returns-integers-as-strings
      }) => ({
        pid: row.pid,
        is_public: row.is_public,
        times_solved: Number(row.times_solved),
        rating_avg: row.rating_avg !== null ? Number(row.rating_avg) : null,
        rating_count: Number(row.rating_count) || 0,
        median_solve_ms: row.median_solve_ms !== null ? Number(row.median_solve_ms) : null,
        solve_sample_count: Number(row.solve_sample_count) || 0,
        // Reconstruct a minimal content object with just the fields the frontend uses:
        // - info (title, author, type)
        // - grid (only dimensions matter — build a skeleton array)
        // - contest flag
        content: {
          info: row.info || {},
          grid: Array.from({length: row.grid_rows || 0}, () => new Array(row.grid_cols || 0).fill('')),
          contest: row.contest || undefined,
        } as PuzzleJson,
      })
    );
    return puzzles;
  });
}

const string = () => Joi.string().allow(''); // https://github.com/sideway/joi/blob/master/API.md#string

const puzzleValidator = Joi.object({
  // grid / info / clues are required: without them, addPuzzle reaches
  // computePuzzleHash and crashes with a raw TypeError, which the API
  // handler can't distinguish from an internal server error. Requiring
  // them here lets the validation path emit a proper 400.
  grid: Joi.array().items(Joi.array().items(string())).required(),
  info: Joi.object({
    type: string().optional(),
    title: string(),
    author: string(),
    copyright: string().optional(),
    description: string().optional(),
    titleOverride: string().optional(),
    authorOverride: string().optional(),
  }).required(),
  circles: Joi.array().optional(),
  shades: Joi.array().optional(),
  images: Joi.object()
    .pattern(
      Joi.number(),
      Joi.string()
        .pattern(/^data:image\//)
        .message('Image values must be data: URIs')
    )
    .optional(),
  clues: Joi.object({
    across: Joi.array(),
    down: Joi.array(),
  }).required(),
  private: Joi.boolean().optional(),
  contest: Joi.boolean().optional(),
});

// Some upstream .puz generators (esp. ones that did PDF→text extraction
// of NYT/Vulture/Morning Brew puzzles) replace characters they couldn't
// render — card suits, decorative emoji — with the literal three chars
// "[?]". We've accumulated ~100 of these in prod from external bots
// hitting this endpoint over the past year. Reject new uploads with
// this marker so we don't keep collecting them, and give a clear
// message pointing the uploader at the actual problem (their source).
const BROKEN_PLACEHOLDER = '[?]';

function findBrokenPlaceholderField(puzzle: any): string | null {
  const info = puzzle?.info;
  if (info && typeof info === 'object') {
    // Includes titleOverride / authorOverride because the puzzle list and
    // chat header display those preferentially over the underlying
    // title / author (see COALESCE(..., 'title') queries elsewhere in this
    // file). An upload that puts "[?]" into the override would otherwise
    // bypass this scan and still surface the broken text to users.
    for (const key of [
      'title',
      'author',
      'description',
      'copyright',
      'note',
      'titleOverride',
      'authorOverride',
    ]) {
      const val = info[key];
      if (typeof val === 'string' && val.includes(BROKEN_PLACEHOLDER)) {
        return `info.${key}`;
      }
    }
  }
  const clues = puzzle?.clues;
  if (clues && typeof clues === 'object') {
    for (const direction of ['across', 'down'] as const) {
      const arr = clues[direction];
      if (!Array.isArray(arr)) continue;
      for (let i = 0; i < arr.length; i += 1) {
        const clue = arr[i];
        if (typeof clue === 'string' && clue.includes(BROKEN_PLACEHOLDER)) {
          return `clues.${direction}[${i}]`;
        }
      }
    }
  }
  return null;
}

function validatePuzzle(puzzle: any) {
  const {error} = puzzleValidator.validate(puzzle);
  if (error) {
    // Prefix so the API handler's `startsWith('Invalid puzzle')` check
    // catches Joi failures too and surfaces them as 400 (not 500).
    throw new Error(`Invalid puzzle: ${error.message}`);
  }
  const brokenField = findBrokenPlaceholderField(puzzle);
  if (brokenField) {
    throw new Error(
      `Invalid puzzle: ${brokenField} contains "[?]" placeholders, which usually means the source ` +
        `pipeline stripped a card suit or decorative emoji. Try re-exporting from iPUZ, or fix the ` +
        `source file before re-uploading.`
    );
  }
}

function computePuzzleHash(puzzle: PuzzleJson): string {
  const canonical = JSON.stringify({
    clues: {across: puzzle.clues.across, down: puzzle.clues.down},
    grid: puzzle.grid,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// Stable fingerprint of a puzzle's answers, independent of pid, clues and
// metadata, so the same grid re-uploaded under another pid hashes the same.
// Cells are upper-cased and empty/black cells normalized to '.'; JSON keeps
// rebus cells and row boundaries unambiguous. One-way, so it reveals nothing
// about the answers to a client that has not solved the puzzle.
export function hashSolutionGrid(grid: string[][]): string {
  const normalized = grid.map((row) => row.map((cell) => (cell && cell !== '.' ? cell.toUpperCase() : '.')));
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export async function addPuzzle(
  puzzle: PuzzleJson,
  isPublic = false,
  pid?: string,
  uploadedBy?: string | null
): Promise<AddPuzzleResult> {
  const puzzleId = pid || crypto.randomUUID().slice(0, 8);
  validatePuzzle(puzzle);
  const contentHash = computePuzzleHash(puzzle);

  if (isPublic) {
    const {rows} = await pool.query(`SELECT pid FROM puzzles WHERE content_hash = $1 AND is_public = true`, [
      contentHash,
    ]);
    if (rows.length > 0) {
      return {pid: rows[0].pid, duplicate: true};
    }
  }

  const uploaded_at = Date.now();
  await pool.query(
    `
      INSERT INTO puzzles (pid, uploaded_at, is_public, content, pid_numeric, content_hash, uploaded_by)
      VALUES ($1, to_timestamp($2), $3, $4, $5, $6, $7)`,
    [puzzleId, uploaded_at / 1000, isPublic, puzzle, puzzleId, contentHash, uploadedBy || null]
  );
  // Clear uploader's cached puzzle list so they see their new puzzle immediately
  if (uploadedBy) clearCacheForUser(uploadedBy);

  return {pid: puzzleId, duplicate: false};
}

export async function getUserUploadedPuzzles(userId: string) {
  const {rows} = await readPool.query(
    `SELECT pid,
            COALESCE(title_override, title_raw) as title,
            CASE WHEN title_override IS NOT NULL THEN title_raw END as original_title,
            COALESCE(author_override, author_raw) as author,
            CASE WHEN author_override IS NOT NULL THEN author_raw END as original_author,
            uploaded_at, times_solved, is_public,
            grid_rows as rows,
            grid_cols as cols
     FROM puzzles
     WHERE uploaded_by = $1
     ORDER BY uploaded_at DESC
     LIMIT 100`,
    [userId]
  );
  return rows.map((r: any) => ({
    pid: r.pid,
    title: r.title || 'Untitled',
    originalTitle: r.original_title || undefined,
    author: r.author || undefined,
    originalAuthor: r.original_author || undefined,
    uploadedAt: r.uploaded_at,
    timesSolved: Number(r.times_solved),
    size: `${r.rows}x${r.cols}`,
    isPublic: !!r.is_public,
  }));
}

async function isGidAlreadySolved(gid: string) {
  const {
    rows: [{count}],
  } = await pool.query(`SELECT COUNT(*) FROM puzzle_solves WHERE gid=$1 AND user_id IS NULL`, [gid]);
  return count > 0;
}

async function isAlreadySolvedByUser(gid: string, userId: string) {
  const {
    rows: [{count}],
  } = await pool.query(`SELECT COUNT(*) FROM puzzle_solves WHERE gid=$1 AND user_id=$2`, [gid, userId]);
  return count > 0;
}

export async function recordSolve(
  pid: string,
  gid: string,
  timeToSolve: number,
  userId?: string | null,
  playerCount?: number
) {
  const solved_time = Date.now();

  // Dedup: authenticated users get one record per game, anonymous gets one per game
  if (userId) {
    if (await isAlreadySolvedByUser(gid, userId)) return;
  } else {
    if (await isGidAlreadySolved(gid)) return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the puzzle row to serialize concurrent solves for the same puzzle
    await client.query(`SELECT 1 FROM puzzles WHERE pid = $1 FOR UPDATE`, [pid]);

    const {
      rows: [{count}],
    } = await client.query(`SELECT COUNT(*) FROM puzzle_solves WHERE gid = $1`, [gid]);
    const isFirstSolveForGame = Number(count) === 0;

    const insertResult = await client.query(
      `INSERT INTO puzzle_solves (pid, gid, solved_time, time_taken_to_solve, user_id, player_count)
       VALUES ($1, $2, to_timestamp($3), $4, $5, $6)
       ON CONFLICT DO NOTHING`,
      [pid, gid, solved_time / 1000.0, timeToSolve, userId || null, playerCount || 1]
    );
    if (insertResult.rowCount === 1) {
      if (isFirstSolveForGame) {
        await client.query(`UPDATE puzzles SET times_solved = times_solved + 1 WHERE pid = $1`, [pid]);
      }
      // Refresh denormalized solve stats inside the same transaction so the
      // homepage list query can read median_solve_ms/solve_sample_count as
      // plain columns instead of running PERCENTILE_CONT per page render.
      await refreshPuzzleSolveStats(client, pid);
    }
    await client.query('COMMIT');
    if (insertResult.rowCount === 1) {
      puzzleStatsCache.delete(pid);
      // Stat columns drive the list; invalidate so the next list render reflects the change.
      clearPuzzleListCache();
    }
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(`[recordSolve] failed for pid=${pid} gid=${gid}:`, e);
    throw e;
  } finally {
    client.release();
  }
}

export async function getPuzzleInfo(pid: string) {
  const puzzle = await getPuzzle(pid);
  if (!puzzle) return null;
  const {info = {}} = puzzle;
  return info;
}

// Solves longer than this are treated as "started a game, came back days later" rather than
// real attempts. Two hours covers slow Sunday solvers without letting overnight idles skew the
// median.
export const PUZZLE_STATS_TIME_CAP_MS = 2 * 60 * 60 * 1000;

// Hide the median until we have a stable sample. Below this it's too noisy to be useful as a
// difficulty signal.
export const PUZZLE_STATS_MIN_SAMPLES = 25;

// Bayesian shrinkage prior for the rating sort. ~5 phantom votes at the 3.5★
// middle keep low-N puzzles from dominating but don't drown out real signal
// once a puzzle has 10+ ratings.
export const RATING_PRIOR_WEIGHT = 5;
export const RATING_PRIOR_MEAN = 3.5;

export type PuzzleStats = {
  sampleCount: number;
  medianMs: number | null;
};

export async function getPuzzleStats(pid: string): Promise<PuzzleStats> {
  return puzzleStatsCache.getOrFetch(pid, async () => {
    // Read from denormalized columns on puzzles — maintained by recordSolve.
    // See alter_puzzles_add_denorm_stats.sql for the aggregation logic and
    // why we don't filter reveal-assisted solves.
    const {rows} = await pool.query(
      `SELECT median_solve_ms, solve_sample_count FROM puzzles WHERE pid = $1`,
      [pid]
    );
    const row = rows[0] || {median_solve_ms: null, solve_sample_count: 0};
    return {
      sampleCount: Number(row.solve_sample_count) || 0,
      medianMs: row.median_solve_ms != null ? Number(row.median_solve_ms) : null,
    };
  });
}

// Recompute solve_sample_count and median_solve_ms for a pid and write them to
// the puzzles row. Caller is responsible for transaction + FOR UPDATE lock on
// the puzzles row. Co-op solves are collapsed to one sample per gid via
// MAX(time), then PERCENTILE_CONT over those once we have a stable sample.
// Reveal-assisted solves are intentionally included — see getPuzzleStats.
type DbClient = {
  query: (text: string, params?: unknown[]) => Promise<{rows: any[]; rowCount?: number | null}>;
};

async function refreshPuzzleSolveStats(client: DbClient, pid: string): Promise<void> {
  await client.query(
    `WITH game_times AS (
       SELECT MAX(ps.time_taken_to_solve) AS time_ms
       FROM puzzle_solves ps
       WHERE ps.pid = $1
         AND ps.time_taken_to_solve > 0
         AND ps.time_taken_to_solve < $2
       GROUP BY ps.gid
     ),
     stats AS (
       SELECT
         COUNT(*)::int AS sample_count,
         CASE WHEN COUNT(*) >= $3
           THEN PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY time_ms)::int
           ELSE NULL
         END AS median_ms
       FROM game_times
     )
     UPDATE puzzles
     SET solve_sample_count = stats.sample_count,
         median_solve_ms = stats.median_ms
     FROM stats
     WHERE puzzles.pid = $1`,
    [pid, PUZZLE_STATS_TIME_CAP_MS, PUZZLE_STATS_MIN_SAMPLES]
  );
}

// Recompute rating_avg/count/weighted for a pid and write them to the puzzles
// row. Caller is responsible for transaction + FOR UPDATE lock.
export async function refreshPuzzleRatingStats(client: DbClient, pid: string): Promise<void> {
  // Casts on the parameters: Postgres can't resolve `$2 * $3` when both
  // sides arrive as untyped parameters ("operator is not unique: unknown *
  // unknown"). Forcing float8 picks the unambiguous numeric multiply.
  await client.query(
    `WITH rating_agg AS (
       SELECT
         AVG(rating)::float AS avg,
         COUNT(*)::int AS count,
         CASE WHEN COUNT(*) > 0
           THEN (($2::float * $3::float) + SUM(rating))::float / ($2::float + COUNT(*))
           ELSE NULL
         END AS weighted
       FROM puzzle_ratings
       WHERE pid = $1
     )
     UPDATE puzzles
     SET rating_avg = rating_agg.avg,
         rating_count = rating_agg.count,
         rating_weighted = rating_agg.weighted
     FROM rating_agg
     WHERE puzzles.pid = $1`,
    [pid, RATING_PRIOR_WEIGHT, RATING_PRIOR_MEAN]
  );
}
