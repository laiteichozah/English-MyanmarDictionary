// The Phrasebook page: a list of categories, and the sentences of one category (English with its Myanmar translation).
// The data comes from GET /api/phrases/categories and GET /api/phrases?category=<id>. The category is kept in the address
// (#c3), so a category can be shared and the browser's Back button returns to the list.
(function () {
  'use strict';

  var API_BASE = ((window.MYANDICT_CONFIG && window.MYANDICT_CONFIG.API_BASE) || '').replace(/\/+$/, '');
  var $status = document.getElementById('phrasebook-status');
  var $categories = document.getElementById('phrase-categories');
  var $list = document.getElementById('phrase-list');
  var $title = document.getElementById('phrase-title');
  var $titleMy = document.getElementById('phrase-title-my');
  var $items = document.getElementById('phrase-items');
  var $back = document.getElementById('phrase-back');

  var canSpeak = 'speechSynthesis' in window && typeof window.SpeechSynthesisUtterance === 'function';
  var SPEAKER = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 10v4h4l5 4V6L7 10H3zm13.5 2a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>';
  var cache = { categories: null, phrases: {} };

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  /** "ASKING FOR DIRECTIONS" -> "Asking for directions" (the source writes the category names in capitals). */
  function sentenceCase(text) {
    var t = String(text).toLowerCase();
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  function showStatus(message, type) {
    $status.textContent = message;
    $status.className = 'alert ' + (type || 'info');
  }
  function clearStatus() { $status.className = 'alert hidden'; $status.textContent = ''; }

  async function getJson(path) {
    var res = await fetch(API_BASE + path, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  async function loadCategories() {
    if (!cache.categories) cache.categories = (await getJson('/api/phrases/categories')).categories;
    return cache.categories;
  }

  async function showCategories() {
    $list.classList.add('hidden');
    $categories.classList.remove('hidden');
    document.title = 'Phrasebook — MyanDict';
    try {
      var categories = await loadCategories();
      clearStatus();
      if (!categories.length) { showStatus('The phrasebook is empty for now.', 'info'); return; }
      $categories.innerHTML = categories.map(function (c) {
        return '<button type="button" class="promo-card phrase-category" data-id="' + c.id + '">' +
          '<div class="promo-card-body">' +
          '<h3 class="promo-card-title">' + esc(sentenceCase(c.english)) + '</h3>' +
          '<p class="promo-card-desc" lang="my">' + esc(c.myanmar) + '</p>' +
          '<span class="promo-card-cta">' + c.count + ' phrase' + (c.count === 1 ? '' : 's') + '</span>' +
          '</div></button>';
      }).join('');
    } catch (e) {
      showStatus('The phrasebook could not be loaded. Please try again.', 'error');
    }
  }

  async function showCategory(id) {
    $categories.classList.add('hidden');
    $list.classList.remove('hidden');
    $items.innerHTML = '<li class="loading-spinner"><div class="spinner"></div></li>';
    $title.textContent = '';
    $titleMy.textContent = '';
    try {
      var data = cache.phrases[id] || (cache.phrases[id] = await getJson('/api/phrases?category=' + encodeURIComponent(id)));
      clearStatus();
      $title.textContent = sentenceCase(data.category.english);
      $titleMy.textContent = data.category.myanmar;
      document.title = sentenceCase(data.category.english) + ' — Phrasebook — MyanDict';
      $items.innerHTML = data.phrases.map(function (p) {
        return '<li class="phrase-item"><div class="phrase-text">' +
          '<div class="phrase-en" lang="en">' + esc(p.english) + '</div>' +
          '<div class="phrase-my" lang="my">' + esc(p.myanmar) + '</div></div>' +
          (canSpeak ? '<button type="button" class="phrase-speak" data-text="' + esc(p.english) + '" aria-label="Listen in English" title="Listen in English">' + SPEAKER + '</button>' : '') +
          '</li>';
      }).join('');
      window.scrollTo({ top: 0 });
    } catch (e) {
      $list.classList.add('hidden');
      showStatus('This category could not be loaded. Please try again.', 'error');
    }
  }

  function route() {
    var m = /^#c(\d+)$/.exec(location.hash);
    if (m) showCategory(m[1]); else showCategories();
  }

  function speak(button) {
    var synth = window.speechSynthesis;
    synth.cancel();
    var u = new SpeechSynthesisUtterance(button.getAttribute('data-text'));
    u.lang = 'en-US';
    u.rate = 0.9;
    synth.speak(u);
  }

  $categories.addEventListener('click', function (e) {
    var b = e.target.closest('.phrase-category');
    if (b) location.hash = 'c' + b.getAttribute('data-id');
  });
  $items.addEventListener('click', function (e) {
    var b = e.target.closest('.phrase-speak');
    if (b) speak(b);
  });
  $back.addEventListener('click', function () { location.hash = ''; history.replaceState(null, '', location.pathname); route(); });
  window.addEventListener('hashchange', route);
  route();
})();
