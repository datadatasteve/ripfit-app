-- Migration 039 (Phase 1C-1): trainer access.
--
-- Additive only: new tables, and new columns with defaults or nullable.
-- Nothing is dropped or renamed, and no existing row changes value. The 1B-2
-- code keeps working against it. Safe to re-run.
--
--  1. Trainer flag on users (set by admins only).
--  2. Invite links (trainer → client, including new accounts; client → trainer).
--  3. Trainer-client relationships with declared and enabled data categories.
--  4. Access log (who read which category of whose data, and when).
--  5. In-app notifications.
--  6. Log of setting changes a trainer made for a client.
--  7. Retained anonymized copies and their 30-day deletion clock.

-- ── 1. Trainer flag ──────────────────────────────────────────────────────────
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_trainer BOOLEAN NOT NULL DEFAULT FALSE;
-- The invite a user's account was created through (a trainer's link), if any.
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_via_invite_id INTEGER;

-- ── 2. Invite links ──────────────────────────────────────────────────────────
-- kind 'client': made by a trainer, for a client (an existing user, or a new
-- account created from the link); categories are declared here.
-- kind 'trainer': made by a client, for a trainer, who declares the
-- categories on accepting; the client then accepts them.
-- Only a SHA-256 hash of the token is stored; the token is shown once.
CREATE TABLE IF NOT EXISTS trainer_invites (
  id                 SERIAL PRIMARY KEY,
  created_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL,
  token_hash         TEXT NOT NULL UNIQUE,
  categories         TEXT[],
  note               TEXT,
  expires_at         TIMESTAMPTZ NOT NULL,
  used_at            TIMESTAMPTZ,
  used_by_user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  cancelled_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT trainer_invites_kind_allowed CHECK (kind IN ('client', 'trainer')),
  CONSTRAINT trainer_invites_categories_allowed CHECK (
    categories IS NULL OR (cardinality(categories) > 0 AND categories <@ ARRAY['workout', 'nutrition', 'body_composition']::TEXT[]))
);
CREATE INDEX IF NOT EXISTS idx_trainer_invites_creator ON trainer_invites (created_by_user_id);

-- ── 3. Relationships ─────────────────────────────────────────────────────────
-- status: pending (waiting for the client to accept the declared categories),
-- active, declined, revoked (by the client). categories_requested = what the
-- trainer declared and the client accepted; categories_enabled = the subset
-- the trainer keeps switched on.
CREATE TABLE IF NOT EXISTS trainer_client_relationships (
  id                    SERIAL PRIMARY KEY,
  trainer_user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status                TEXT NOT NULL DEFAULT 'pending',
  initiated_by          TEXT NOT NULL,
  invite_id             INTEGER REFERENCES trainer_invites(id) ON DELETE SET NULL,
  categories_requested  TEXT[] NOT NULL,
  categories_enabled    TEXT[] NOT NULL,
  created_at            TIMESTAMPTZ DEFAULT NOW(),
  accepted_at           TIMESTAMPTZ,
  declined_at           TIMESTAMPTZ,
  revoked_at            TIMESTAMPTZ,
  revoke_message        TEXT,
  updated_at            TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT tcr_status_allowed CHECK (status IN ('pending', 'active', 'declined', 'revoked')),
  CONSTRAINT tcr_initiated_by_allowed CHECK (initiated_by IN ('trainer', 'client')),
  CONSTRAINT tcr_not_self CHECK (trainer_user_id <> client_user_id),
  CONSTRAINT tcr_categories_allowed CHECK (
    cardinality(categories_requested) > 0
    AND categories_requested <@ ARRAY['workout', 'nutrition', 'body_composition']::TEXT[]
    AND categories_enabled <@ categories_requested)
);
-- At most one open (pending or active) relationship per trainer and client.
CREATE UNIQUE INDEX IF NOT EXISTS uq_tcr_open_pair
  ON trainer_client_relationships (trainer_user_id, client_user_id) WHERE status IN ('pending', 'active');
CREATE INDEX IF NOT EXISTS idx_tcr_client ON trainer_client_relationships (client_user_id, status);
CREATE INDEX IF NOT EXISTS idx_tcr_trainer ON trainer_client_relationships (trainer_user_id, status);

-- ── 4. Access log ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS trainer_access_log (
  id                BIGSERIAL PRIMARY KEY,
  relationship_id   INTEGER REFERENCES trainer_client_relationships(id) ON DELETE SET NULL,
  trainer_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  client_user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
  category          TEXT NOT NULL,
  action            TEXT NOT NULL,             -- read | export | settings
  path              TEXT,
  accessed_at       TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trainer_access_log_client ON trainer_access_log (client_user_id, accessed_at);

-- ── 5. Notifications (in-app only) ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS notifications (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT,
  data        JSONB,
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  read_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications (user_id) WHERE read_at IS NULL;

-- ── 6. Settings a trainer changed for a client ───────────────────────────────
CREATE TABLE IF NOT EXISTS trainer_setting_changes (
  id                SERIAL PRIMARY KEY,
  relationship_id   INTEGER REFERENCES trainer_client_relationships(id) ON DELETE SET NULL,
  trainer_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  client_user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  setting           TEXT NOT NULL,
  old_value         TEXT,
  new_value         TEXT,
  changed_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trainer_setting_changes_client ON trainer_setting_changes (client_user_id, changed_at);

-- ── 7. Retained anonymized copies and the 30-day clock ───────────────────────
-- Made on revoke and on trainer export. data holds the anonymized copy (no
-- names, email, free text or other identifiers; see the 1C-1 results). The
-- copy is not linked to the client's user id. When delete_after passes, data
-- is deleted and the row stays as a dated record without content.
CREATE TABLE IF NOT EXISTS retained_client_copies (
  id                SERIAL PRIMARY KEY,
  relationship_id   INTEGER REFERENCES trainer_client_relationships(id) ON DELETE SET NULL,
  trainer_user_id   INTEGER REFERENCES users(id) ON DELETE CASCADE,
  subject_label     TEXT NOT NULL,
  reason            TEXT NOT NULL,
  categories        TEXT[] NOT NULL,
  data              JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delete_after      TIMESTAMPTZ NOT NULL,
  reminders_sent    INTEGER[] NOT NULL DEFAULT '{}',
  deleted_at        TIMESTAMPTZ,
  CONSTRAINT retained_reason_allowed CHECK (reason IN ('revoke', 'export', 'deletion'))
);
CREATE INDEX IF NOT EXISTS idx_retained_copies_trainer ON retained_client_copies (trainer_user_id);
CREATE INDEX IF NOT EXISTS idx_retained_copies_open ON retained_client_copies (delete_after) WHERE deleted_at IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_created_via_invite_fkey') THEN
    ALTER TABLE users ADD CONSTRAINT users_created_via_invite_fkey
      FOREIGN KEY (created_via_invite_id) REFERENCES trainer_invites(id) ON DELETE SET NULL;
  END IF;
END $$;
