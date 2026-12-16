-- psql < create_game_players.sql
--
-- One row per (player, game): which games each dfac_id took part in, the
-- puzzle, whether the game is solved and when the player was last active in
-- it. The puzzle status badges, a player's games for one puzzle and the
-- in-progress list all ask "which games did these dfac_ids play?". Answering
-- that from game_events meant reading every event a player ever wrote (every
-- keystroke is an event), and after the archive job strips a solved game's
-- events, from the snapshot table's players index plus one scattered heap
-- read per solved game. This table answers it from one index.
--
-- Written by the server, never from client-supplied state:
--   - addGameEvent (server/model/game.ts) inserts the row on a player's first
--     persisted event in a game and refreshes last_activity at most every
--     few minutes after that;
--   - saveGameSnapshot (server/model/game_snapshot.ts) marks every player of
--     the game solved.
-- Rows outlive the archive job's deletion of a game's events, which is the
-- point: after the archive nothing else records who played.
--
-- Existing data: server/sql/backfill_game_players.sql (idempotent).
--
-- dfac_id is the uid game_events carries (event.user || params.id), not a
-- users.id: a signed-in user's games are those of every dfac_id
-- user_identity_map links to them, as in the queries this replaces.
-- last_activity is timestamp without time zone, like game_events.ts.

CREATE TABLE IF NOT EXISTS game_players
(
    dfac_id text NOT NULL,
    gid text NOT NULL,
    pid text,
    solved boolean NOT NULL DEFAULT false,
    last_activity timestamp without time zone NOT NULL,
    -- INCLUDE carries every column the readers need, so each lookup is an
    -- index-only scan of one player's entries, with no heap reads.
    PRIMARY KEY (dfac_id, gid) INCLUDE (pid, solved, last_activity)
);

ALTER TABLE public.game_players
    OWNER to dfacadmin;

GRANT ALL ON TABLE public.game_players TO dfacadmin;
