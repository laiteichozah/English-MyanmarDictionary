// The dictionary's reads and writes. Every function takes a D1 database (`db`) and plain parameters and returns plain data;
// worker.js turns that into HTTP. Only rows with status = 'approved' are ever returned.

import {
  LANG_ID, escapeLike, prefixUpperBound, ftsPrefixQuery, nearestWords, posRank,
  dayNumber, pickDailyIndex,
} from './lib.mjs';

const SEP = '\u001f';                       // separates the Myanmar words of one concept inside a single SQL column
const PER_PAGE = 30;
const nonEmpty = (v) => v != null && String(v) !== '';

// The first (primary) sense of an English entry, and the first example of that sense: what a result card shows.
const PRIMARY_MEANING = `
  LEFT JOIN meanings m ON m.id = (SELECT id FROM meanings WHERE entry_id = e.id ORDER BY display_order, id LIMIT 1)
`;
const PRIMARY_EXAMPLE = `
  (SELECT x.sentence FROM examples x WHERE x.meaning_id = m.id ORDER BY x.display_order, x.id LIMIT 1) AS example_sentence,
  (SELECT x.translated_sentence FROM examples x WHERE x.meaning_id = m.id ORDER BY x.display_order, x.id LIMIT 1) AS example_translation
`;
const MY_WORDS_OF_CONCEPT = `
  (SELECT group_concat(headword, char(31)) FROM
     (SELECT y.headword FROM entries y WHERE y.concept_id = e.concept_id AND y.language_id = 2 AND y.status = 'approved' ORDER BY y.id))
`;

function card(row) {
  const words = row.myanmar_words ? String(row.myanmar_words).split(SEP) : [];
  return {
    id: row.id,
    english_word: row.english_word,
    myanmar_word: row.myanmar_word != null ? row.myanmar_word : (words[0] || ''),
    myanmar_words: row.myanmar_word != null ? [row.myanmar_word] : words,
    part_of_speech: row.part_of_speech || null,
    definition: row.definition || null,
    example_sentence: row.example_sentence || null,
    example_translation: row.example_translation || null,
  };
}

// ── search ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** English → Myanmar: English headwords in which a word starts with what was typed; the exact word first, then those that begin with it. */
async function searchEnglish(db, query, limit, offset) {
  const sql = (where, order) => `
    SELECT e.concept_id AS id, e.headword AS english_word, ${MY_WORDS_OF_CONCEPT} AS myanmar_words,
           m.part_of_speech AS part_of_speech, m.definition AS definition, ${PRIMARY_EXAMPLE}
    FROM entries e ${PRIMARY_MEANING}
    WHERE e.language_id = 1 AND e.status = 'approved' AND ${where}
    ORDER BY ${order}
    LIMIT ?3 OFFSET ?4`;
  const rank = `(e.headword = ?1 COLLATE NOCASE) DESC, (e.headword LIKE ?2 ESCAPE '!') DESC, e.headword COLLATE NOCASE ASC, e.id ASC`;
  const fts = ftsPrefixQuery(query);
  if (fts) {
    try {
      const { results } = await db.prepare(sql(`e.id IN (SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?5)`, rank))
        .bind(query, `${escapeLike(query)}%`, limit, offset, fts).all();
      return results;
    } catch (err) {
      console.error('FTS search failed, falling back to a prefix scan:', err && err.message);
    }
  }
  const { results } = await db.prepare(sql(`e.headword >= ?1 COLLATE NOCASE AND e.headword < ?5 COLLATE NOCASE`, rank))
    .bind(query, `${escapeLike(query)}%`, limit, offset, prefixUpperBound(query)).all();
  return results;
}

/**
 * Myanmar → English: Myanmar headwords that START with what was typed (an index range scan), then, only when there is room
 * left, headwords that CONTAIN it. Burmese has no spaces, so a visitor often types a part of a word or its end.
 */
