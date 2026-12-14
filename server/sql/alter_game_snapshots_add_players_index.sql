-- alter_game_snapshots_add_players_index.sql
-- Index the players of each solved game (the keys of snapshot->'users').
--
-- The archive job deletes every non-create event of a solved game, and the
-- create event carries no player id, so after the nightly run nothing in
-- game_events says who played. The puzzle status queries in
-- server/model/user_games.ts found a player's games only through game_events,
-- so a solved puzzle's "Complete" badge vanished the day after the solve: for
-- guests everywhere, and for signed-in users on the homepage. Those queries
-- now also match the snapshot's players, which this index serves. It also
-- restores the badge for games archived before the fix.
--
-- The expression must stay identical to SNAPSHOT_PLAYERS_SQL in
-- user_games.ts (with the table alias dropped) or the planner won't use it.
-- jsonb_path_query_array is IMMUTABLE, so it is allowed in an index.
-- Prod (Dec 2026): 1.93M snapshots, 1.34 players each; expect ~300 MB.
--
-- Online and idempotent: CREATE INDEX CONCURRENTLY takes no lock that blocks
-- reads or writes. Run with psql in autocommit (the default for `psql -f`),
-- not inside a transaction block. A CONCURRENTLY build that fails leaves an
-- INVALID index behind, which IF NOT EXISTS would then skip, so drop one first.
--
-- Usage:  psql -f server/sql/alter_game_snapshots_add_players_index.sql
-- Run before deploying the backend that queries it: without the index those
-- queries seq-scan game_snapshots.

SET statement_timeout = 0;

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %I.%I', n.nspname, c.relname)
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname = 'game_snapshots_players_idx'
  AND NOT i.indisvalid
\gexec

CREATE INDEX CONCURRENTLY IF NOT EXISTS game_snapshots_players_idx
  ON public.game_snapshots USING gin (jsonb_path_query_array(snapshot->'users', 'strict $.keyvalue().key'));

-- Verification: valid must be t.
SELECT c.relname AS index, i.indisvalid AS valid, pg_size_pretty(pg_relation_size(c.oid)) AS size
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relname = 'game_snapshots_players_idx';
