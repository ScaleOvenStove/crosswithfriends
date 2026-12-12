-- Indexes for the "your games" / in-progress games query
-- (getInProgressGames in server/model/puzzle_solve.ts).
--
-- That query needs one row per game the user took part in, with their latest
-- activity in it. It used to get there by reading every event the user ever
-- wrote — twice, once by uid and once by params.id — and aggregating. Every
-- keystroke is an event, so that is tens of thousands of scattered heap rows
-- to keep 20 games: mean 264 ms over 7k calls, the most expensive query per
-- call in production.
--
-- 1) game_events_uid_gid_ts_idx (uid, gid, ts DESC NULLS LAST)
--    Within one uid, entries are grouped by gid with the latest ts first. The
--    query reads the first entry of each gid and skips to the next gid: one
--    index probe per game instead of one heap row per event. DESC NULLS LAST
--    makes that first entry equal MAX(ts), NULLs included.
--
-- 2) game_events_payload_id_mismatch_idx, partial
--    The params.id lookup only matters for rows whose uid is not the same
--    value (addGameEvent writes uid = params.id; older rows may have no uid).
--    This index holds only those rows, so on current data it is close to
--    empty and costs an insert nothing beyond evaluating the predicate.
--
-- Online: both are built CONCURRENTLY — no lock that blocks reads or writes
-- on game_events. There is no backfill, so nothing to batch. The second build
-- evaluates event_payload->'params'->>'id' for every row, which de-TOASTs the
-- old, large create events; expect it to be the slower of the two.
--
-- Run with psql in autocommit (the default for `psql -f`), not inside a
-- transaction block: CREATE INDEX CONCURRENTLY cannot run in one.
--
-- Idempotent: safe to re-run. A CONCURRENTLY build that is interrupted leaves
-- an INVALID index behind, which IF NOT EXISTS would then skip forever, so
-- any invalid leftover is dropped first.
--
-- Order on an existing database:
--   1) run this file (old code is unaffected by the new indexes)
--   2) check the verification query at the end shows both as valid
--   3) deploy the code. It probes for these indexes and keeps using the old
--      query until both are valid, so deploying first is safe, just not fast.
--
-- Follow-up, not done here: game_events_uid_idx (uid) is now a prefix of
-- index 1 and can be dropped once this has been live for a while.

-- The role's default statement_timeout would cancel a long index build.
SET statement_timeout = 0;
-- Waiting on a lock is fine for a CONCURRENTLY build, but never indefinitely
-- for the DROP of a leftover.
SET lock_timeout = '30s';

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %I.%I', n.nspname, c.relname)
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN ('game_events_uid_gid_ts_idx', 'game_events_payload_id_mismatch_idx')
  AND NOT i.indisvalid
\gexec

SET lock_timeout = 0;

CREATE INDEX CONCURRENTLY IF NOT EXISTS game_events_uid_gid_ts_idx
  ON public.game_events (uid, gid, ts DESC NULLS LAST);

CREATE INDEX CONCURRENTLY IF NOT EXISTS game_events_payload_id_mismatch_idx
  ON public.game_events (((event_payload->'params'->>'id')), gid, ts)
  WHERE uid IS DISTINCT FROM (event_payload->'params'->>'id');

-- Verification: expect two rows, both valid = t.
SELECT c.relname AS index, i.indisvalid AS valid, pg_size_pretty(pg_relation_size(c.oid)) AS size
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relname IN ('game_events_uid_gid_ts_idx', 'game_events_payload_id_mismatch_idx')
ORDER BY c.relname;