async function searchMyanmar(db, query, limit, offset) {
  const base = (where, order, extra) => `
    SELECT e.concept_id AS id, en.headword AS english_word, e.headword AS myanmar_word,
           m.part_of_speech AS part_of_speech, m.definition AS definition, ${PRIMARY_EXAMPLE}
    FROM entries e
    JOIN entries en ON en.concept_id = e.concept_id AND en.language_id = 1 AND en.status = 'approved'
    LEFT JOIN meanings m ON m.id = (SELECT id FROM meanings WHERE entry_id = en.id ORDER BY display_order, id LIMIT 1)
    WHERE e.language_id = 2 AND e.status = 'approved' AND ${where}
    ORDER BY ${order}
    LIMIT ${extra}`;
  const prefix = await db.prepare(base(
    `e.headword >= ?1 COLLATE NOCASE AND e.headword < ?2 COLLATE NOCASE`,
    `(e.headword = ?1) DESC, length(e.headword) ASC, e.headword ASC, en.headword ASC`, `?3 OFFSET ?4`,
  )).bind(query, prefixUpperBound(query), limit, offset).all();
  let rows = prefix.results;
  if (rows.length < limit && offset === 0) {
    const more = await db.prepare(base(
      `instr(e.headword, ?1) > 1`,
      `length(e.headword) ASC, e.headword ASC, en.headword ASC`, `?2`,
    )).bind(query, limit - rows.length).all();
    rows = rows.concat(more.results);
  }
  return rows;
}

export async function search(db, { query, lang, limit = 30, offset = 0 }) {
  const rows = lang === 'en' ? await searchEnglish(db, query, limit, offset) : await searchMyanmar(db, query, limit, offset);
  return rows.map(card);
}

// ── autocomplete and "did you mean" ─────────────────────────────────────────────────────────────────────────────

export async function suggest(db, { query, lang }) {
  const { results } = await db.prepare(`
    SELECT headword AS word FROM entries
    WHERE language_id = ?1 AND status = 'approved' AND headword >= ?2 COLLATE NOCASE AND headword < ?3 COLLATE NOCASE
    GROUP BY headword COLLATE NOCASE
    ORDER BY length(headword) ASC, headword COLLATE NOCASE ASC
    LIMIT 8`).bind(LANG_ID[lang], query, prefixUpperBound(query)).all();
  return results.map((r) => r.word);
}

export async function nearest(db, { query, lang, limit = 3 }) {
  const first = Array.from(query)[0] || '';
  let { results } = await db.prepare(`
    SELECT DISTINCT headword FROM entries
    WHERE language_id = ?1 AND status = 'approved' AND headword >= ?2 COLLATE NOCASE AND headword < ?3 COLLATE NOCASE
    LIMIT 3000`).bind(LANG_ID[lang], first, prefixUpperBound(first)).all();
  if (results.length < 20) {
    // The first letter may itself be the typo: fall back to headwords of about the same length.
    ({ results } = await db.prepare(`
      SELECT DISTINCT headword FROM entries
      WHERE language_id = ?1 AND status = 'approved' AND abs(length(headword) - ?2) <= 2
      LIMIT 3000`).bind(LANG_ID[lang], Array.from(query).length).all());
  }
  return nearestWords(query, results.map((r) => r.headword), limit);
}

// ── one word, in full ───────────────────────────────────────────────────────────────────────────────────────────

const placeholders = (n, from = 1) => Array.from({ length: n }, (_, i) => `?${i + from}`).join(',');

