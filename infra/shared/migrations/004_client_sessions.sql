-- 004_client_sessions.sql
-- Migration: several independent sessions per player (web / launcher / mobile).
--
-- Before this migration a successful login invalidated every previous token
-- ("strict single-session policy"), so signing in from the launcher logged the
-- player out of the website and vice versa. Sessions are now independent and
-- carry the client that created them.
--
-- New columns:
--   client_type    'web' | 'launcher' | 'mobile' (default 'web')
--   device_id      browser fingerprint / launcher HWID
--   last_active_at timestamp of the last request made with this token
--   ip_hash        truncated SHA-256 of the client IP (security only)
--   session_id     public identifier used by /auth/sessions/list
--                  (the raw token is never returned by the list endpoint)
--
-- SQLite has no "ADD COLUMN IF NOT EXISTS", so run this file exactly once
-- against an existing database (Cloudflare Dashboard -> D1 -> escapebook-db
-- -> Console, one statement at a time, or):
--
--   npx wrangler d1 execute escapebook-db --remote \
--     --file=infra/shared/migrations/004_client_sessions.sql
--
-- Fresh databases can use infra/shared/schema.sql instead (it already contains
-- the final table shape). Apply this migration BEFORE deploying the new
-- worker: until it runs, the worker keeps the old single-row behaviour.

ALTER TABLE sessions ADD COLUMN client_type TEXT NOT NULL DEFAULT 'web';
ALTER TABLE sessions ADD COLUMN device_id TEXT;
ALTER TABLE sessions ADD COLUMN last_active_at INTEGER;
ALTER TABLE sessions ADD COLUMN ip_hash TEXT;
ALTER TABLE sessions ADD COLUMN session_id TEXT;

-- Existing sessions stay signed in: they are treated as web sessions that were
-- last active when they were created. device_id stays NULL (the browser that
-- created them is unknown), as required by the migration task.
UPDATE sessions SET client_type = 'web' WHERE client_type IS NULL OR client_type = '';
UPDATE sessions SET last_active_at = COALESCE(created_at, strftime('%s','now'))
WHERE last_active_at IS NULL;
UPDATE sessions SET session_id = lower(hex(randomblob(8))) WHERE session_id IS NULL;

-- Public session id must be unique; SQLite allows several NULLs in a UNIQUE
-- index, so partially migrated rows do not break this statement.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(session_id);

-- Lookup used by /auth/sessions/list and by the 10-session cap.
CREATE INDEX IF NOT EXISTS idx_sessions_active
    ON sessions(mc_nickname, is_valid, expires_at);
