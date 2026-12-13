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
--    Holds everything the uid lookup needs (gid and ts), grouped by gid
--    within a uid, so MAX(ts) per gid is an index-only scan of the user's
--    entries instead of one scattered heap row per event. The query does not
--    depend on the ts direction; it is DESC NULLS LAST because that is how the
--    index was first created, and the first entry of each gid is then MAX(ts).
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
--   3) deploy the code. Without these indexes the query reads the heap
--      through game_events_uid_idx and game_events_payload_id_idx, about 1.4x
--      the old query's time, so run this file first where you can; the other
--      order is slower, not broken.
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
