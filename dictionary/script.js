/**
 * English ⇄ Myanmar Dictionary — Frontend Application
 *
 * Features:
 *  - Instant search with debounce, autocomplete, "did you mean"
 *  - URL routing: /word/<en|my>/<word> (shareable, pre-rendered by functions/word) and /?q=<word>&lang=<en|my>
 *  - Word page: senses grouped by part of speech, translations, examples, IPA, synonyms / antonyms, related words
 *  - Word of the day
 *  - Alphabet browse (A–Z, and the Myanmar consonants)
 *  - Share button, keyboard shortcut "/" to focus the search
 *  - Offline-first cache (IndexedDB) and recent searches
 *  - Suggest-an-improvement form (Cloudflare Turnstile)
 *
 * Direction codes: "en" = English → Myanmar (the word typed is English), "my" = Myanmar → English.
 * Myanmar text is always marked lang="my", so style.css can give it its own font and line height.
 *
 * Modules: Config, Cache, Network, API, RecentSearches, CookieConsent, UI, App
 */

'use strict';

// ─── Config ──────────────────────────────────────────────────────────
const Config = Object.freeze({
  API_BASE: ((window.MYANDICT_CONFIG && window.MYANDICT_CONFIG.API_BASE) || '').replace(/\/+$/, ''),

  DEBOUNCE_MS:        300,
  SUGGEST_DEBOUNCE:   150,
  CACHE_TTL_MS:       24 * 60 * 60 * 1000,
  MAX_RECENT:         20,
  MIN_QUERY_LENGTH:   1,
  DB_NAME:            'MyanDictCache',
  DB_VERSION:         1,
  STORE_NAME:         'searches',
  RECENT_KEY:         'myan_dict_recent',
  COOKIE_ACCEPTED:    'myan_dict_cookie_ok',
  ONLINE_CHECK_INTERVAL: 10_000,
  SITE_NAME:          'MyanDict English–Myanmar Dictionary',
  HOME_TITLE:         'English ⇄ Myanmar Dictionary',
});

// Characters that are invisible but make two identical-looking Burmese words different strings (zero-width space, joiners,
// byte-order mark). Chat apps and some keyboards insert them between Burmese words; the server removes them too.
const INVISIBLE = /[​‌‍⁠﻿]/g;
function cleanInput(text) {
  return String(text == null ? '' : text).normalize('NFC').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
}

// localStorage can throw (private mode, blocked site data): a choice that cannot be saved is simply not saved.
const Store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* ignore */ } },
};


// ─── Cache (IndexedDB) ──────────────────────────────────────────────
const Cache = (() => {
  let db = null;

  function open() {
    return new Promise((resolve, reject) => {
      if (db) return resolve(db);
      if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB unavailable'));
      const req = indexedDB.open(Config.DB_NAME, Config.DB_VERSION);
      req.onupgradeneeded = (e) => {
        const idb = e.target.result;
        if (!idb.objectStoreNames.contains(Config.STORE_NAME)) {
          const store = idb.createObjectStore(Config.STORE_NAME, { keyPath: 'cacheKey' });
          store.createIndex('timestamp', 'timestamp', { unique: false });
        }
      };
      req.onsuccess = (e) => { db = e.target.result; resolve(db); };
      req.onerror = (e) => reject(e.target.error);
    });
  }

  function buildKey(query, lang) {
    return `${lang}:${query.toLowerCase().trim()}`;
  }

  async function put(query, lang, data) {
    try {
      const store = (await open())
        .transaction(Config.STORE_NAME, 'readwrite')
        .objectStore(Config.STORE_NAME);
      store.put({ cacheKey: buildKey(query, lang), query: query.toLowerCase().trim(), lang, data, timestamp: Date.now() });
    } catch { /* ignore */ }
  }

  async function get(query, lang) {
    try {
      const store = (await open())
        .transaction(Config.STORE_NAME, 'readonly')
        .objectStore(Config.STORE_NAME);
      return await new Promise((resolve) => {
        const req = store.get(buildKey(query, lang));
        req.onsuccess = () => {
          const record = req.result;
          if (!record) return resolve(null);
          if (Date.now() - record.timestamp > Config.CACHE_TTL_MS) {
            _deleteKey(record.cacheKey);
            return resolve(null);
          }
          resolve(record);
        };
        req.onerror = () => resolve(null);
      });
    } catch { return null; }
  }

  async function _deleteKey(key) {
    try {
      (await open()).transaction(Config.STORE_NAME, 'readwrite').objectStore(Config.STORE_NAME).delete(key);
    } catch { /* ignore */ }
  }

  async function purgeExpired() {
    try {
      const store = (await open()).transaction(Config.STORE_NAME, 'readwrite').objectStore(Config.STORE_NAME);
      const req = store.openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) return;
        if (Date.now() - cursor.value.timestamp > Config.CACHE_TTL_MS) cursor.delete();
        cursor.continue();
      };
    } catch { /* ignore */ }
  }

  return { open, put, get, purgeExpired };
})();


// ─── Network ─────────────────────────────────────────────────────────
const Network = (() => {
  let _online = navigator.onLine;
  const _listeners = [];

  function isOnline() { return _online; }
  function onChange(fn) { _listeners.push(fn); }
  function _notify() { _listeners.forEach((fn) => fn(_online)); }

  function init() {
    window.addEventListener('online',  () => { _online = true;  _notify(); });
    window.addEventListener('offline', () => { _online = false; _notify(); });
    setInterval(async () => {
      // Ask the server only while we believe we are OFFLINE, to notice the connection coming back. While online the
      // browser's own 'online'/'offline' events are enough.
      if (_online) return;
      try {
        const r = await fetch(`${Config.API_BASE}/api/health`, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(4000) });
        if (!_online && r.ok) { _online = true; _notify(); }
      } catch {
        if (_online && !navigator.onLine) { _online = false; _notify(); }
      }
    }, Config.ONLINE_CHECK_INTERVAL);
  }

  return { isOnline, onChange, init };
})();


