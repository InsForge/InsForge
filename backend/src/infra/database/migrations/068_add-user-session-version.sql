-- Migration 068: Add auth.users.session_version
--
-- Refresh tokens carry the version the user had when the session was created and are
-- accepted only while it still matches. Raising the version ends every earlier session of
-- that user. A counter is used rather than a timestamp because token times only have
-- one-second precision, and because a sign-in that is still running carries the version it
-- read together with the credential, so it cannot outlive a change made in the meantime.
--
-- Tokens issued before this migration carry no version and count as 0, the default, so
-- nobody is signed out by the upgrade.

ALTER TABLE auth.users
  ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0;
