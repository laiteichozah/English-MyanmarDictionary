-- ============================================================
-- 0001 · Core dictionary schema (the "Lexica" model of the Mara dictionary, for English ⇄ Myanmar)
--
--   languages      1 = English, 2 = Myanmar (ids are used by the Worker: see LANG_ID in src/lib.mjs)
--   concepts       one row ties an English entry to its Myanmar entries (the translation equivalence)
--   entries        a headword in one language; English entries own the meanings
--   meanings       one sense: part of speech + English definition (+ usage note)
--   examples       example sentences of a meaning, with an optional Myanmar translation
--   translations   the Myanmar word(s) of a meaning, the preferred one first
--   relationships  synonym / antonym between two English entries
--   pronunciations IPA (and, later, audio) of an English entry
--
-- An English word with two parts of speech ("work": noun, verb) is two entries, each with its own concept.
-- Every Myanmar translation of a concept is also an entry (language 2), so a Myanmar word can be looked up.
--
-- Only rows with status = 'approved' are ever shown by the public API.
-- ============================================================

CREATE TABLE IF NOT EXISTS languages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT NOT NULL UNIQUE,
  iso639_3    TEXT,
  name        TEXT NOT NULL,
  native_name TEXT,
  script      TEXT DEFAULT 'Latn',
  direction   TEXT DEFAULT 'ltr',
  is_active   INTEGER DEFAULT 1
);

INSERT OR IGNORE INTO languages (id, code, iso639_3, name, native_name, script, direction, is_active) VALUES
  (1, 'en', 'eng', 'English', 'English', 'Latn', 'ltr', 1),
  (2, 'my', 'mya', 'Myanmar', 'မြန်မာ',   'Mymr', 'ltr', 1);

CREATE TABLE IF NOT EXISTS concepts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS entries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid        TEXT NOT NULL UNIQUE,
  headword    TEXT NOT NULL,
  language_id INTEGER NOT NULL REFERENCES languages(id),
  concept_id  INTEGER NOT NULL REFERENCES concepts(id),
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'archived')),
  created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TEXT,
  approved_at TEXT
);

CREATE TABLE IF NOT EXISTS meanings (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid           TEXT NOT NULL UNIQUE,
  entry_id       INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  part_of_speech TEXT NOT NULL,
  definition     TEXT NOT NULL,
  usage_note     TEXT,
  display_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS examples (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  meaning_id          INTEGER NOT NULL REFERENCES meanings(id) ON DELETE CASCADE,
  language_id         INTEGER NOT NULL REFERENCES languages(id),
  sentence            TEXT NOT NULL,
  translated_sentence TEXT,
  display_order       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS translations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  meaning_id   INTEGER NOT NULL REFERENCES meanings(id) ON DELETE CASCADE,
  language_id  INTEGER NOT NULL REFERENCES languages(id),
  translation  TEXT NOT NULL,
  is_preferred INTEGER NOT NULL DEFAULT 0,
  notes        TEXT
);

CREATE TABLE IF NOT EXISTS relationships (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  source_entry_id   INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  target_entry_id   INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  relationship_type TEXT NOT NULL CHECK (relationship_type IN ('synonym', 'antonym')),
  display_order     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pronunciations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id   INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  ipa        TEXT,
  audio_url  TEXT,
  accent     TEXT,
  is_default INTEGER NOT NULL DEFAULT 1
);

-- (language, headword) is how every public lookup starts. NOCASE only folds ASCII, so Myanmar compares as plain code points.
CREATE INDEX IF NOT EXISTS idx_entries_lang_headword ON entries (language_id, headword COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_entries_concept       ON entries (concept_id, language_id);
CREATE INDEX IF NOT EXISTS idx_entries_status        ON entries (status);
CREATE INDEX IF NOT EXISTS idx_meanings_entry        ON meanings (entry_id, display_order);
CREATE INDEX IF NOT EXISTS idx_examples_meaning      ON examples (meaning_id, display_order);
CREATE INDEX IF NOT EXISTS idx_translations_meaning  ON translations (meaning_id, language_id);
CREATE INDEX IF NOT EXISTS idx_relationships_source  ON relationships (source_entry_id);
CREATE INDEX IF NOT EXISTS idx_pronunciations_entry  ON pronunciations (entry_id);

-- Full-text index of the ENGLISH headwords (word-prefix search: "go" finds "go out"). Myanmar is not indexed here: the
-- default FTS5 tokenizer splits Burmese words at their vowel signs, so Myanmar is searched by prefix on the index above.
CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(headword, content = 'entries', content_rowid = 'id');

CREATE TRIGGER IF NOT EXISTS trg_entries_fts_insert AFTER INSERT ON entries WHEN NEW.language_id = 1 BEGIN
  INSERT INTO entries_fts (rowid, headword) VALUES (NEW.id, NEW.headword);
END;
CREATE TRIGGER IF NOT EXISTS trg_entries_fts_delete AFTER DELETE ON entries WHEN OLD.language_id = 1 BEGIN
  INSERT INTO entries_fts (entries_fts, rowid, headword) VALUES ('delete', OLD.id, OLD.headword);
END;
CREATE TRIGGER IF NOT EXISTS trg_entries_fts_update AFTER UPDATE OF headword, language_id ON entries BEGIN
  INSERT INTO entries_fts (entries_fts, rowid, headword) SELECT 'delete', OLD.id, OLD.headword WHERE OLD.language_id = 1;
  INSERT INTO entries_fts (rowid, headword) SELECT NEW.id, NEW.headword WHERE NEW.language_id = 1;
END;
