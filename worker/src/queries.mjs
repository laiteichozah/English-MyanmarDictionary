// The dictionary's reads and writes. Every function takes a D1 database (`db`) and plain parameters and returns plain data;
// worker.js turns that into HTTP.
//
// Written for D1's free plan (5,000,000 row reads a day, about 10 ms of CPU per request):
//   - every lookup is an index seek or a short range scan with a LIMIT: a search reads about 30 rows, not thousands;
//   - nothing is counted by scanning: totals come from dict_meta, and the A–Z pages from dict_guides;
//   - the part-of-speech tags are read from the definition text when a word is shown (definition.mjs), not stored.

import { prefixUpperBound, nearestWords, dayNumber, pickDailyIndex } from './lib.mjs';
import { parseDefinition, partsOfSpeech, headlineOf } from './definition.mjs';

const SEP = '\u001f';
const PER_PAGE = 30;                                   // words on a page of the letter browser
export const LIST_PAGE_SIZE = 200;                     // words on a page of the A–Z lists (must match scripts/lib/importer.mjs)
export const MAX_LIST_SPAN = 25;                       // pages a single /api/list call may return (a sitemap's 5,000 words)

const plainPhonetic = (p) => String(p || '').replace(/^\/|\/$/g, '').trim();

/** A search result: the headword, how it is pronounced, its parts of speech and its first meaning. */
function card(row) {
  const segments = parseDefinition(row.definition);
  const first = segments[0];
  return {
    word: row.word,
    phonetic: plainPhonetic(row.phonetic),
    parts_of_speech: partsOfSpeech(segments),
    headline: first ? first.headline : headlineOf(row.definition),
    summary: segments.map((s) => s.text).join(' ').slice(0, 220),
  };
}

/** One entry in full, for the word page. */
function entry(row) {
  return {
    word: row.word,
    docid: row.docid,
    phonetic: plainPhonetic(row.phonetic),
    segments: parseDefinition(row.definition),
  };
}

const meta = async (db, keys) => {
  const { results } = await db.prepare(`SELECT key, value FROM dict_meta WHERE key IN (${keys.map((_, i) => `?${i + 1}`).join(',')})`).bind(...keys).all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
};
const firstLetter = (text) => {
  const c = Array.from(text)[0] || '';
  return /[A-Za-z]/.test(c) ? c.toLowerCase() : c;
};

// ── search ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * English → Myanmar: the exact word first, then the headwords that start with what was typed, in alphabetical order (a phrase
 * such as "go away" sorts right after "go", so it is found by "go"). Both are index range reads.
 */
async function searchEnglish(db, query, limit) {
  const exact = await db.prepare(`SELECT word, docid, definition, phonetic FROM dict_words WHERE word = ?1 ORDER BY docid LIMIT ?2`).bind(query, limit).all();
  const prefix = await db.prepare(`
    SELECT word, docid, definition, phonetic FROM dict_words
    WHERE word >= ?1 AND word < ?2 AND word != ?1
    ORDER BY word, docid LIMIT ?3`).bind(query, prefixUpperBound(query), limit).all();
  const seen = new Set();
  const rows = [];
  for (const r of [...exact.results, ...prefix.results]) {
    const key = `${r.word}#${r.docid}`;
    if (!seen.has(key) && rows.length < limit) { seen.add(key); rows.push(r); }
  }
  return rows.map(card);
}

/** Myanmar → English: the Myanmar terms that equal or start with what was typed, each with the English words it is a meaning of. */
async function searchMyanmar(db, query, limit) {
  const exact = await db.prepare(`SELECT term, words FROM dict_terms WHERE term = ?1`).bind(query).first();
  const prefix = await db.prepare(`SELECT term, words FROM dict_terms WHERE term > ?1 AND term < ?2 ORDER BY term LIMIT ?3`)
    .bind(query, prefixUpperBound(query), limit).all();
  return [...(exact ? [exact] : []), ...prefix.results].slice(0, limit).map((r) => ({ term: r.term, words: r.words.split(SEP) }));
}

export async function search(db, { query, lang, limit = 30 }) {
  return lang === 'en' ? searchEnglish(db, query, limit) : searchMyanmar(db, query, limit);
}

// ── autocomplete and "did you mean" ─────────────────────────────────────────────────────────────────────────────

export async function suggest(db, { query, lang }) {
  const sql = lang === 'en'
    ? `SELECT word AS w FROM dict_words WHERE word >= ?1 AND word < ?2 GROUP BY word ORDER BY word LIMIT 8`
    : `SELECT term AS w FROM dict_terms WHERE term >= ?1 AND term < ?2 ORDER BY term LIMIT 8`;
  const { results } = await db.prepare(sql).bind(query, prefixUpperBound(query)).all();
  return results.map((r) => r.w);
}

