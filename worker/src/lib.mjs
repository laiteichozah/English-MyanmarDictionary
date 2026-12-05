// Pure helpers of the dictionary API: no database, no network, so they are cheap to test (test/lib.test.mjs).

export const LANG_ID = Object.freeze({ en: 1, my: 2 });
export const LANGS = Object.freeze(['en', 'my']);

/** 'en' | 'my', or null for anything else (the website and the app only ever send these two). */
export function parseLang(value) {
  const v = String(value == null ? 'en' : value).trim().toLowerCase();
  return v === 'en' || v === 'my' ? v : null;
}

// Characters that are invisible but make two identical-looking Burmese words different strings: zero-width space, non-joiner,
// joiner, word joiner and the byte-order mark. Burmese is written without spaces and many keyboards and chat apps insert
// U+200B between words, so a pasted word often carries them. A word is stored and searched without them.
const INVISIBLE = /[​‌‍⁠﻿]/g;

/** A search term or headword as it is stored: NFC, invisible characters removed, runs of whitespace collapsed, trimmed. */
export function normalizeText(value) {
  return String(value == null ? '' : value).normalize('NFC').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
}

/** Escapes `%`, `_` and `!` for a LIKE pattern written with ESCAPE '!'. */
export function escapeLike(text) {
  return String(text).replace(/[!%_]/g, '!$&');
}

/** The exclusive upper bound of "every string that starts with `prefix`" for a range scan: prefix + the highest code point. */
export function prefixUpperBound(prefix) {
  return `${prefix}\u{10FFFF}`;
}

/**
 * The FTS5 query for an English search: every word must start with what was typed, in any order. Each term is quoted, so a word
 * such as "not" or "and" can never be read as an FTS operator, and quotes typed by the visitor cannot break the syntax.
 */
export function ftsPrefixQuery(query) {
  const terms = String(query).replace(/["*^(){}[\]:!+\-~]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 6);
  return terms.map((t) => `headword:"${t}"*`).join(' ');
}

/** Edit distance between two strings, counted in code points (so a Burmese letter with its marks is not several edits). */
export function levenshtein(a, b) {
  const x = Array.from(a);
  const y = Array.from(b);
  if (!x.length) return y.length;
  if (!y.length) return x.length;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  let curr = new Array(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[y.length];
}

/** The headwords closest to `query` ("did you mean"), nearest first, ties alphabetical, the query itself never included. */
export function nearestWords(query, candidates, limit = 3) {
  const q = query.toLowerCase();
  const max = Math.max(2, Math.ceil(Array.from(q).length / 2));
  return candidates
    .map((word) => ({ word, distance: levenshtein(q, word.toLowerCase()) }))
    .filter((r) => r.distance > 0 && r.distance <= max)
    .sort((a, b) => a.distance - b.distance || a.word.localeCompare(b.word))
    .slice(0, limit)
    .map((r) => r.word);
}

const POS_ORDER = ['noun', 'verb', 'adjective', 'adverb', 'pronoun', 'preposition', 'conjunction', 'interjection', 'phrase', 'number'];
/** Sort key of a part of speech: the common ones first in a fixed order, unknown ones last. */
export function posRank(pos) {
  const i = POS_ORDER.indexOf(String(pos || '').toLowerCase());
  return i === -1 ? POS_ORDER.length : i;
}

/** Whole days since 1970-01-01 (UTC): the same number for everyone on the same calendar day. */
export function dayNumber(date = new Date()) {
  return Math.floor(date.getTime() / 86_400_000);
}

/** Which of `count` candidates is today's word. Deterministic, so every visitor and every server sees the same word. */
export function pickDailyIndex(day, count) {
  if (count <= 0) return -1;
  // A multiplicative scramble, so consecutive days do not walk through the list in alphabetical order.
  return Number((BigInt(day) * 2654435761n + 40503n) % BigInt(count));
}

/** Seconds until the next UTC midnight (when the word of the day changes), at least 60. */
export function secondsUntilNextDay(date = new Date()) {
  const next = (dayNumber(date) + 1) * 86_400_000;
  return Math.max(60, Math.ceil((next - date.getTime()) / 1000));
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const clean = (v, max) => {
  const s = normalizeText(v);
  return s ? s.slice(0, max) : null;
};
// Free text keeps its line breaks (a suggested example or a feedback message may have several lines).
const cleanMultiline = (v, max) => {
  const s = String(v == null ? '' : v).normalize('NFC').replace(INVISIBLE, '').replace(/\r\n?/g, '\n').trim();
  return s ? s.slice(0, max) : null;
};

/** Validates the body of POST /api/suggestions. Returns { value } or { error }. */
export function validateSuggestion(body) {
  if (!body || typeof body !== 'object') return { error: 'Invalid request' };
  const sourceLang = parseLang(body.source_lang);
  const sourceWord = clean(body.source_word, 120);
  const definition = cleanMultiline(body.suggested_definition, 2000);
  if (!sourceLang || body.source_lang == null) return { error: 'source_lang must be "en" or "my"' };
  if (!sourceWord) return { error: 'The word is required' };
  if (!definition) return { error: 'The suggested meaning is required' };
  const email = clean(body.submitter_email, 200);
  if (email && !EMAIL_RE.test(email)) return { error: 'The email address is not valid' };
  return {
    value: {
      source_word: sourceWord,
      source_lang: sourceLang,
      english_word: clean(body.english_word, 120),
      myanmar_word: clean(body.myanmar_word, 120),
      suggested_definition: definition,
      suggested_example: cleanMultiline(body.suggested_example, 1000),
      notes: cleanMultiline(body.notes, 2000),
      submitter_name: clean(body.submitter_name, 100),
      submitter_email: email,
    },
  };
}

/** Validates the body of POST /api/feedback. Returns { value } or { error }. */
export function validateFeedback(body) {
  if (!body || typeof body !== 'object') return { error: 'Invalid request' };
  const subject = clean(body.subject, 200);
  const message = cleanMultiline(body.message, 5000);
  if (!subject || !message) return { error: 'Subject and message are required' };
  const email = clean(body.email, 200);
  const replyRequested = body.reply_requested === true;
  if (replyRequested && !email) return { error: 'An email address is needed to receive a reply' };
  if (email && !EMAIL_RE.test(email)) return { error: 'The email address is not valid' };
  return { value: { subject, message, email, reply_requested: replyRequested } };
}

/** Lowercase hex SHA-256 of a string (Web Crypto: available in Workers and in Node). */
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