/** Every approved entry matching a headword, with its senses, translations, examples, pronunciation and related words. */
export async function word(db, { query, lang }) {
  let entries;
  if (lang === 'en') {
    ({ results: entries } = await db.prepare(`
      SELECT e.id, e.concept_id, e.headword AS english_word, NULL AS myanmar_word FROM entries e
      WHERE e.language_id = 1 AND e.status = 'approved' AND e.headword = ?1 COLLATE NOCASE
      ORDER BY e.id`).bind(query).all());
  } else {
    ({ results: entries } = await db.prepare(`
      SELECT en.id, en.concept_id, en.headword AS english_word, y.headword AS myanmar_word
      FROM entries y JOIN entries en ON en.concept_id = y.concept_id AND en.language_id = 1 AND en.status = 'approved'
      WHERE y.language_id = 2 AND y.status = 'approved' AND y.headword = ?1 COLLATE NOCASE
      ORDER BY en.id`).bind(query).all());
  }

  let results = [];
  if (entries.length) {
    const ids = [...new Set(entries.map((e) => e.id))];
    const concepts = [...new Set(entries.map((e) => e.concept_id))];
    const [meanings, mine, pron, rel] = await Promise.all([
      db.prepare(`SELECT id, entry_id, part_of_speech, definition, usage_note FROM meanings
                  WHERE entry_id IN (${placeholders(ids.length)}) ORDER BY entry_id, display_order, id`).bind(...ids).all(),
      db.prepare(`SELECT concept_id, headword FROM entries
                  WHERE language_id = 2 AND status = 'approved' AND concept_id IN (${placeholders(concepts.length)}) ORDER BY id`).bind(...concepts).all(),
      db.prepare(`SELECT entry_id, ipa, audio_url, accent FROM pronunciations
                  WHERE entry_id IN (${placeholders(ids.length)}) ORDER BY entry_id, is_default DESC, id`).bind(...ids).all(),
      db.prepare(`SELECT r.source_entry_id, r.relationship_type, t.headword FROM relationships r
                  JOIN entries t ON t.id = r.target_entry_id AND t.status = 'approved'
                  WHERE r.source_entry_id IN (${placeholders(ids.length)}) ORDER BY r.display_order, r.id`).bind(...ids).all(),
    ]);
    const meaningIds = meanings.results.map((m) => m.id);
    const [examples, translations] = meaningIds.length ? await Promise.all([
      db.prepare(`SELECT meaning_id, sentence, translated_sentence FROM examples
                  WHERE meaning_id IN (${placeholders(meaningIds.length)}) ORDER BY meaning_id, display_order, id`).bind(...meaningIds).all(),
      db.prepare(`SELECT meaning_id, translation FROM translations
                  WHERE language_id = 2 AND meaning_id IN (${placeholders(meaningIds.length)}) ORDER BY meaning_id, is_preferred DESC, id`).bind(...meaningIds).all(),
    ]) : [{ results: [] }, { results: [] }];

    const group = (rows, key) => rows.reduce((map, r) => (map.get(r[key]) ? map.get(r[key]).push(r) : map.set(r[key], [r]), map), new Map());
    const examplesBy = group(examples.results, 'meaning_id');
    const translationsBy = group(translations.results, 'meaning_id');
    const meaningsBy = group(meanings.results, 'entry_id');
    const myBy = group(mine.results, 'concept_id');
    const pronBy = new Map(pron.results.filter((p) => nonEmpty(p.ipa)).map((p) => [p.entry_id, p]).reverse());
    const relBy = group(rel.results, 'source_entry_id');

    results = entries.map((e) => {
      const senses = (meaningsBy.get(e.id) || []).map((m) => ({
        part_of_speech: m.part_of_speech,
        definition: m.definition,
        usage_note: m.usage_note || null,
        translations: (translationsBy.get(m.id) || []).map((t) => t.translation),
        examples: (examplesBy.get(m.id) || []).map((x) => ({ text: x.sentence, translation: x.translated_sentence || null })),
      }));
      const related = relBy.get(e.id) || [];
      const first = senses[0] || {};
      const myWords = (myBy.get(e.concept_id) || []).map((r) => r.headword);
      const p = pronBy.get(e.id);
      const row = {
        id: e.concept_id,
        english_word: e.english_word,
        myanmar_word: e.myanmar_word != null ? e.myanmar_word : (myWords[0] || ''),
        myanmar_words: e.myanmar_word != null ? [e.myanmar_word] : myWords,
        part_of_speech: first.part_of_speech || null,
        definition: first.definition || null,
        example_sentence: first.examples && first.examples[0] ? first.examples[0].text : null,
        // Synonyms and antonyms belong to the entry, not to one sense: they are shown with the first sense.
        meanings: senses.map((s, i) => ({
          ...s,
          synonyms: i === 0 ? related.filter((r) => r.relationship_type === 'synonym').map((r) => r.headword) : [],
          antonyms: i === 0 ? related.filter((r) => r.relationship_type === 'antonym').map((r) => r.headword) : [],
        })),
      };
      if (p) row.pronunciation = { ipa: p.ipa, audio_url: p.audio_url || null, accent: p.accent || null };
      return row;
    }).sort((a, b) => posRank(a.part_of_speech) - posRank(b.part_of_speech));
  }

  // Words that start like this one, for the "Related words" row.
  const base = lang === 'en' ? query.toLowerCase().slice(0, 3) : Array.from(query).slice(0, 2).join('');
  const { results: nearby } = await db.prepare(`
    SELECT headword AS word FROM entries
    WHERE language_id = ?1 AND status = 'approved' AND headword >= ?2 COLLATE NOCASE AND headword < ?3 COLLATE NOCASE
      AND headword != ?4 COLLATE NOCASE
    GROUP BY headword COLLATE NOCASE ORDER BY headword COLLATE NOCASE LIMIT 10`)
    .bind(LANG_ID[lang], base, prefixUpperBound(base), query).all();
  return { query, lang, count: results.length, results, related: nearby.map((r) => r.word) };
}