/** Headwords that share the first letters of a mistyped word, the closest by edit distance. Two letters narrow the field to hundreds. */
export async function nearest(db, { query, lang, limit = 3 }) {
  const col = lang === 'en' ? 'dict_words' : 'dict_terms';
  const key = lang === 'en' ? 'word' : 'term';
  const scan = async (prefix, cap) => (await db.prepare(`SELECT ${key} AS w FROM ${col} WHERE ${key} >= ?1 AND ${key} < ?2 LIMIT ?3`)
    .bind(prefix, prefixUpperBound(prefix), cap).all()).results.map((r) => r.w);
  const chars = Array.from(query);
  let candidates = await scan(chars.slice(0, 2).join(''), 2000);
  if (candidates.length < 20) candidates = await scan(chars[0] || '', 3000);
  return nearestWords(query, [...new Set(candidates)], limit);
}

// ── one word, in full ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * English: every entry spelled like the query (case does not matter), each with its parts of speech, plus the phrases that
 * begin with it ("go" → "go away"). Myanmar: the English words the term is a meaning of, with each one's own meaning.
 */
export async function word(db, { query, lang }) {
  if (lang === 'en') {
    const { results } = await db.prepare(`SELECT word, docid, definition, phonetic FROM dict_words WHERE word = ?1 ORDER BY docid`).bind(query).all();
    const related = results.length
      ? (await db.prepare(`SELECT word AS w FROM dict_words WHERE word >= ?1 AND word < ?2 GROUP BY word ORDER BY word LIMIT 12`)
        .bind(`${query} `, `${query}!`).all()).results.map((r) => r.w)
      : [];
    return { query, lang, count: results.length, results: results.map(entry), related };
  }

  const row = await db.prepare(`SELECT term, words FROM dict_terms WHERE term = ?1`).bind(query).first();
  if (!row) return { query, lang, count: 0, results: [], related: [] };
  const all = row.words.split(SEP);
  const shown = all.slice(0, 12);
  const { results } = await db.prepare(`SELECT word, docid, definition, phonetic FROM dict_words WHERE word IN (${shown.map((_, i) => `?${i + 1}`).join(',')}) ORDER BY word, docid`).bind(...shown).all();
  const order = new Map(shown.map((w, i) => [w.toLowerCase(), i]));
  const entries = results.map(entry).sort((a, b) => order.get(a.word.toLowerCase()) - order.get(b.word.toLowerCase()) || a.docid - b.docid);
  const near = await db.prepare(`SELECT term AS w FROM dict_terms WHERE term >= ?1 AND term < ?2 AND term != ?3 ORDER BY term LIMIT 10`)
    .bind(Array.from(query).slice(0, 2).join(''), prefixUpperBound(Array.from(query).slice(0, 2).join('')), query).all();
  return { query, lang, count: 1, results: [{ term: row.term, words: all, entries }], related: near.results.map((r) => r.w) };
}

// ── A–Z ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Words (or terms) that start with a letter, 30 a page, for the letter browser on the home page. */
export async function browse(db, { letter, lang, page = 1 }) {
  const counts = await meta(db, [`letter:${lang}:${firstLetter(letter)}`]);
  const total = Number(Object.values(counts)[0] || 0);
  const upper = prefixUpperBound(letter);
  const offset = (page - 1) * PER_PAGE;
  let words = [];
  if (total > offset) {
    words = lang === 'en'
      ? (await db.prepare(`SELECT word, definition FROM dict_words WHERE word >= ?1 AND word < ?2 GROUP BY word ORDER BY word LIMIT ?3 OFFSET ?4`)
        .bind(letter, upper, PER_PAGE, offset).all()).results.map((r) => ({ word: r.word, part_of_speech: (parseDefinition(r.definition)[0] || {}).pos || null }))
      : (await db.prepare(`SELECT term FROM dict_terms WHERE term >= ?1 AND term < ?2 ORDER BY term LIMIT ?3 OFFSET ?4`)
        .bind(letter, upper, PER_PAGE, offset).all()).results.map((r) => ({ word: r.term, part_of_speech: null }));
  }
  return { letter, lang, page, perPage: PER_PAGE, total, totalPages: Math.ceil(total / PER_PAGE), words };
}

