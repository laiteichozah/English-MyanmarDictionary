/**
 * Everything the server-rendered word page needs that is not HTTP: titles, descriptions, the markup of the word card.
 * (`_lib` is not a route: Pages Functions skip it.) test/website.test.mjs checks that the title built here is the same
 * one dictionary/script.js builds in the browser (_wordPageTitle).
 *
 * The API answers a word as { results: [...] }. English: each result is an entry { word, phonetic, segments: [{ pos, form,
 * transitivity, labels, text, headline }] }. Myanmar: one result { term, words, entries: [...] }.
 */

export const SITE_NAME = 'MyanDict English–Myanmar Dictionary';
export const TARGET_LANGUAGE = { en: 'Myanmar', my: 'English' };

export function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** A string for a <script type="application/ld+json"> block: "<" is escaped so no text can close the tag early. */
export function jsonForScript(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** The headword a result is filed under, in the language that was asked for. */
export function headwordOf(row, lang) {
  return String((lang === 'en' ? row.word : row.term) || '');
}

/** The words a page can honestly offer as the answer: the Myanmar headlines of an English word, the English words of a Myanmar term. */
export function translationsOf(results, lang) {
  const seen = new Set();
  const out = [];
  const add = (w) => {
    const t = String(w == null ? '' : w).trim();
    const k = t.toLowerCase();
    if (t && !seen.has(k)) { seen.add(k); out.push(t); }
  };
  for (const r of results) {
    if (lang === 'en') for (const s of r.segments || []) add(s.headline);
    else for (const w of r.words || []) add(w);
  }
  return out;
}

/** "water in Myanmar: ရေ, အပင်ရေလောင်း | MyanDict ...", or, with no translation yet, "water — meaning & definition | ...". */
export function buildTitle(word, lang, translations) {
  const head = translations.length
    ? `${word} in ${TARGET_LANGUAGE[lang]}: ${translations.slice(0, 2).join(', ')}`
    : `${word} — meaning & definition`;
  return `${head} | ${SITE_NAME}`;
}

export function clip(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), max >> 1)).replace(/[\s,;:.—-]+$/, '') + '…';
}

/** The sentence a search result shows under the title: the answer first, then what else the page has. */
export function buildDescription(word, lang, translations, extra) {
  const answer = translations.length
    ? `${word} in ${TARGET_LANGUAGE[lang]}: ${translations.slice(0, 3).join(', ')}.`
    : `Meaning of ${word} in the English ⇄ Myanmar Dictionary.`;
  return clip(`${answer}${extra ? ` ${extra}` : ''} ${lang === 'en' ? 'Myanmar meaning for every part of speech, pronunciation and related phrases.' : 'The English words that have this meaning.'}`, 158);
}

const link = (word, lang, cls) => `<a class="${cls}" href="/word/${lang}/${encodeURIComponent(word)}">${escapeHtml(word)}</a>`;
const ipaRow = (entry) => (entry && entry.phonetic ? `<div class="dict-pron-row"><span lang="en">/${escapeHtml(entry.phonetic)}/</span></div>` : '');
const bare = (text) => String(text || '').replace(/[၊။\s]+$/, '').trim();
const tags = (seg) => [seg.form, seg.transitivity, ...(seg.labels || [])].filter(Boolean).map((t) => `<span class="dict-label-tag">${escapeHtml(t)}</span>`).join(' ');

/** The word card as dictionary/script.js draws it (same classes), so a visitor without JavaScript and a crawler see the answer. */
export function renderWordDetailHtml(data, lang) {
  const results = data.results;
  const sourceWord = headwordOf(results[0], lang);
  let html = `<div class="dict-entry dict-entry-detail">`;
  html += `<div class="dict-entry-header"><h1 class="dict-word dict-word-lg" lang="${lang}">${escapeHtml(sourceWord)}</h1></div>`;

  let extra = '';
  if (lang === 'en') {
    const withIpa = results.find((r) => r.phonetic);
    html += ipaRow(withIpa);
    if (withIpa) extra = `Pronounced /${withIpa.phonetic}/.`;
    for (const entry of results) {
      for (const seg of entry.segments) {
        const name = seg.pos || 'meaning';
        html += `<div class="dict-pos-section"><h2 class="dict-pos-heading">${escapeHtml(results.length > 1 ? `${name} · ${entry.word}` : name)}</h2>`;
        const t = tags(seg);
        if (t) html += `<div class="dict-syn-row">${t}</div>`;
        html += `<div class="dict-translation-block"><div class="dict-translation-label">Myanmar</div><div class="dict-translation" lang="my">${escapeHtml(seg.headline)}</div></div>`;
        if (bare(seg.text) !== bare(seg.headline)) html += `<div class="dict-definition" lang="my">${escapeHtml(seg.text)}</div>`;
        html += `</div>`;
      }
    }
  } else {
    const term = results[0];
    for (const entry of term.entries) {
      html += `<div class="dict-pos-section"><h2 class="dict-pos-heading">${escapeHtml((entry.segments[0] && entry.segments[0].pos) || 'meaning')}</h2>`;
      html += `<div class="dict-translation-block"><div class="dict-translation-label">English</div><div class="dict-translation" lang="en">${link(entry.word, 'en', 'dict-english-link')}</div></div>`;
      html += ipaRow(entry);
      for (const seg of entry.segments) html += `<div class="dict-definition" lang="my"><span class="dict-label-tag">${escapeHtml(seg.pos || 'meaning')}</span> ${escapeHtml(seg.text)}</div>`;
      html += `</div>`;
    }
    if (term.words.length > term.entries.length) html += `<p class="dict-related-count">… and ${term.words.length - term.entries.length} more English words with this meaning.</p>`;
  }

  if (data.related && data.related.length) {
    html += `<div class="dict-related"><h3 class="dict-related-title">${lang === 'en' ? 'Phrases' : 'Related terms'}</h3><div class="dict-related-list">`
      + data.related.map((w) => link(w, lang, 'dict-related-word')).join('') + `</div></div>`;
  }
  html += `</div>`;
  return { html, sourceWord, extra };
}

export function renderNotFoundHtml(term) {
  return `<div class="empty-state">
    <div class="empty-state-icon">🔍</div>
    <div class="empty-state-text">No results for “${escapeHtml(term)}”</div>
    <div class="empty-state-hint">Check your spelling or try searching in the other direction.</div>
  </div>`;
}