// ── browse A–Z ──────────────────────────────────────────────────────────────────────────────────────────────────

export async function browse(db, { letter, lang, page = 1 }) {
  const lower = letter;
  const upper = prefixUpperBound(letter);
  const langId = LANG_ID[lang];
  const total = (await db.prepare(`
    SELECT COUNT(*) AS n FROM (SELECT 1 FROM entries
      WHERE language_id = ?1 AND status = 'approved' AND headword >= ?2 COLLATE NOCASE AND headword < ?3 COLLATE NOCASE
      GROUP BY headword COLLATE NOCASE)`).bind(langId, lower, upper).first()).n;
  const posOf = lang === 'en'
    ? `(SELECT m.part_of_speech FROM meanings m WHERE m.entry_id = e.id ORDER BY m.display_order, m.id LIMIT 1)`
    : `(SELECT m.part_of_speech FROM entries en JOIN meanings m ON m.entry_id = en.id
        WHERE en.concept_id = e.concept_id AND en.language_id = 1 ORDER BY en.id, m.display_order, m.id LIMIT 1)`;
  const { results } = await db.prepare(`
    SELECT e.headword AS word, ${posOf} AS part_of_speech FROM entries e
    WHERE e.language_id = ?1 AND e.status = 'approved' AND e.headword >= ?2 COLLATE NOCASE AND e.headword < ?3 COLLATE NOCASE
    GROUP BY e.headword COLLATE NOCASE
    ORDER BY e.headword COLLATE NOCASE ASC, e.headword ASC
    LIMIT ?4 OFFSET ?5`).bind(langId, lower, upper, PER_PAGE, (page - 1) * PER_PAGE).all();
  return { letter, lang, page, perPage: PER_PAGE, total, totalPages: Math.ceil(total / PER_PAGE), words: results };
}

/** Every approved headword of a language, for the sitemap and the A–Z pages (one row per word, case-insensitive). */
export async function sitemapWords(db, { lang, offset = 0, limit = 45000 }) {
  const langId = LANG_ID[lang];
  const total = (await db.prepare(`
    SELECT COUNT(*) AS n FROM (SELECT 1 FROM entries WHERE language_id = ?1 AND status = 'approved' GROUP BY headword COLLATE NOCASE)`)
    .bind(langId).first()).n;
  const { results } = await db.prepare(`
    SELECT headword AS word, MAX(COALESCE(updated_at, created_at)) AS lastmod FROM entries
    WHERE language_id = ?1 AND status = 'approved'
    GROUP BY headword COLLATE NOCASE
    ORDER BY headword COLLATE NOCASE ASC, headword ASC
    LIMIT ?2 OFFSET ?3`).bind(langId, limit, offset).all();
  return { lang, offset, limit, total, words: results };
}

// ── statistics and the word of the day ──────────────────────────────────────────────────────────────────────────

