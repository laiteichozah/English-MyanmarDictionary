/**
 * Everything the server-rendered word page needs that is not HTTP: titles, descriptions, the markup of the word card.
 * (`_lib` is not a route: Pages Functions skip it.) test/website.test.mjs checks that the title built here is the same
 * one dictionary/script.js builds in the browser (_wordPageTitle).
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

/** The headword a result row is filed under, in the language that was asked for. */
export function headwordOf(row, lang) {
  return String((lang === 'en' ? row.english_word : row.myanmar_word) || '');
}

/** The words a page can honestly offer as the answer: Myanmar words for an English headword, English words for a Myanmar one. */
export function translationsOf(results, lang) {
  const seen = new Set();
  const out = [];
  const add = (w) => {
    const t = String(w == null ? '' : w).trim();
    const k = t.toLowerCase();
    if (t && !seen.has(k)) { seen.add(k); out.push(t); }
  };
  for (const r of results) {
    if (lang === 'en') {
      for (const w of r.myanmar_words || [r.myanmar_word]) add(w);
      for (const m of r.meanings || []) for (const t of m.translations || []) add(t);
    } else {
      add(r.english_word);
    }
  }
  return out;
}

/** "water in Myanmar: ရေ | MyanDict ...", or, with no translation yet, "water — meaning & definition | ...". */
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

/** The sentence a search result shows under the title: the answer first, then the definition. */
export function buildDescription(word, lang, translations, firstDef) {
  const answer = translations.length
    ? `${word} in ${TARGET_LANGUAGE[lang]}: ${translations.slice(0, 3).join(', ')}.`
    : `Meaning of ${word} in the English ⇄ Myanmar Dictionary.`;
  const tail = firstDef ? ` ${firstDef}` : ' Translation, definition and example sentences.';
  return clip(answer + tail, 158);
}

const link = (word, lang, cls) => `<a class="${cls}" href="/word/${lang}/${encodeURIComponent(word)}">${escapeHtml(word)}</a>`;

/** The word card as dictionary/script.js draws it (same classes), so a visitor without JavaScript and a crawler see the answer. */
export function renderWordDetailHtml(data, lang) {
  const results = data.results;
  const sourceWord = headwordOf(results[0], lang);
  const target = TARGET_LANGUAGE[lang];
  const targetLang = lang === 'en' ? 'my' : 'en';
  const ipa = (r) => (r.pronunciation && r.pronunciation.ipa
    ? `<div class="dict-pron-row"><span lang="en">/${escapeHtml(r.pronunciation.ipa)}/</span></div>` : '');

  let html = `<div class="dict-entry dict-entry-detail">`;
  html += `<div class="dict-entry-header"><h1 class="dict-word dict-word-lg" lang="${lang}">${escapeHtml(sourceWord)}</h1></div>`;
  if (lang === 'en') html += ipa(results.find((r) => r.pronunciation && r.pronunciation.ipa) || {});

  for (const entry of results) {
    const senses = entry.meanings && entry.meanings.length
      ? entry.meanings
      : [{ definition: entry.definition, translations: [], examples: [], synonyms: [], antonyms: [] }];
    const headline = lang === 'en'
      ? (entry.myanmar_words && entry.myanmar_words.length ? entry.myanmar_words : [entry.myanmar_word])
      : [entry.english_word];

    html += `<div class="dict-pos-section">`;
    html += `<h2 class="dict-pos-heading">${escapeHtml(entry.part_of_speech || 'other')}</h2>`;
    html += `<div class="dict-translation-block"><div class="dict-translation-label">${target}</div>`;
    html += `<div class="dict-translation" lang="${targetLang}">${headline.filter(Boolean).map(escapeHtml).join(' · ') || '—'}</div></div>`;
    if (lang === 'my') html += ipa(entry);

    const renderExamples = (examples, max) => (examples || []).slice(0, max).map((x) =>
      `<div class="dict-example" lang="en">“${escapeHtml(x.text)}”</div>`
      + (x.translation ? `<div class="dict-example-translation" lang="my">${escapeHtml(x.translation)}</div>` : '')).join('');
    const renderRelations = (m) => {
      let h = '';
      if (m.synonyms && m.synonyms.length) h += `<div class="dict-syn-row"><span class="dict-syn-label">Similar:</span>${m.synonyms.map((w) => link(w, 'en', 'dict-syn-chip')).join('')}</div>`;
      if (m.antonyms && m.antonyms.length) h += `<div class="dict-syn-row dict-ant-row"><span class="dict-syn-label">Opposite:</span>${m.antonyms.map((w) => link(w, 'en', 'dict-ant-chip')).join('')}</div>`;
      return h;
    };

    if (senses.length === 1) {
      const m = senses[0];
      if (m.definition) html += `<div class="dict-definition" lang="en">${escapeHtml(m.definition)}</div>`;
      if (m.usage_note) html += `<p class="dict-usage-note">${escapeHtml(m.usage_note)}</p>`;
      html += renderExamples(m.examples, 2) + renderRelations(m);
    } else {
      html += `<ol class="dict-meaning-list">`;
      for (const m of senses) {
        html += `<li class="dict-meaning-item"><span class="dict-meaning-def" lang="en">${escapeHtml(m.definition)}</span>`;
        if (lang === 'en' && m.translations && m.translations.length) {
          html += `<div class="dict-meaning-target"><span class="dict-meaning-target-label">Myanmar</span>`
            + m.translations.map((w) => `<span class="dict-meaning-target-word" lang="my">${escapeHtml(w)}</span>`).join('') + `</div>`;
        }
        if (m.usage_note) html += `<p class="dict-usage-note">${escapeHtml(m.usage_note)}</p>`;
        html += renderExamples(m.examples, 1) + renderRelations(m) + `</li>`;
      }
      html += `</ol>`;
    }
    html += `</div>`;
  }

  if (data.related && data.related.length) {
    html += `<div class="dict-related"><h3 class="dict-related-title">Related words</h3><div class="dict-related-list">`
      + data.related.map((w) => link(w, lang, 'dict-related-word')).join('') + `</div></div>`;
  }
  html += `</div>`;

  const firstDef = results.map((r) => r.definition).find(Boolean) || '';
  return { html, sourceWord, firstDef };
}

export function renderNotFoundHtml(term) {
  return `<div class="empty-state">
    <div class="empty-state-icon">🔍</div>
    <div class="empty-state-text">No results for “${escapeHtml(term)}”</div>
    <div class="empty-state-hint">Check your spelling or try searching in the other direction.</div>
  </div>`;
}
