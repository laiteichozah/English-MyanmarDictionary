-- ============================================================
-- 0004 · Remove the tables of 0001 (the first, 184-word sample "Lexica" model). Since the switch to the dictionary of 0003
-- nothing reads them. The visitors' messages of 0002 (suggestions, feedback, rate_limits) are kept.
-- ============================================================
DROP TRIGGER IF EXISTS trg_entries_fts_insert;
DROP TRIGGER IF EXISTS trg_entries_fts_delete;
DROP TRIGGER IF EXISTS trg_entries_fts_update;
DROP TABLE IF EXISTS entries_fts;
DROP TABLE IF EXISTS pronunciations;
DROP TABLE IF EXISTS relationships;
DROP TABLE IF EXISTS translations;
DROP TABLE IF EXISTS examples;
DROP TABLE IF EXISTS meanings;
DROP TABLE IF EXISTS entries;
DROP TABLE IF EXISTS concepts;
DROP TABLE IF EXISTS languages;