export async function stats(db) {
  const one = async (sql) => (await db.prepare(sql).first()).n;
  const { results: parts } = await db.prepare(`
    SELECT m.part_of_speech AS part_of_speech, COUNT(*) AS count FROM meanings m JOIN entries e ON e.id = m.entry_id
    WHERE e.status = 'approved' AND e.language_id = 1 GROUP BY m.part_of_speech ORDER BY count DESC, m.part_of_speech`).all();
  return {
    total_entries: await one(`SELECT COUNT(*) AS n FROM entries WHERE language_id = 1 AND status = 'approved'`),
    unique_english: await one(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM entries WHERE language_id = 1 AND status = 'approved' GROUP BY headword COLLATE NOCASE)`),
    unique_myanmar: await one(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM entries WHERE language_id = 2 AND status = 'approved' GROUP BY headword)`),
    with_definition: await one(`SELECT COUNT(DISTINCT e.id) AS n FROM meanings m JOIN entries e ON e.id = m.entry_id WHERE e.status = 'approved' AND e.language_id = 1 AND m.definition != ''`),
    with_example: await one(`SELECT COUNT(DISTINCT e.id) AS n FROM examples x JOIN meanings m ON m.id = x.meaning_id JOIN entries e ON e.id = m.entry_id WHERE e.status = 'approved' AND e.language_id = 1`),
    pos_count: parts.length,
    parts_of_speech: parts,
    last_updated: new Date().toISOString(),
  };
}

/** Today's word: the same for every visitor on a given UTC day. Only entries with a definition and a Myanmar word qualify. */
export async function wordOfTheDay(db, date = new Date()) {
  const where = `FROM entries e JOIN meanings m ON m.id = (SELECT id FROM meanings WHERE entry_id = e.id ORDER BY display_order, id LIMIT 1)
    WHERE e.language_id = 1 AND e.status = 'approved' AND m.definition != ''
      AND EXISTS (SELECT 1 FROM entries y WHERE y.concept_id = e.concept_id AND y.language_id = 2 AND y.status = 'approved')`;
  const count = (await db.prepare(`SELECT COUNT(*) AS n ${where}`).first()).n;
  const index = pickDailyIndex(dayNumber(date), count);
  if (index < 0) return null;
  const row = await db.prepare(`
    SELECT e.concept_id AS id, e.headword AS english_word, ${MY_WORDS_OF_CONCEPT} AS myanmar_words,
           m.part_of_speech AS part_of_speech, m.definition AS definition, ${PRIMARY_EXAMPLE}
    ${where} ORDER BY e.id LIMIT 1 OFFSET ?1`).bind(index).first();
  return row ? { ...card(row), date: date.toISOString().slice(0, 10) } : null;
}

// ── what visitors send in ───────────────────────────────────────────────────────────────────────────────────────

export async function addSuggestion(db, s) {
  const r = await db.prepare(`
    INSERT INTO suggestions (source_word, source_lang, english_word, myanmar_word, suggested_definition, suggested_example, notes, submitter_name, submitter_email)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`)
    .bind(s.source_word, s.source_lang, s.english_word, s.myanmar_word, s.suggested_definition, s.suggested_example, s.notes, s.submitter_name, s.submitter_email).run();
  return r.meta.last_row_id;
}

export async function addFeedback(db, f, country) {
  const r = await db.prepare(`INSERT INTO feedback (subject, message, email, reply_requested, country) VALUES (?1, ?2, ?3, ?4, ?5)`)
    .bind(f.subject, f.message, f.email, f.reply_requested ? 1 : 0, country || null).run();
  return r.meta.last_row_id;
}

/**
 * Fixed-window counter in D1: at most `limit` hits per `windowMs` for a (key, bucket). `key` must already be a hash.
 * The counter is bumped first, then read, so two simultaneous requests cannot both slip under the limit.
 */
export async function hitRateLimit(db, key, bucket, limit, windowMs, now = Date.now()) {
  const windowStart = Math.floor(now / windowMs) * windowMs;
  await db.prepare(`
    INSERT INTO rate_limits (key, bucket, window_start, count) VALUES (?1, ?2, ?3, 1)
    ON CONFLICT (key, bucket) DO UPDATE SET
      count = CASE WHEN window_start = ?3 THEN count + 1 ELSE 1 END,
      window_start = ?3`).bind(key, bucket, windowStart).run();
  const row = await db.prepare(`SELECT count FROM rate_limits WHERE key = ?1 AND bucket = ?2`).bind(key, bucket).first();
  const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
  return { ok: row.count <= limit, count: row.count, limit, retryAfter };
}