/** Where each page of the A–Z lists starts and ends ("airplane – apple"), for the index of those pages. */
export async function guides(db, { lang }) {
  const { results } = await db.prepare(`SELECT n, first_key, last_key FROM dict_guides WHERE lang = ?1 ORDER BY n`).bind(lang).all();
  const m = await meta(db, [lang === 'en' ? 'total_words' : 'myanmar_terms']);
  return { lang, pageSize: LIST_PAGE_SIZE, total: Number(Object.values(m)[0] || 0), pages: results.map((r) => ({ n: r.n, first: r.first_key, last: r.last_key })) };
}

/**
 * `span` pages (200 entries each) of the A–Z lists, starting at `page`: one index seek, however far into the alphabet it is.
 * The pages of the sitemap use span 25 (5,000 words).
 */
export async function list(db, { lang, page = 1, span = 1 }) {
  const { results: bounds } = await db.prepare(`SELECT n, first_key, first_docid FROM dict_guides WHERE lang = ?1 AND n IN (?2, ?3) ORDER BY n`).bind(lang, page, page + span).all();
  const start = bounds.find((b) => b.n === page);
  const end = bounds.find((b) => b.n === page + span);
  const total = Number(Object.values(await meta(db, [lang === 'en' ? 'total_words' : 'myanmar_terms']))[0] || 0);
  if (!start) return { lang, page, span, total, words: [] };
  let words;
  if (lang === 'en') {
    const sql = `SELECT word FROM dict_words WHERE (word, docid) >= (?1, ?2)${end ? ' AND (word, docid) < (?3, ?4)' : ''} GROUP BY word ORDER BY word`;
    words = (await db.prepare(sql).bind(...(end ? [start.first_key, start.first_docid, end.first_key, end.first_docid] : [start.first_key, start.first_docid])).all()).results.map((r) => r.word);
  } else {
    const sql = `SELECT term FROM dict_terms WHERE term >= ?1${end ? ' AND term < ?2' : ''} ORDER BY term`;
    words = (await db.prepare(sql).bind(...(end ? [start.first_key, end.first_key] : [start.first_key])).all()).results.map((r) => r.term);
  }
  return { lang, page, span, total, words };
}

// ── statistics and the word of the day ──────────────────────────────────────────────────────────────────────────

export async function stats(db) {
  const { results } = await db.prepare(`SELECT key, value FROM dict_meta`).all();
  const m = Object.fromEntries(results.map((r) => [r.key, r.value]));
  const n = (k) => Number(m[k] || 0);
  const parts = Object.entries(m).filter(([k]) => k.startsWith('pos:')).map(([k, v]) => ({ part_of_speech: k.slice(4), count: Number(v) })).sort((a, b) => b.count - a.count);
  return {
    total_entries: n('total_words'),
    unique_english: n('distinct_words'),
    unique_myanmar: n('myanmar_terms'),
    with_phonetic: n('with_phonetic'),
    phrases_and_idioms: n('phrases_and_idioms'),
    phrasebook_sentences: n('phrasebook_sentences'),
    pos_count: parts.length,
    parts_of_speech: parts,
    data_generated: m.generated_at || null,
  };
}

/** Today's word: the same for every visitor on a given UTC day, picked from a fixed list of 365 (two reads). */
export async function wordOfTheDay(db, date = new Date()) {
  const count = Number((await meta(db, ['wotd_count'])).wotd_count || 0);
  const index = pickDailyIndex(dayNumber(date), count);
  if (index < 0) return null;
  const pick = await db.prepare(`SELECT word, docid FROM dict_wotd WHERE n = ?1`).bind(index).first();
  if (!pick) return null;
  const row = await db.prepare(`SELECT word, docid, definition, phonetic FROM dict_words WHERE word = ?1 AND docid = ?2`).bind(pick.word, pick.docid).first();
  return row ? { ...card(row), date: date.toISOString().slice(0, 10) } : null;
}

// ── the phrasebook ──────────────────────────────────────────────────────────────────────────────────────────────

export async function phraseCategories(db) {
  const { results } = await db.prepare(`
    SELECT c.id, c.english, c.myanmar, (SELECT COUNT(*) FROM phrases p WHERE p.category_id = c.id) AS count
    FROM phrase_categories c ORDER BY c.id`).all();
  return results;
}

export async function phrases(db, { category }) {
  const cat = await db.prepare(`SELECT id, english, myanmar FROM phrase_categories WHERE id = ?1`).bind(category).first();
  if (!cat) return null;
  const { results } = await db.prepare(`SELECT id, english, myanmar FROM phrases WHERE category_id = ?1 ORDER BY id`).bind(category).all();
  return { category: cat, phrases: results };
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
