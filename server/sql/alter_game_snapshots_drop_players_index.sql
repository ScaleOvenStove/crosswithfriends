-- alter_game_snapshots_drop_players_index.sql
-- Drop game_snapshots_players_idx, the GIN index over the keys of
-- snapshot->'users'.
--
-- It let the puzzle status queries find a player's solved games after the
-- archive job deleted their events. game_players (create_game_players.sql)
-- now records every player of every game, solved or not, and the readers use
-- it instead. Matching through the index was fast, but each hit then read a
-- random snapshot heap page, which made the status badges slower, not faster.
-- The index also makes saving a snapshot fail when its users field is not an
-- object ('strict $.keyvalue()' raises on anything else).
-- Prod (Dec 2026): 46 MB.
--
-- Online and idempotent: DROP INDEX CONCURRENTLY takes no lock that blocks
-- reads or writes. Run with psql in autocommit (the default for `psql -f`),
-- not inside a transaction block.
--
-- Usage:  psql -f server/sql/alter_game_snapshots_drop_players_index.sql
-- Run only after the backend that reads game_players is deployed and
-- server/sql/backfill_game_players.sql has run; until then the old backend
-- still queries this index.

DROP INDEX CONCURRENTLY IF EXISTS public.game_snapshots_players_idx;

-- Verification: no rows.
SELECT c.relname AS index
FROM pg_class c
WHERE c.relname = 'game_snapshots_players_idx';
