-- Named puzzle-list searches a signed-in user saved for one-click reuse.
-- filter holds the list page's whole filter state (search text, sort, rating
-- floor and the status/size/type/day toggles); the API validates its shape.
CREATE TABLE IF NOT EXISTS saved_searches (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  filter JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One name per user, case-insensitively, and the list query's order.
CREATE UNIQUE INDEX IF NOT EXISTS saved_searches_user_name_idx ON saved_searches (user_id, lower(name));
CREATE INDEX IF NOT EXISTS saved_searches_user_created_idx ON saved_searches (user_id, created_at);

-- When this runs as a superuser, the app role needs explicit access to the
-- table and to the id sequence that BIGSERIAL created.
GRANT ALL ON TABLE public.saved_searches TO dfacadmin;
GRANT USAGE, SELECT ON SEQUENCE public.saved_searches_id_seq TO dfacadmin;
