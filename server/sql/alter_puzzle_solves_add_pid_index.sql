-- alter_puzzle_solves_add_pid_index.sql
-- Index puzzle_solves by pid for refreshPuzzleSolveStats (server/model/puzzle.ts).
--
-- recordSolve recomputes a puzzle's median solve time on every solve:
--   SELECT MAX(time_taken_to_solve) FROM puzzle_solves WHERE pid = $1 ... GROUP BY gid
-- The only indexes that start with pid are partial (split on user_id IS NULL /
-- IS NOT NULL), so the planner can't use either for a pid-only filter and
-- scans the whole table instead. In production (Dec 2026, 7.3M rows) that was
-- a parallel seq scan reading ~65k buffers to find ~240 rows: 540 ms mean over
-- 12.7k calls, the most expensive statement on the database by total time.
-- It also runs while recordSolve holds the puzzle row FOR UPDATE, so
-- concurrent solves of the same puzzle queued behind it.
--
-- (pid, gid) hands the GROUP BY its rows already in order; INCLUDE
-- time_taken_to_solve lets it be answered by an index-only scan.
--
-- Online and idempotent: CREATE INDEX CONCURRENTLY takes no lock that blocks
-- reads or writes. Run with psql in autocommit (the default for `psql -f`),
-- not inside a transaction block. A CONCURRENTLY build that fails leaves an
-- INVALID index behind, which IF NOT EXISTS would then skip, so drop one first.
--
-- Usage:  psql -f server/sql/alter_puzzle_solves_add_pid_index.sql
-- No code change depends on it; it can run before or after any deploy.

SET statement_timeout = 0;

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %I.%I', n.nspname, c.relname)
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname = 'puzzle_solves_pid_gid_time_idx'
  AND NOT i.indisvalid
\gexec

CREATE INDEX CONCURRENTLY IF NOT EXISTS puzzle_solves_pid_gid_time_idx
  ON public.puzzle_solves (pid, gid) INCLUDE (time_taken_to_solve);

-- Verification: valid must be t.
SELECT c.relname AS index, i.indisvalid AS valid, pg_size_pretty(pg_relation_size(c.oid)) AS size
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relname = 'puzzle_solves_pid_gid_time_idx';
