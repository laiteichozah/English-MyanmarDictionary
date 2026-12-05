-- ============================================================
-- 0003 · The dictionary itself: the words of the source dictionary, the Myanmar terms they can be found by, and the phrasebook.
--
-- Designed for D1's free plan (100,000 row writes and 5,000,000 row reads a day; every index entry counts as a write):
--   * Every table is WITHOUT ROWID: the primary key IS the table, so a row costs ONE write and there is no second index.
--   * Nothing is counted by scanning. The statistics, the number of words per letter, and where each page of the A–Z lists
--     starts are computed when the data is imported and stored in dict_meta / dict_guides.
--   * The part-of-speech tags in a definition are not stored apart: the API reads them from the text (src/definition.mjs).
--
-- The tables of 0001 (the sample "Lexica" model) are left alone: the live site keeps answering from them until the new tables
-- are loaded and the new Worker is deployed. 0004 then removes them.
-- ============================================================

-- One row per entry of the source dictionary: a headword, or a phrase, idiom or inflected form ("go", "go away", "went").
-- `word` sorts and compares without regard to ASCII letter case; `docid` (the source's own id) tells apart the entries that
-- differ only in case ("AIDS" the abbreviation, "aids" the plural).
CREATE TABLE IF NOT EXISTS dict_words (
  word       TEXT    NOT NULL COLLATE NOCASE,
  docid      INTEGER NOT NULL,
  definition TEXT    NOT NULL,                  -- Myanmar text with part-of-speech tags: "(n) ရေ။ (v) အပင်ရေလောင်း"
  phonetic   TEXT    NOT NULL DEFAULT '',       -- "/ˈwɔːtə/"
  idm        INTEGER,                           -- the source's group of related entries (not used yet)
  PRIMARY KEY (word, docid)
) WITHOUT ROWID;

-- Myanmar -> English: a Myanmar term (one piece of a definition) and the English words it is a meaning of, separated by
-- U+001F, shortest first.
CREATE TABLE IF NOT EXISTS dict_terms (
  term  TEXT NOT NULL PRIMARY KEY,
  words TEXT NOT NULL
) WITHOUT ROWID;

-- Where each page (200 entries) of the A–Z lists starts and ends, so that a page is an index seek, not an OFFSET scan.
CREATE TABLE IF NOT EXISTS dict_guides (
  lang        TEXT    NOT NULL,                 -- 'en' | 'my'
  n           INTEGER NOT NULL,
  first_key   TEXT    NOT NULL,
  first_docid INTEGER NOT NULL DEFAULT 0,
  last_key    TEXT    NOT NULL,
  PRIMARY KEY (lang, n)
) WITHOUT ROWID;

-- Statistics and counts, computed at import ('total_words', 'letter:en:a', 'pos:noun', ...). The load is complete when
-- 'generated_at' exists: it is written last.
CREATE TABLE IF NOT EXISTS dict_meta (
  key   TEXT NOT NULL PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

-- The words of the year: today's word is picked from here by date (one read).
CREATE TABLE IF NOT EXISTS dict_wotd (
  n     INTEGER NOT NULL PRIMARY KEY,
  word  TEXT    NOT NULL,
  docid INTEGER NOT NULL
) WITHOUT ROWID;

-- The phrasebook: ready-made sentences in English and Myanmar, in categories.
CREATE TABLE IF NOT EXISTS phrase_categories (
  id      INTEGER PRIMARY KEY,
  english TEXT NOT NULL,
  myanmar TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS phrases (
  id          INTEGER PRIMARY KEY,
  category_id INTEGER NOT NULL,
  english     TEXT NOT NULL,
  myanmar     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_phrases_category ON phrases (category_id, id);
