-- ============================================================
-- 0002 · What visitors send in: word suggestions, feedback, and the rate-limit counters that protect both.
-- Nothing here is ever shown publicly. Review the rows with `npm run db:inbox` (or the D1 console).
-- ============================================================

CREATE TABLE IF NOT EXISTS suggestions (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  source_word          TEXT NOT NULL,
  source_lang          TEXT NOT NULL CHECK (source_lang IN ('en', 'my')),
  english_word         TEXT,
  myanmar_word         TEXT,
  suggested_definition TEXT NOT NULL,
  suggested_example    TEXT,
  notes                TEXT,
  submitter_name       TEXT,
  submitter_email      TEXT,
  status               TEXT NOT NULL DEFAULT 'new',
  created_at           TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_suggestions_status ON suggestions (status, created_at DESC);

CREATE TABLE IF NOT EXISTS feedback (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  subject         TEXT NOT NULL,
  message         TEXT NOT NULL,
  email           TEXT,
  reply_requested INTEGER NOT NULL DEFAULT 0,
  country         TEXT,
  status          TEXT NOT NULL DEFAULT 'new',
  created_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback (status, created_at DESC);

-- Fixed-window counters. `key` is a salted hash of the visitor's IP address, never the address itself.
CREATE TABLE IF NOT EXISTS rate_limits (
  key          TEXT NOT NULL,
  bucket       TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key, bucket)
);
