-- create_guest_keys.sql
-- One row per guest id (dfac_id): a SHA-256 hash of the secret the browser
-- holding that id keeps next to it (src/localAuth.js getLocalSecret).
--
-- A guest id is public: it is the player id on every game event, so every
-- co-player sees it. The secret is what proves a request comes from the
-- browser that holds the id. The server records the first secret it sees for
-- an id (server/model/guest_keys.ts) and from then on accepts only that one,
-- for /auth/link-identity and for a guest's /record_solve.
--
-- Idempotent. Safe to run on a live database: a new, empty table.

CREATE TABLE IF NOT EXISTS guest_keys (
    dfac_id text PRIMARY KEY,
    secret_hash bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.guest_keys
    OWNER to dfacadmin;

GRANT ALL ON TABLE public.guest_keys TO dfacadmin;