// ─── API ─────────────────────────────────────────────────────────────
const API = (() => {
  let _controller = null;

  async function search(query, lang) {
    query = cleanInput(query);
    if (query.length < Config.MIN_QUERY_LENGTH) return { results: [], fromCache: false };

    if (_controller) _controller.abort();
    _controller = new AbortController();

    const cached = await Cache.get(query, lang);

    if (!Network.isOnline()) {
      return cached ? { results: cached.data, fromCache: true } : { results: [], fromCache: false, offline: true };
    }

    try {
      const url = `${Config.API_BASE}/api/search?q=${encodeURIComponent(query)}&lang=${lang}`;
      const res = await fetch(url, { signal: _controller.signal, headers: { 'Accept': 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const results = json.results || [];
      Cache.put(query, lang, results);
      return { results, fromCache: false };
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      if (cached) return { results: cached.data, fromCache: true };
      return { results: [], fromCache: false, error: err.message };
    }
  }

  /** Autocomplete suggestions */
  async function suggest(query, lang) {
    query = cleanInput(query);
    if (!query) return [];
    try {
      const res = await fetch(`${Config.API_BASE}/api/suggest?q=${encodeURIComponent(query)}&lang=${lang}`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) return [];
      return (await res.json()).suggestions || [];
    } catch { return []; }
  }

  /** The nearest ("did you mean") headwords when a search comes up empty */
  async function nearest(query, lang, limit = 3) {
    query = cleanInput(query);
    if (!query) return [];
    try {
      const res = await fetch(`${Config.API_BASE}/api/nearest?q=${encodeURIComponent(query)}&lang=${lang}&limit=${limit}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return [];
      return (await res.json()).nearest || [];
    } catch { return []; }
  }

  /** One word in full (the word page) */
  async function word(query, lang) {
    query = cleanInput(query);
    if (!query) return null;
    try {
      const res = await fetch(`${Config.API_BASE}/api/word?q=${encodeURIComponent(query)}&lang=${lang}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      return await res.json();
    } catch { return null; }
  }

  /** Words starting with a letter */
  async function browse(letter, lang, page = 1) {
    try {
      const res = await fetch(`${Config.API_BASE}/api/browse?letter=${encodeURIComponent(letter)}&lang=${lang}&page=${page}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      return await res.json();
    } catch { return null; }
  }

  async function submitSuggestion(payload) {
    const res = await fetch(`${Config.API_BASE}/api/suggestions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function publicConfig() {
    const res = await fetch(`${Config.API_BASE}/api/public-config`, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(5000) });
    return res.ok ? res.json() : {};
  }

  /** The word of the day (the same for everyone on the same UTC day). null when unavailable. */
  async function wordOfTheDay() {
    try {
      const res = await fetch(`${Config.API_BASE}/api/word-of-the-day`, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      const data = await res.json();
      return data && data.english_word ? data : null;
    } catch { return null; }
  }

  return { search, suggest, nearest, word, browse, submitSuggestion, publicConfig, wordOfTheDay };
})();


// ─── Recent Searches ─────────────────────────────────────────────────
const RecentSearches = (() => {
  function _load() { try { return JSON.parse(Store.get(Config.RECENT_KEY)) || []; } catch { return []; } }
  function _save(list) { Store.set(Config.RECENT_KEY, JSON.stringify(list)); }
  function add(query, lang) {
    const q = cleanInput(query).toLowerCase();
    if (!q) return;
    let list = _load().filter((item) => !(item.q === q && item.lang === lang));
    list.unshift({ q, lang, ts: Date.now() });
    if (list.length > Config.MAX_RECENT) list = list.slice(0, Config.MAX_RECENT);
    _save(list);
  }
  function getAll() { return _load(); }
  return { add, getAll };
})();


// ─── Cookie / local-storage notice ───────────────────────────────────
const CookieConsent = (() => {
  function init() {
    if (Store.get(Config.COOKIE_ACCEPTED)) return;
    const banner = document.getElementById('cookie-banner');
    if (!banner) return;
    banner.classList.remove('hidden');
    document.getElementById('cookie-accept').addEventListener('click', () => {
      Store.set(Config.COOKIE_ACCEPTED, '1');
      banner.classList.add('hidden');
    });
  }
  return { init };
})();


// ─── UI ──────────────────────────────────────────────────────────────
const UI = (() => {
  // DOM refs
  const $searchInput      = document.getElementById('search-input');
  const $searchClearBtn   = document.getElementById('search-clear-btn');
  const $searchForm       = document.getElementById('search-form');
  const $resultsContainer = document.getElementById('results-container');
  const $resultsCount     = document.getElementById('results-count');
  const $statusMessage    = document.getElementById('status-message');
  const $offlineBadge     = document.getElementById('offline-badge');
  const $recentSection    = document.getElementById('recent-section');
  const $recentList       = document.getElementById('recent-list');
  const $langBtns         = document.querySelectorAll('.lang-btn');
  const $langLabel        = document.getElementById('lang-label');
  const $suggestList      = document.getElementById('suggestions-list');
  const $alphabetBar      = document.getElementById('alphabet-bar');
  const $browseResults    = document.getElementById('browse-results');
  const $suggestModal     = document.getElementById('suggest-modal');
  const $footerSuggest    = document.getElementById('footer-suggest-link');

  let _currentLang    = 'en';
  let _debounceTimer  = null;
  let _suggestTimer   = null;
  let _lastQuery      = '';
  let _suggestIdx     = -1;
  let _suggestContext = null;
  let _turnstileToken = '';
  let _turnstileWidgetId = null;
  let _turnstileSiteKey = '';

  // ── Helpers ──

  function _escapeHtml(str) {
    if (str == null) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                      .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  /** The `lang` attribute for text in the language of a direction's headword ("en") or of its translation. */
  const _srcLang = (lang) => (lang === 'en' ? 'en' : 'my');
  const _dstLang = (lang) => (lang === 'en' ? 'my' : 'en');
  const _dstName = (lang) => (lang === 'en' ? 'Myanmar' : 'English');

  /** The words that translate one result row: the Myanmar words (English → Myanmar) or the English word. */
  function _translationsOf(entry, lang) {
    const list = lang === 'en' ? (entry.myanmar_words && entry.myanmar_words.length ? entry.myanmar_words : [entry.myanmar_word]) : [entry.english_word];
    return list.filter(Boolean);
  }

  // The Myanmar words recorded for ONE sense of a word ("meanings[].translations"). A word with several senses can have a
  // different Myanmar word for each, so this is shown under every definition. A single sense needs no repeat of the headline.
  function _renderSenseTranslations(list) {
    if (!Array.isArray(list) || list.length === 0) return '';
    return `<div class="dict-meaning-target"><span class="dict-meaning-target-label">Myanmar</span>${list.map((w) => `<span class="dict-meaning-target-word" lang="my">${_escapeHtml(w)}</span>`).join('')}</div>`;
  }

  function _renderExamples(examples, max) {
    if (!Array.isArray(examples) || !examples.length) return '';
    return examples.slice(0, max).map((x) =>
      `<div class="dict-example" lang="en">“${_escapeHtml(x.text)}”</div>` +
      (x.translation ? `<div class="dict-example-translation" lang="my">${_escapeHtml(x.translation)}</div>` : '')
    ).join('');
  }

  function _renderRelations(m) {
    let html = '';
    if (m.synonyms && m.synonyms.length) {
      html += `<div class="dict-syn-row"><span class="dict-syn-label">Similar:</span>${m.synonyms.map((s) => `<button class="dict-syn-chip" data-word="${_escapeHtml(s)}" data-lang="en">${_escapeHtml(s)}</button>`).join('')}</div>`;
    }
    if (m.antonyms && m.antonyms.length) {
      html += `<div class="dict-syn-row dict-ant-row"><span class="dict-syn-label">Opposite:</span>${m.antonyms.map((s) => `<button class="dict-ant-chip" data-word="${_escapeHtml(s)}" data-lang="en">${_escapeHtml(s)}</button>`).join('')}</div>`;
    }
    return html;
  }

  // ── Listen (text to speech) ──
  // The browser's own speech engine reads the English headword aloud. Myanmar has no voice here yet, so its button is shown
  // disabled ("coming soon").
  const _canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window && typeof window.SpeechSynthesisUtterance === 'function';
  const _SPEAKER_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 10v4h4l5 4V6L7 10H3zm13.5 2a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>';

  /** An installed English voice, the device's own (offline) ones first, then US, then UK. */
  function _englishVoice() {
    const voices = (window.speechSynthesis.getVoices && window.speechSynthesis.getVoices()) || [];
    const rank = (v) => (v.localService ? 0 : 10) + (/^en[-_]US$/i.test(v.lang) ? 0 : /^en[-_]GB$/i.test(v.lang) ? 1 : 2);
    return voices.filter((v) => /^en([-_]|$)/i.test(v.lang)).sort((a, b) => rank(a) - rank(b))[0] || null;
  }

  /** Reads the text aloud; pressing the button again while it speaks stops it. */
  function _toggleSpeech(btn, text) {
    const synth = window.speechSynthesis;
    if (btn.classList.contains('is-speaking')) { synth.cancel(); return; }
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    const voice = _englishVoice();
    if (voice) { utterance.voice = voice; utterance.lang = voice.lang; }
    utterance.rate = 0.9;
    const done = () => { btn.classList.remove('is-speaking'); btn.setAttribute('aria-pressed', 'false'); };
    utterance.onend = done;
    utterance.onerror = done;
    btn.classList.add('is-speaking');
    btn.setAttribute('aria-pressed', 'true');
    synth.speak(utterance);
  }

  /** The Listen row of a word page: ONE button, for the language of the headword. */
  function _listenButtonsHtml(lang, word) {
    const button = lang === 'en'
      ? `<button type="button" class="dict-listen-btn" data-action="listen-english" data-text="${_escapeHtml(word)}" aria-pressed="false"${_canSpeak ? '' : ' disabled title="This browser cannot read text aloud"'}>${_SPEAKER_ICON}<span>Listen in English</span></button>`
      : `<button type="button" class="dict-listen-btn" disabled>${_SPEAKER_ICON}<span>Listen in Myanmar · coming soon</span></button>`;
    return `<div class="dict-listen">${button}</div>`;
  }

  function _setStatus(text, type = 'info') {
    $statusMessage.textContent = text;
    $statusMessage.className = `alert ${type}`;
    $statusMessage.classList.remove('hidden');
  }

  function _clearStatus() {
    $statusMessage.classList.add('hidden');
    $statusMessage.textContent = '';
    $resultsCount.classList.add('hidden');
  }

  function _showLoading() {
    $resultsContainer.innerHTML = `<div class="loading-spinner"><div class="spinner"></div></div>`;
  }

  function _updateClearButton() {
    if (!$searchClearBtn) return;
    $searchClearBtn.classList.toggle('hidden', $searchInput.value.length === 0);
  }

  function _clearSearch() {
    $searchInput.value = '';
    _updateClearButton();
    _hideSuggestions();
    $searchInput.focus();
    _executeSearch('');
  }

  /** Looks a word up exactly, in a given direction (a chip, a related word, a card). */
  function _openWord(word, lang) {
    if (lang && lang !== _currentLang) _setMode(lang);
    $searchInput.value = word;
    _lastQuery = '';
    _executeSearch(word, true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ── URL Routing ──
  // The canonical, crawlable form is /word/<lang>/<term> (pre-rendered by a Pages Function); the older /?q=<term>&lang=<lang>
  // form is still accepted on read so shared links keep working.

  function _pushState(query, lang) {
    const url = query ? `/word/${lang}/${encodeURIComponent(query)}` : '/';
    history.pushState({ q: query, lang }, '', url);
  }

  function _readURL() {
    const pathMatch = window.location.pathname.match(/^\/word\/(en|my)\/([^/]+)\/?$/);
    if (pathMatch) {
      let q = pathMatch[2];
      try { q = decodeURIComponent(q); } catch { /* a broken escape: use the text as it came */ }
      return { q, lang: pathMatch[1] };
    }
    const params = new URLSearchParams(window.location.search);
    return { q: params.get('q') || '', lang: params.get('lang') === 'my' ? 'my' : 'en' };
  }

  // ── Autocomplete ──

  function _showSuggestions(items) {
    if (!items.length) { _hideSuggestions(); return; }
    _suggestIdx = -1;
    const lang = _srcLang(_currentLang);
    $suggestList.innerHTML = items.map((word, i) =>
      `<li role="option" class="suggestion-item" data-index="${i}" data-word="${_escapeHtml(word)}" lang="${lang}">${_escapeHtml(word)}</li>`
    ).join('');
    $suggestList.classList.remove('hidden');
  }

  function _hideSuggestions() {
    $suggestList.classList.add('hidden');
    $suggestList.innerHTML = '';
    _suggestIdx = -1;
  }

  function _navigateSuggestions(direction) {
    const items = $suggestList.querySelectorAll('.suggestion-item');
    if (!items.length) return;
    items.forEach((el) => el.classList.remove('active'));
    _suggestIdx += direction;
    if (_suggestIdx < 0) _suggestIdx = items.length - 1;
    if (_suggestIdx >= items.length) _suggestIdx = 0;
    items[_suggestIdx].classList.add('active');
    $searchInput.value = items[_suggestIdx].dataset.word;
  }

  // ── Share URL ──

  function _shareURL(word, lang) {
    return `${window.location.origin}/word/${lang}/${encodeURIComponent(word)}`;
  }

  // ── Page title of a word ──
  // The same title the server puts on /word/<lang>/<word> (functions/_lib/word.js, buildTitle): people search "water in
  // Myanmar" and "ရေ in English", so the title says that and carries the answer. A word with no translation yet is titled as a
  // meaning, never as a translation it does not have. test/website.test.mjs keeps the two identical.

  function _wordPageTitle(results, lang, word) {
    const seen = new Set();
    const translations = [];
    const add = (w) => {
      const t = String(w == null ? '' : w).trim();
      if (t && !seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); translations.push(t); }
    };
    results.forEach((r) => {
      if (lang === 'en') {
        (r.myanmar_words || [r.myanmar_word]).forEach(add);
        (r.meanings || []).forEach((m) => (m.translations || []).forEach(add));
      } else {
        add(r.english_word);
      }
    });
    const head = translations.length
      ? `${word} in ${lang === 'en' ? 'Myanmar' : 'English'}: ${translations.slice(0, 2).join(', ')}`
      : `${word} — meaning & definition`;
    return `${head} | ${Config.SITE_NAME}`;
  }

  function _copyToClipboard(text) {
    const done = () => { _setStatus('Link copied to clipboard!', 'info'); setTimeout(_clearStatus, 2000); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => prompt('Copy this link:', text));
    } else {
      prompt('Copy this link:', text);
    }
  }

  // ── Suggest improvement ──

  function _closeSuggestModal() {
    if (!$suggestModal) return;
    $suggestModal.classList.add('hidden');
    document.body.style.overflow = '';
    if (window.turnstile && _turnstileWidgetId !== null) {
      window.turnstile.reset(_turnstileWidgetId);
      _turnstileToken = '';
    }
  }

  async function _ensureTurnstile() {
    if (!_turnstileSiteKey) {
      try {
        const cfg = await API.publicConfig();
        _turnstileSiteKey = String(cfg.turnstile_site_key || '').trim();
      } catch {
        _turnstileSiteKey = '';
      }
    }

    if (!_turnstileSiteKey) {
      const errEl = document.getElementById('suggest-error');
      if (errEl) {
        errEl.textContent = 'Verification is not configured. Please try again later.';
        errEl.classList.remove('hidden');
      }
      return;
    }

    // The Turnstile script loads asynchronously: wait a moment for it.
    for (let i = 0; i < 50 && !window.turnstile; i++) await new Promise((r) => setTimeout(r, 100));
    if (!window.turnstile) return;
    if (!document.getElementById('suggest-turnstile')) return;
    if (_turnstileWidgetId !== null) {
      window.turnstile.reset(_turnstileWidgetId);
      _turnstileToken = '';
      return;
    }

    _turnstileWidgetId = window.turnstile.render('#suggest-turnstile', {
      sitekey: _turnstileSiteKey,
      theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
      callback: (token) => { _turnstileToken = token || ''; },
      'expired-callback': () => { _turnstileToken = ''; },
      'error-callback': () => { _turnstileToken = ''; },
    });
  }

  function _openSuggestModal(context) {
    if (!$suggestModal) return;
    _suggestContext = context || null;

    const errEl = document.getElementById('suggest-error');
    const okEl = document.getElementById('suggest-success');
    const definitionInput = document.getElementById('suggest-definition');

    document.getElementById('suggest-source-word').value = (context && context.source_word) || $searchInput.value.trim() || '';
    document.getElementById('suggest-language').value = ((context && context.source_lang) || _currentLang) === 'en' ? 'English → Myanmar' : 'Myanmar → English';
    document.getElementById('suggest-translation').value = (context && context.translation) || '';

    ['suggest-definition', 'suggest-example', 'suggest-notes', 'suggest-name', 'suggest-email'].forEach((id) => { document.getElementById(id).value = ''; });
    errEl.classList.add('hidden');
    errEl.textContent = '';
    okEl.classList.add('hidden');
    okEl.textContent = '';

    $suggestModal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    void _ensureTurnstile();
    definitionInput.focus();
  }

  async function _submitSuggestion() {
    const errEl = document.getElementById('suggest-error');
    const okEl = document.getElementById('suggest-success');
    const submitBtn = document.getElementById('suggest-submit');
    const val = (id) => document.getElementById(id).value.trim();
    const ctx = _suggestContext || {};

    const payload = {
      source_word: cleanInput(ctx.source_word || val('suggest-source-word')),
      source_lang: ctx.source_lang || _currentLang,
      english_word: (ctx.english_word || '').trim() || null,
      myanmar_word: (ctx.myanmar_word || '').trim() || null,
      suggested_definition: val('suggest-definition'),
      suggested_example: val('suggest-example') || null,
      notes: val('suggest-notes') || null,
      submitter_name: val('suggest-name') || null,
      submitter_email: val('suggest-email') || null,
      turnstile_token: _turnstileToken,
    };

    errEl.classList.add('hidden');
    errEl.textContent = '';
    okEl.classList.add('hidden');
    okEl.textContent = '';

    if (!payload.source_word || !payload.suggested_definition) {
      errEl.textContent = 'Word and suggested meaning are required.';
      errEl.classList.remove('hidden');
      return;
    }
    if (!payload.turnstile_token) {
      errEl.textContent = 'Please complete the verification challenge.';
      errEl.classList.remove('hidden');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting...';
    try {
      await API.submitSuggestion(payload);
      okEl.textContent = 'Thanks! Your suggestion has been submitted.';
      okEl.classList.remove('hidden');
      ['suggest-definition', 'suggest-example', 'suggest-notes', 'suggest-name', 'suggest-email'].forEach((id) => { document.getElementById(id).value = ''; });
      if (window.turnstile && _turnstileWidgetId !== null) {
        window.turnstile.reset(_turnstileWidgetId);
        _turnstileToken = '';
      }
    } catch (err) {
      errEl.textContent = err.message || 'Failed to submit suggestion.';
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Submit suggestion';
    }
  }

  // ── Rendering ──

  function _renderEmpty(query, nearestWords = []) {
    $resultsCount.classList.add('hidden');

    let html = `
      <div class="empty-state">
        <div class="empty-state-icon">🔍</div>
        <div class="empty-state-text">No results for “${_escapeHtml(query)}”</div>
        <div class="empty-state-hint">Check your spelling or try searching in the other direction.</div>
    `;

    if (nearestWords.length) {
      html += `
        <div class="empty-suggestions">
          <p class="empty-suggestions-label">Did you mean:</p>
          <div class="dict-related-list empty-suggestions-list">
            ${nearestWords.map((w) => `<button class="dict-related-word" data-word="${_escapeHtml(w)}" lang="${_srcLang(_currentLang)}">${_escapeHtml(w)}</button>`).join('')}
          </div>
        </div>
      `;
    }

    html += `
        <button type="button" class="contribute-link contribute-link-primary empty-submit-btn" data-action="suggest-new-word">
          ✏️ Submit “${_escapeHtml(query)}” as a new word
        </button>
      </div>
    `;

    $resultsContainer.innerHTML = html;

    $resultsContainer.querySelectorAll('.empty-suggestions .dict-related-word').forEach((btn) => {
      btn.addEventListener('click', () => {
        $searchInput.value = btn.dataset.word;
        _lastQuery = '';
        _executeSearch(btn.dataset.word, true);
      });
    });

    const submitBtn = $resultsContainer.querySelector('[data-action="suggest-new-word"]');
    if (submitBtn) {
      submitBtn.addEventListener('click', () => _openSuggestModal({ source_word: query, source_lang: _currentLang }));
    }
  }

  // The home screen's hero is the word of the day. It is fetched once per page view; if it cannot be loaded the page simply
  // shows the hint below it. A search started meanwhile is never overwritten.
  let _wotdPromise = null;
  let _welcomeToken = null;
  /** What the empty home screen says to do, in the language of the current direction. */
  function _welcomeHint(lang) {
    return lang === 'my'
      ? '<p class="welcome-hint">Type a Myanmar word above to find its English meaning.</p>'
      : '<p class="welcome-hint">Type an English word above to find its Myanmar translation.</p>';
  }

  /**
   * The word of the day card, oriented like the current direction: English → Myanmar shows the English word with its Myanmar
   * word below it, Myanmar → English shows the Myanmar word first with the English word below.
   */
  function _wotdHtml(w, lang) {
    const myFirst = lang === 'my' && Boolean(w.myanmar_word);
    const word = myFirst ? w.myanmar_word : w.english_word;
    const other = myFirst ? w.english_word : (w.myanmar_words && w.myanmar_words.length ? w.myanmar_words.join(' · ') : w.myanmar_word);
    const initial = (word.match(/\p{L}/u) || [word[0] || ''])[0].toUpperCase();
    return `
      <article class="wotd" data-initial="${_escapeHtml(initial)}" aria-label="Word of the day">
        <span class="wotd-tag">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l1.8 5.2L19 9l-5.2 1.8L12 16l-1.8-5.2L5 9l5.2-1.8L12 2zm7 12l.9 2.6L22.5 17.5l-2.6.9L19 21l-.9-2.6-2.6-.9 2.6-.9L19 14zM5 14l.9 2.6 2.6.9-2.6.9L5 21l-.9-2.6L1.5 17.5l2.6-.9L5 14z"/></svg>
          Word of the day
        </span>
        <h2 class="wotd-word" lang="${myFirst ? 'my' : 'en'}">${_escapeHtml(word)}</h2>
        ${w.part_of_speech ? `<p class="wotd-pos">${_escapeHtml(w.part_of_speech)}</p>` : ''}
        ${other ? `<p class="wotd-translation" lang="${myFirst ? 'en' : 'my'}">${_escapeHtml(other)}</p>` : ''}
        ${w.definition ? `<p class="wotd-def">${_escapeHtml(w.definition)}</p>` : ''}
        <button type="button" class="wotd-open" data-word="${_escapeHtml(word)}" data-lang="${myFirst ? 'my' : 'en'}">
          View word
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
        </button>
      </article>`;
  }

  function _renderWelcome() {
    $resultsCount.classList.add('hidden');
    const token = {};
    _welcomeToken = token;
    $resultsContainer.innerHTML = '<div class="wotd wotd-loading" aria-hidden="true"></div>';

    if (!_wotdPromise) _wotdPromise = API.wordOfTheDay();
    _wotdPromise.then((w) => {
      // only if this welcome is still on screen (the visitor may have searched meanwhile)
      if (_welcomeToken !== token || !$resultsContainer.querySelector('.wotd-loading')) return;
      $resultsContainer.innerHTML = (w ? _wotdHtml(w, _currentLang) : '') + _welcomeHint(_currentLang);
      const open = $resultsContainer.querySelector('.wotd-open');
      if (open) open.addEventListener('click', () => _openWord(open.dataset.word, open.dataset.lang));
    });
  }

  /**
   * Search results: one card per headword, with the translations (and the definition) of each part of speech.
   * Several rows with the same headword (work: noun, verb) become one card.
   */
  function _renderResults(results, lang, fromCache) {
    if (!results.length) return;

    const groups = new Map();
    results.forEach((entry) => {
      const sourceWord = lang === 'en' ? entry.english_word : entry.myanmar_word;
      const key = sourceWord.toLowerCase();
      if (!groups.has(key)) groups.set(key, { word: sourceWord, entries: [] });
      groups.get(key).entries.push(entry);
    });

    $resultsCount.textContent = groups.size === 1 ? '1 result' : `${groups.size} results`;
    $resultsCount.classList.remove('hidden');

    let html = '';
    let cardIndex = 0;
    for (const [, group] of groups) {
      const shareUrl = _shareURL(group.word, lang);

      // Sub-group by part of speech for a cleaner layout
      const posSections = new Map();
      group.entries.forEach((entry) => {
        const pos = entry.part_of_speech || '';
        if (!posSections.has(pos)) posSections.set(pos, []);
        posSections.get(pos).push(entry);
      });

      html += `<article class="dict-entry dict-entry-clickable" style="animation-delay:${cardIndex * 40}ms">`;
      html += `<div class="dict-entry-header"><div class="dict-header-left">`;
      html += `<button class="dict-word dict-word-link" data-word="${_escapeHtml(group.word)}" lang="${_srcLang(lang)}">${_escapeHtml(group.word)}</button>`;
      const posLabels = [...posSections.keys()].filter(Boolean);
      if (posLabels.length) {
        html += `<div class="dict-pos-badges">${posLabels.map((pos) => `<span class="dict-pos-badge">${_escapeHtml(pos)}</span>`).join('')}</div>`;
      }
      html += `</div>`;
      html += `<button class="share-btn" data-url="${_escapeHtml(shareUrl)}" title="Copy link to this word" aria-label="Share">`;
      html += `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;
      html += `</button></div>`;

      let sectionIdx = 0;
      for (const [, entries] of posSections) {
        html += `<div class="dict-sense${sectionIdx > 0 ? ' dict-sense-divider' : ''}">`;
        const translations = [...new Set(entries.flatMap((e) => _translationsOf(e, lang)))];
        html += `<div class="dict-sense-translations">`;
        html += `<span class="dict-sense-label">${_dstName(lang)}</span>`;
        html += `<span class="dict-sense-value" lang="${_dstLang(lang)}">${translations.map(_escapeHtml).join(', ')}</span>`;
        html += `</div>`;

        const def = entries.find((e) => e.definition);
        if (def) html += `<p class="dict-sense-def" lang="en">${_escapeHtml(def.definition)}</p>`;
        const ex = entries.find((e) => e.example_sentence);
        if (ex) {
          html += `<div class="dict-sense-example" lang="en">“${_escapeHtml(ex.example_sentence)}”</div>`;
        }
        html += `</div>`;
        sectionIdx++;
      }
      html += `</article>`;
      cardIndex++;
    }

    $resultsContainer.innerHTML = html;

    $resultsContainer.querySelectorAll('.share-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => { e.stopPropagation(); _copyToClipboard(btn.dataset.url); });
    });
    $resultsContainer.querySelectorAll('.dict-word-link').forEach((btn) => {
      btn.addEventListener('click', (e) => { e.stopPropagation(); _openWord(btn.dataset.word); });
    });
    $resultsContainer.querySelectorAll('.dict-entry-clickable').forEach((card) => {
      card.addEventListener('click', () => {
        const word = card.querySelector('.dict-word-link')?.dataset?.word;
        if (word) _openWord(word);
      });
    });

    if (fromCache) {
      _setStatus('Showing cached results — you appear to be offline.', 'cache-notice');
    } else {
      _clearStatus();
      $resultsCount.classList.remove('hidden');
    }
  }

  /** The full word page: headword, IPA, Listen, then one panel per part of speech, related words, "Suggest improvement". */
  function _renderWordDetail(data, lang) {
    if (!data || !data.results || !data.results.length) {
      _renderEmpty((data && data.query) || '');
      return;
    }

    if (_canSpeak) window.speechSynthesis.cancel();   // a word that was being read must not talk over the next page

    const results = data.results;
    const sourceWord = lang === 'en' ? results[0].english_word : results[0].myanmar_word;
    const targetLabel = _dstName(lang);

    $resultsCount.textContent = `Definition of “${sourceWord}”`;
    $resultsCount.classList.remove('hidden');
    document.title = _wordPageTitle(results, lang, sourceWord);

    const shareUrl = _shareURL(sourceWord, lang);
    let html = `<div class="dict-entry dict-entry-detail">`;
    html += `<button class="detail-back-btn" id="detail-back">← Back to results</button>`;

    html += `<div class="dict-entry-header">`;
    html += `<h1 class="dict-word dict-word-lg" lang="${_srcLang(lang)}">${_escapeHtml(sourceWord)}</h1>`;
    html += `<button class="share-btn" data-url="${_escapeHtml(shareUrl)}" title="Copy link" aria-label="Share">`;
    html += `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;
    html += `</button></div>`;

    // Pronunciation: the IPA of the English headword. A Myanmar word can translate several English words, so there it is
    // shown inside each panel (below) instead.
    const ipaRow = (entry) => (entry.pronunciation && entry.pronunciation.ipa
      ? `<div class="dict-pron-row"><span lang="en" title="Pronunciation of ${_escapeHtml(entry.english_word)}">/${_escapeHtml(entry.pronunciation.ipa)}/</span></div>`
      : '');
    if (lang === 'en') html += ipaRow(results.find((r) => r.pronunciation && r.pronunciation.ipa) || {});

    html += _listenButtonsHtml(lang, sourceWord);

    // One panel per entry (one entry = one word + one part of speech), already in a fixed part-of-speech order
    results.forEach((entry) => {
      const senses = entry.meanings && entry.meanings.length
        ? entry.meanings
        : [{ part_of_speech: entry.part_of_speech, definition: entry.definition, translations: [], examples: [], synonyms: [], antonyms: [] }];
      const pos = entry.part_of_speech || senses[0].part_of_speech || 'other';
      const headline = _translationsOf(entry, lang);

      html += `<div class="dict-pos-section">`;
      html += `<h2 class="dict-pos-heading">${_escapeHtml(pos)}</h2>`;
      html += `<div class="dict-translation-block">`;
      html += `<div class="dict-translation-label">${targetLabel}</div>`;
      html += `<div class="dict-translation" lang="${_dstLang(lang)}">${headline.map(_escapeHtml).join(' · ')}</div>`;
      html += `</div>`;
      if (lang === 'my') html += ipaRow(entry);

      if (senses.length === 1) {
        const m = senses[0];
        if (m.definition) html += `<div class="dict-definition" lang="en">${_escapeHtml(m.definition)}</div>`;
        if (m.usage_note) html += `<p class="dict-usage-note">${_escapeHtml(m.usage_note)}</p>`;
        html += _renderExamples(m.examples, 2);
        html += _renderRelations(m);
      } else {
        html += `<ol class="dict-meaning-list">`;
        senses.forEach((m) => {
          html += `<li class="dict-meaning-item">`;
          html += `<span class="dict-meaning-def" lang="en">${_escapeHtml(m.definition)}</span>`;
          if (lang === 'en') html += _renderSenseTranslations(m.translations);
          if (m.usage_note) html += `<p class="dict-usage-note">${_escapeHtml(m.usage_note)}</p>`;
          html += _renderExamples(m.examples, 1);
          html += _renderRelations(m);
          html += `</li>`;
        });
        html += `</ol>`;
      }
      html += `</div>`;
    });

    if (data.related && data.related.length) {
      html += `<div class="dict-related">`;
      html += `<h3 class="dict-related-title">Related words</h3>`;
      html += `<p class="dict-related-count">— ${data.related.length} word${data.related.length !== 1 ? 's' : ''} that start like <em>${_escapeHtml(sourceWord)}</em></p>`;
      html += `<div class="dict-related-list">`;
      data.related.forEach((w) => { html += `<button class="dict-related-word" data-word="${_escapeHtml(w)}" lang="${_srcLang(lang)}">${_escapeHtml(w)}</button>`; });
      html += `</div></div>`;
    }

    html += `<div class="dict-contribute">`;
    html += `<button type="button" class="contribute-link contribute-link-primary" data-action="suggest-improvement">✏️ Suggest improvement</button>`;
    html += `</div>`;
    html += `</div>`;

    $resultsContainer.innerHTML = html;

    $resultsContainer.querySelectorAll('.share-btn').forEach((btn) => btn.addEventListener('click', () => _copyToClipboard(btn.dataset.url)));
    $resultsContainer.querySelectorAll('[data-action="listen-english"]').forEach((btn) => {
      if (_canSpeak) btn.addEventListener('click', () => _toggleSpeech(btn, btn.dataset.text));
    });
    $resultsContainer.querySelectorAll('.dict-related-word').forEach((btn) => {
      btn.addEventListener('click', () => _openWord(btn.dataset.word, _currentLang));
    });
    $resultsContainer.querySelectorAll('.dict-syn-chip, .dict-ant-chip').forEach((btn) => {
      btn.addEventListener('click', () => _openWord(btn.dataset.word, btn.dataset.lang || _currentLang));
    });

    $resultsContainer.querySelectorAll('[data-action="suggest-improvement"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const primary = results[0] || {};
        _openSuggestModal({
          source_word: sourceWord,
          source_lang: lang,
          english_word: primary.english_word || (lang === 'en' ? sourceWord : ''),
          myanmar_word: primary.myanmar_word || (lang === 'my' ? sourceWord : ''),
          translation: _translationsOf(primary, lang).join(', '),
        });
      });
    });

    const backBtn = document.getElementById('detail-back');
    if (backBtn) backBtn.addEventListener('click', () => history.back());

    _clearStatus();
    $resultsCount.classList.remove('hidden');
  }

  // ── Alphabet Browse ──

  // English A–Z, and the Myanmar consonants in their traditional order (အ is the vowel carrier; ဥ ဧ ဩ are independent vowels).
  const ALPHABETS = {
    en: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split(''),
    my: ['က', 'ခ', 'ဂ', 'ဃ', 'င', 'စ', 'ဆ', 'ဇ', 'ဈ', 'ည', 'ဋ', 'ဌ', 'ဍ', 'ဎ', 'ဏ', 'တ', 'ထ', 'ဒ', 'ဓ', 'န', 'ပ', 'ဖ', 'ဗ', 'ဘ', 'မ', 'ယ', 'ရ', 'လ', 'ဝ', 'သ', 'ဟ', 'ဠ', 'အ', 'ဥ', 'ဧ', 'ဩ'],
  };

  /**
   * The ONE place the search direction changes. The whole page follows it: the title and the two direction buttons, the A-Z bar
   * (the Myanmar letters in Myanmar mode), the search box (its hint, label and language), the browse list of the other direction
   * and a page attribute (html[data-mode]) the stylesheet can use. The word of the day and the welcome hint are drawn by
   * _renderWelcome(), which the callers run when the home screen is showing.
   */
  function _setMode(lang) {
    _currentLang = lang === 'my' ? 'my' : 'en';
    const isMy = _currentLang === 'my';
    document.documentElement.dataset.mode = _currentLang;
    $langBtns.forEach((b) => {
      const isActive = b.dataset.lang === _currentLang;
      b.classList.toggle('active', isActive);
      b.setAttribute('aria-pressed', String(isActive));
    });
    if ($langLabel) $langLabel.textContent = isMy ? 'Myanmar — English' : 'English — Myanmar';
    $searchInput.placeholder = isMy ? 'Search a Myanmar word…' : 'Search an English word…';
    $searchInput.setAttribute('aria-label', isMy ? 'Search for a Myanmar word' : 'Search for an English word');
    $searchInput.setAttribute('lang', isMy ? 'my' : 'en');
    $browseResults.classList.add('hidden');                          // a list of the other direction's words no longer fits
    _buildAlphabetBar();
  }

  function _buildAlphabetBar() {
    const alphabet = ALPHABETS[_currentLang] || ALPHABETS.en;
    $alphabetBar.innerHTML = alphabet.map((letter) =>
      `<button class="alpha-btn" data-letter="${letter}" lang="${_srcLang(_currentLang)}">${letter}</button>`
    ).join('');
  }

  async function _browseLetter(letter, page = 1) {
    $alphabetBar.querySelectorAll('.alpha-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.letter === letter));

    $browseResults.classList.remove('hidden');
    $browseResults.innerHTML = `<div class="loading-spinner"><div class="spinner"></div></div>`;

    const lang = _currentLang;
    const data = await API.browse(lang === 'en' ? letter.toLowerCase() : letter, lang, page);
    if (lang !== _currentLang) return;                                // the direction changed while the list was loading
    if (!data || !data.words || !data.words.length) {
      $browseResults.innerHTML = `<p class="browse-empty">No words starting with “${_escapeHtml(letter)}”.</p>`;
      return;
    }

    let html = `<div class="browse-header">`;
    html += `<span class="browse-label">Words starting with <strong lang="${_srcLang(lang)}">${_escapeHtml(letter)}</strong></span>`;
    html += `<span class="browse-count">${data.total} word${data.total !== 1 ? 's' : ''}</span>`;
    html += `</div><div class="browse-word-grid">`;
    data.words.forEach((w) => {
      html += `<button class="browse-word" data-word="${_escapeHtml(w.word)}">`;
      html += `<span class="browse-word-text" lang="${_srcLang(lang)}">${_escapeHtml(w.word)}</span>`;
      if (w.part_of_speech) html += `<span class="browse-word-pos">${_escapeHtml(w.part_of_speech)}</span>`;
      html += `</button>`;
    });
    html += `</div>`;

    if (data.totalPages > 1) {
      html += `<div class="browse-pagination">`;
      if (page > 1) html += `<button class="browse-page-btn" data-letter="${_escapeHtml(letter)}" data-page="${page - 1}">← Previous</button>`;
      html += `<span class="browse-page-info">Page ${page} of ${data.totalPages}</span>`;
      if (page < data.totalPages) html += `<button class="browse-page-btn" data-letter="${_escapeHtml(letter)}" data-page="${page + 1}">Next →</button>`;
      html += `</div>`;
    }

    $browseResults.innerHTML = html;

    $browseResults.querySelectorAll('.browse-word').forEach((btn) => btn.addEventListener('click', () => _openWord(btn.dataset.word)));
    $browseResults.querySelectorAll('.browse-page-btn').forEach((btn) => {
      btn.addEventListener('click', () => _browseLetter(btn.dataset.letter, parseInt(btn.dataset.page, 10)));
    });
  }

  // ── Recent ──

  function _renderRecent() {
    const recent = RecentSearches.getAll();
    if (!recent.length) {
      $recentSection.classList.add('hidden');
      return;
    }
    $recentSection.classList.remove('hidden');
    $recentList.innerHTML = recent.map((item) => `
      <li>
        <button class="recent-item" data-query="${_escapeHtml(item.q)}" data-lang="${item.lang}">
          <span class="recent-item-lang">${item.lang === 'en' ? 'EN' : 'MY'}</span>
          <span lang="${_srcLang(item.lang)}">${_escapeHtml(item.q)}</span>
        </button>
      </li>
    `).join('');
  }

  // ── Offline ──

  function _updateOfflineBadge(online) {
    $offlineBadge.classList.toggle('hidden', online);
  }

  // ── Search Execution ──

  async function _executeSearch(query, exactLookup = false) {
    query = cleanInput(query);
    _updateClearButton();
    if (query.length < Config.MIN_QUERY_LENGTH) {
      _clearStatus();
      _renderWelcome();
      _lastQuery = '';
      _pushState('', _currentLang);
      document.title = Config.HOME_TITLE;
      return;
    }

    if (query === _lastQuery && !exactLookup) return;
    _lastQuery = query;

    // While the visitor is still typing (the debounced search) the autocomplete list stays; it closes when a word is chosen.
    if (exactLookup) _hideSuggestions();
    _showLoading();
    _clearStatus();
    _pushState(query, _currentLang);

    // An exact lookup is a word page: it sets its own title once the word is known (_renderWordDetail), so the title the
    // server wrote ("water in Myanmar: ရေ | ...") is never replaced by a plainer one while the word loads.
    if (!exactLookup) document.title = `${query} — ${Config.SITE_NAME}`;

    try {
      if (exactLookup) {
        const data = await API.word(query, _currentLang);
        if (data && data.results && data.results.length) {
          _renderWordDetail(data, _currentLang);
          RecentSearches.add(query, _currentLang);
          _renderRecent();
          return;
        }
        document.title = `${query} — ${Config.SITE_NAME}`;           // no exact match: fall through to a regular search
      }

      const { results, fromCache, offline, error } = await API.search(query, _currentLang);

      if (query !== _lastQuery) return;

      if (error && !results.length) {
        _setStatus('Unable to reach the dictionary. Please try again.', 'error');
        _renderEmpty(query);
        return;
      }
      if (offline && !results.length) {
        _setStatus('You are offline and no cached results are available for this word.', 'warning');
        _renderEmpty(query);
        return;
      }
      if (!results.length) {
        const nearestWords = await API.nearest(query, _currentLang);
        if (query !== _lastQuery) return;
        _renderEmpty(query, nearestWords);
        return;
      }

      _renderResults(results, _currentLang, fromCache);
      RecentSearches.add(query, _currentLang);
      _renderRecent();
    } catch (err) {
      if (err.name === 'AbortError') return;
      _setStatus('Something went wrong. Please try again.', 'error');
    }
  }

  // ── Event Handlers ──

  function _onInput() {
    clearTimeout(_debounceTimer);
    _updateClearButton();
    const query = cleanInput($searchInput.value);
    if (!query) {
      _clearStatus();
      _renderWelcome();
      _lastQuery = '';
      _renderRecent();
      _hideSuggestions();
      return;
    }
    clearTimeout(_suggestTimer);
    _suggestTimer = setTimeout(async () => {
      const suggestions = await API.suggest(query, _currentLang);
      if (cleanInput($searchInput.value) === query) _showSuggestions(suggestions);
    }, Config.SUGGEST_DEBOUNCE);

    _debounceTimer = setTimeout(() => _executeSearch(query), Config.DEBOUNCE_MS);
  }

  function _onSubmit(e) {
    e.preventDefault();
    clearTimeout(_debounceTimer);
    _hideSuggestions();
    _lastQuery = '';
    _executeSearch($searchInput.value, true);                        // exact lookup on Enter
  }

  function _onLangSwitch(e) {
    const btn = e.target.closest('.lang-btn');
    if (!btn) return;
    _setMode(btn.dataset.lang);
    if ($searchInput.value.trim()) {
      _lastQuery = '';
      _executeSearch($searchInput.value);
    } else {
      _renderWelcome();                                              // the word of the day, in the new direction
    }
  }

  function _onRecentClick(e) {
    const btn = e.target.closest('.recent-item');
    if (!btn) return;
    _openWord(btn.dataset.query, btn.dataset.lang);
  }

  function _onSuggestionClick(e) {
    const item = e.target.closest('.suggestion-item');
    if (!item) return;
    $searchInput.value = item.dataset.word;
    _hideSuggestions();
    _lastQuery = '';
    _executeSearch(item.dataset.word, true);
  }

  function _onKeyDown(e) {
    if (!$suggestList.classList.contains('hidden')) {
      if (e.key === 'ArrowDown') { e.preventDefault(); _navigateSuggestions(1); return; }
      if (e.key === 'ArrowUp')   { e.preventDefault(); _navigateSuggestions(-1); return; }
      if (e.key === 'Escape')    { _hideSuggestions(); return; }
      if (e.key === 'Enter' && _suggestIdx >= 0) {
        e.preventDefault();
        const items = $suggestList.querySelectorAll('.suggestion-item');
        if (items[_suggestIdx]) {
          $searchInput.value = items[_suggestIdx].dataset.word;
          _hideSuggestions();
          _lastQuery = '';
          _executeSearch($searchInput.value, true);
        }
      }
    }
  }

  /** Global keyboard shortcut: "/" to focus search */
  function _onGlobalKeyDown(e) {
    if (e.key === '/' && document.activeElement !== $searchInput &&
        !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement && document.activeElement.tagName)) {
      e.preventDefault();
      $searchInput.focus();
      $searchInput.select();
    }
  }

  function _onAlphabetClick(e) {
    const btn = e.target.closest('.alpha-btn');
    if (!btn) return;
    _browseLetter(btn.dataset.letter, 1);
  }

  function _onNetworkChange(online) {
    _updateOfflineBadge(online);
    if (online && _lastQuery) _executeSearch(_lastQuery);
  }

  /** Handle browser back/forward */
  function _onPopState() {
    const { q, lang } = _readURL();
    if (lang !== _currentLang) _setMode(lang);
    if (q) {
      $searchInput.value = q;
      _lastQuery = '';
      _executeSearch(q, true);
    } else {
      $searchInput.value = '';
      _lastQuery = '';
      _clearStatus();
      _renderWelcome();
      _renderRecent();
      document.title = Config.HOME_TITLE;
    }
    _updateClearButton();
  }

  // Close suggestions on outside click
  function _onDocClick(e) {
    if (!e.target.closest('.search-bar-wrap')) _hideSuggestions();
  }

  // ── Init ──

  function init() {
    _buildAlphabetBar();

    $searchInput.addEventListener('input', _onInput);
    $searchInput.addEventListener('keydown', _onKeyDown);
    if ($searchClearBtn) $searchClearBtn.addEventListener('click', _clearSearch);
    $searchForm.addEventListener('submit', _onSubmit);
    $langBtns.forEach((btn) => btn.addEventListener('click', _onLangSwitch));
    $recentList.addEventListener('click', _onRecentClick);
    $suggestList.addEventListener('click', _onSuggestionClick);
    $alphabetBar.addEventListener('click', _onAlphabetClick);
    document.addEventListener('keydown', _onGlobalKeyDown);
    document.addEventListener('click', _onDocClick);
    window.addEventListener('popstate', _onPopState);

    if ($footerSuggest) {
      $footerSuggest.addEventListener('click', (e) => {
        e.preventDefault();
        const typed = cleanInput($searchInput.value);
        _openSuggestModal({
          source_word: typed,
          source_lang: _currentLang,
          english_word: _currentLang === 'en' ? typed : '',
          myanmar_word: _currentLang === 'my' ? typed : '',
          translation: '',
        });
      });
    }

    const suggestClose = document.getElementById('suggest-close');
    const suggestCancel = document.getElementById('suggest-cancel');
    const suggestSubmit = document.getElementById('suggest-submit');
    if (suggestClose) suggestClose.addEventListener('click', _closeSuggestModal);
    if (suggestCancel) suggestCancel.addEventListener('click', _closeSuggestModal);
    if (suggestSubmit) suggestSubmit.addEventListener('click', _submitSuggestion);

    if ($suggestModal) {
      $suggestModal.addEventListener('click', (e) => { if (e.target === $suggestModal) _closeSuggestModal(); });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $suggestModal && !$suggestModal.classList.contains('hidden')) _closeSuggestModal();
    });

    Network.onChange(_onNetworkChange);
    _updateOfflineBadge(Network.isOnline());

    // Check the URL for an initial query (shareable links / bookmarks)
    const { q, lang } = _readURL();
    _setMode(lang);
    if (q) {
      $searchInput.value = q;
      _executeSearch(q, true);
    } else {
      _renderWelcome();
    }

    _renderRecent();
  }

  return { init };
})();


// ─── App (Bootstrap) ─────────────────────────────────────────────────
const App = (() => {
  async function init() {
    try {
      await Cache.open();
      Cache.purgeExpired();
    } catch {
      console.warn('IndexedDB unavailable — cache disabled.');
    }

    Network.init();
    UI.init();
    CookieConsent.init();
  }

  return { init };
})();

// Start when the DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => App.init());
} else {
  App.init();
}
