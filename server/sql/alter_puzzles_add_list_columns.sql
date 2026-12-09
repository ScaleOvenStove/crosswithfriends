-- Copy the handful of content fields the puzzle list filters on into plain
-- columns, so listing, filtering and searching stop unpacking every puzzle's
-- full content (grid, clues and, for image puzzles, ~800 KB of base64) on
-- every request. The puzzle list query averaged ~935 ms over ~1M calls,
-- nearly all of it de-TOASTing content, once per expression that read it.
--
-- The columns hold the raw fields; the size / type / day-of-week logic stays
-- in the queries (server/model/puzzle.ts, puzzle_solve.ts), now reading these
-- columns instead of content->'...' paths. Each column is exactly the
-- expression the queries used before, so results are unchanged.
--
-- Online: ADD COLUMN without a default is a catalog-only change; the trigger
-- fills new and edited rows; existing rows are backfilled in small committed
-- batches; the search index is built CONCURRENTLY. No long lock on puzzles.
--
-- Run with psql in autocommit (the default for `psql -f`), not inside a
-- transaction block: the backfill commits per batch and CREATE INDEX
-- CONCURRENTLY cannot run in a transaction.
--
-- Order on an existing database:
--   1) run this file (old code ignores the new columns)
--   2) check the verification query at the end returns all zeros
--   3) deploy the code that reads the columns

-- ADD COLUMN and CREATE TRIGGER each take a brief exclusive lock on puzzles.
-- If a slow query holds the table, wait at most 5 s instead of queueing every
-- later query behind this one; on a timeout, just run the file again (every
-- step is idempotent).
SET lock_timeout = '5s';

ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS title_raw text;
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS author_raw text;
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS title_override text;
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS author_override text;
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS grid_rows integer;
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS grid_cols integer;
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS contest boolean;
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS info jsonb;
-- Which version of puzzles_fill_list_columns filled this row. NULL = not yet
-- backfilled. Bump it (here and in the function) to recompute every row.
ALTER TABLE puzzles ADD COLUMN IF NOT EXISTS list_cols_version smallint;

CREATE OR REPLACE FUNCTION puzzles_fill_list_columns() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.title_raw := NEW.content->'info'->>'title';
  NEW.author_raw := NEW.content->'info'->>'author';
  NEW.title_override := NEW.content->'info'->>'titleOverride';
  NEW.author_override := NEW.content->'info'->>'authorOverride';
  NEW.info := NEW.content->'info';

  -- jsonb_array_length raises on a non-array. Uploads are validated, but a
  -- malformed row must never make an INSERT or UPDATE fail here.
  NEW.grid_rows := CASE WHEN jsonb_typeof(NEW.content->'grid') = 'array'
                        THEN jsonb_array_length(NEW.content->'grid') END;
  NEW.grid_cols := CASE WHEN jsonb_typeof(NEW.content->'grid'->0) = 'array'
                        THEN jsonb_array_length(NEW.content->'grid'->0) END;

  -- Same as (content->>'contest')::boolean, but a value that isn't a
  -- boolean literal becomes NULL instead of an error.
  BEGIN
    NEW.contest := (NEW.content->>'contest')::boolean;
  EXCEPTION WHEN invalid_text_representation THEN
    NEW.contest := NULL;
  END;

  NEW.list_cols_version := 1;
  RETURN NEW;
END;
$$;

-- CREATE OR REPLACE (PG 14+) swaps the trigger in one statement. A separate
-- DROP + CREATE under autocommit would leave a window where a content update
-- skips the trigger yet keeps list_cols_version = 1, so the backfill below
-- would never repair it.
CREATE OR REPLACE TRIGGER puzzles_list_columns
  BEFORE INSERT OR UPDATE OF content ON puzzles
  FOR EACH ROW EXECUTE FUNCTION puzzles_fill_list_columns();

-- Backfill in batches of 500, committing each. `SET content = content` fires
-- the trigger (UPDATE OF content) without rewriting the TOASTed content: an
-- unchanged out-of-line value is carried over by pointer.
DO $$
DECLARE
  n integer;
BEGIN
  LOOP
    UPDATE puzzles SET content = content
    WHERE pid IN (
      SELECT pid FROM puzzles
      WHERE list_cols_version IS DISTINCT FROM 1
      LIMIT 500
      FOR UPDATE SKIP LOCKED
    );
    GET DIAGNOSTICS n = ROW_COUNT;
    EXIT WHEN n = 0;
    COMMIT;
    PERFORM pg_sleep(0.05);
  END LOOP;
END;
$$;

-- No lock_timeout for the index build: CREATE INDEX CONCURRENTLY that times
-- out leaves an INVALID index behind, which IF NOT EXISTS would then skip.
RESET lock_timeout;

-- Title/author search. Must match the expression in listPuzzles exactly for
-- the planner to use it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS puzzles_list_title_author_trgm
  ON puzzles USING gin (
    (COALESCE(title_override, title_raw) || ' ' || COALESCE(author_override, author_raw)) gin_trgm_ops
  );

-- Verification: every *_mismatch and not_backfilled count must be 0 before
-- deploying the code that reads these columns. Comparisons are CASE-guarded
-- like the trigger, so a malformed row is counted in `malformed`, not raised
-- as an error (production had none when this was written).
SELECT
  count(*) FILTER (WHERE list_cols_version IS DISTINCT FROM 1) AS not_backfilled,
  count(*) FILTER (WHERE title_raw IS DISTINCT FROM content->'info'->>'title'
                      OR author_raw IS DISTINCT FROM content->'info'->>'author'
                      OR title_override IS DISTINCT FROM content->'info'->>'titleOverride'
                      OR author_override IS DISTINCT FROM content->'info'->>'authorOverride'
                      OR info IS DISTINCT FROM content->'info') AS text_mismatch,
  count(*) FILTER (WHERE grid_rows IS DISTINCT FROM
                           CASE WHEN jsonb_typeof(content->'grid') = 'array'
                                THEN jsonb_array_length(content->'grid') END
                      OR grid_cols IS DISTINCT FROM
                           CASE WHEN jsonb_typeof(content->'grid'->0) = 'array'
                                THEN jsonb_array_length(content->'grid'->0) END) AS grid_mismatch,
  count(*) FILTER (WHERE contest IS DISTINCT FROM
                           CASE WHEN jsonb_typeof(content->'contest') = 'boolean'
                                THEN (content->'contest')::boolean END
                         AND (content->'contest' IS NULL
                              OR jsonb_typeof(content->'contest') = 'boolean')) AS contest_mismatch,
  count(*) FILTER (WHERE jsonb_typeof(content->'grid') IS DISTINCT FROM 'array'
                      OR jsonb_typeof(content->'grid'->0) IS DISTINCT FROM 'array'
                      OR (content->'contest' IS NOT NULL
                          AND jsonb_typeof(content->'contest') <> 'boolean')) AS malformed
FROM puzzles;
