-- psql -v ON_ERROR_STOP=1 -f backfill_game_players.sql
--
-- Fills game_players (create_game_players.sql) from existing data. Run once
-- after the table exists and the code that maintains it is deployed, so that
-- nothing played between the backfill and the deploy is missed.
--
-- Idempotent: every step is an upsert that only ever adds rows, sets solved,
-- moves last_activity forward or fills a missing pid. It merges cleanly with
-- rows the live server writes while it runs, and re-running it repairs rows a
-- best-effort live write missed.
--
-- Not inside a transaction: every step commits per batch (COMMIT in a DO block
-- needs autocommit, psql's default). Don't run it with --single-transaction.
--
-- Steps:
--   1. games with events, by game_events.uid
--   2. games with events, by params.id where it differs from uid (old rows
--      written before uid was populated; game_events_payload_id_mismatch_idx)
--   3. solved games, by the players in their snapshot. For games the archive
--      job has already stripped this is the only record of who played. The
--      users map came from the solving client; the status queries have trusted
--      it the same way since game_snapshots_players_idx. New solves don't rely
--      on it (markGamePlayersSolved takes players from game_events).

SET statement_timeout = 0;

\echo 1-2. game_events players, in batches of 2000 games
-- Batched by gid (keyset over game_events_gid_ts_idx) and committed per batch
-- for the same reason as step 3: an upsert holds its rows' locks until it
-- commits, and the live server's upkeep writes to these same rows. Short
-- batches keep any such wait to a moment.
DO $$
DECLARE
  last_gid text := '';
  batch_last text;
  n bigint;
  total bigint := 0;
BEGIN
  LOOP
    SELECT max(gid) INTO batch_last
    FROM (SELECT DISTINCT gid FROM game_events WHERE gid > last_gid ORDER BY gid LIMIT 2000) b;
    EXIT WHEN batch_last IS NULL;

    -- 1. by game_events.uid
    INSERT INTO game_players (dfac_id, gid, pid, solved, last_activity)
    SELECT e.uid, e.gid, COALESCE(ce.pid, gs.pid), gs.gid IS NOT NULL, e.last_ts
    FROM (
      SELECT uid, gid, MAX(ts) AS last_ts
      FROM game_events
      WHERE gid > last_gid AND gid <= batch_last
        AND uid IS NOT NULL AND uid <> '' AND length(uid) <= 128 AND ts IS NOT NULL
      GROUP BY uid, gid
    ) e
    LEFT JOIN LATERAL (
      SELECT event_payload->'params'->>'pid' AS pid FROM game_events
      WHERE gid = e.gid AND event_type = 'create' ORDER BY ts ASC LIMIT 1
    ) ce ON true
    LEFT JOIN game_snapshots gs ON gs.gid = e.gid
    ON CONFLICT (dfac_id, gid) DO UPDATE SET
      solved = game_players.solved OR EXCLUDED.solved,
      last_activity = GREATEST(game_players.last_activity, EXCLUDED.last_activity),
      pid = COALESCE(game_players.pid, EXCLUDED.pid);
    GET DIAGNOSTICS n = ROW_COUNT;
    total := total + n;

    -- 2. by params.id where it differs from uid
    INSERT INTO game_players (dfac_id, gid, pid, solved, last_activity)
    SELECT e.dfac_id, e.gid, COALESCE(ce.pid, gs.pid), gs.gid IS NOT NULL, e.last_ts
    FROM (
      SELECT event_payload->'params'->>'id' AS dfac_id, gid, MAX(ts) AS last_ts
      FROM game_events
      WHERE gid > last_gid AND gid <= batch_last
        AND uid IS DISTINCT FROM (event_payload->'params'->>'id')
        AND (event_payload->'params'->>'id') <> '' AND length(event_payload->'params'->>'id') <= 128
        AND ts IS NOT NULL
      GROUP BY 1, 2
    ) e
    LEFT JOIN LATERAL (
      SELECT event_payload->'params'->>'pid' AS pid FROM game_events
      WHERE gid = e.gid AND event_type = 'create' ORDER BY ts ASC LIMIT 1
    ) ce ON true
    LEFT JOIN game_snapshots gs ON gs.gid = e.gid
    ON CONFLICT (dfac_id, gid) DO UPDATE SET
      solved = game_players.solved OR EXCLUDED.solved,
      last_activity = GREATEST(game_players.last_activity, EXCLUDED.last_activity),
      pid = COALESCE(game_players.pid, EXCLUDED.pid);
    GET DIAGNOSTICS n = ROW_COUNT;
    total := total + n;

    COMMIT;
    RAISE NOTICE 'events through %: % rows so far', batch_last, total;
    last_gid := batch_last;
  END LOOP;
END
$$;

\echo 3. game_snapshots players, in batches of 5000 games
-- Keyset over the primary key, so each batch reads only its own rows. Reading
-- the users map detoasts each snapshot (the bulk of the table's 5 GB), which
-- is why this commits as it goes instead of holding one long transaction.
DO $$
DECLARE
  last_gid text := '';
  batch_last text;
  n bigint;
  total bigint := 0;
BEGIN
  LOOP
    SELECT max(gid) INTO batch_last
    FROM (SELECT gid FROM game_snapshots WHERE gid > last_gid ORDER BY gid LIMIT 5000) b;
    EXIT WHEN batch_last IS NULL;

    INSERT INTO game_players (dfac_id, gid, pid, solved, last_activity)
    SELECT k.dfac_id, gs.gid, gs.pid, true,
           COALESCE(gs.created_at AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')
    FROM game_snapshots gs
    -- jsonb_object_keys raises on a non-object, so feed it '{}' instead.
    CROSS JOIN LATERAL jsonb_object_keys(
      CASE WHEN jsonb_typeof(gs.snapshot->'users') = 'object' THEN gs.snapshot->'users' ELSE '{}'::jsonb END
    ) AS k(dfac_id)
    WHERE gs.gid > last_gid AND gs.gid <= batch_last
      AND k.dfac_id <> '' AND length(k.dfac_id) <= 128
    ON CONFLICT (dfac_id, gid) DO UPDATE SET
      solved = true,
      last_activity = GREATEST(game_players.last_activity, EXCLUDED.last_activity),
      pid = COALESCE(game_players.pid, EXCLUDED.pid);
    GET DIAGNOSTICS n = ROW_COUNT;
    total := total + n;
    COMMIT;
    RAISE NOTICE 'snapshots through %: % rows (% total)', batch_last, n, total;
    last_gid := batch_last;
  END LOOP;
END
$$;

ANALYZE game_players;

\echo Result
SELECT count(*) AS rows, count(*) FILTER (WHERE solved) AS solved, count(*) FILTER (WHERE pid IS NULL) AS no_pid,
       count(DISTINCT dfac_id) AS players,
       pg_size_pretty(pg_total_relation_size('game_players')) AS size
FROM game_players;
