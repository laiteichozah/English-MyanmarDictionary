/**
 * Server-rendered word page — /word/<en|my>/<term>
 *
 * A Cloudflare Pages Function (dynamic route). It asks the API for the word, takes the static index.html (through the ASSETS
 * binding, so the navigation, footer, modals, CSS and JS never drift away from the real home page) and fills in:
 *   - a real <title>, <meta description>, canonical link, Open Graph tags and JSON-LD (DefinedTerm + BreadcrumbList)
 *   - the word card in #results-container, so a crawler, or a visitor without JavaScript, sees the definition at once
 *   - the search box, pre-filled with the word, and the direction buttons
 * script.js then starts as on any page and draws the full interactive word page over it.
 *
 * Search phrasing. People search "water in Myanmar" and "ရေ in English", so the title, the description and the page's own <h1>
 * say that, and carry the translation, so the answer is readable in the search result itself. A word without a translation
 * never claims one: it is titled as a meaning. dictionary/script.js builds the same title (_wordPageTitle).
 *
 * One address per word. The stored headword decides the canonical URL; a request that differs from it only in letter case
 * (/word/en/Water for "water") is a 301 to it. A word that does not exist is a 404 with "noindex".
 *
 * The page is patched with exact string replacements; test/website.test.mjs fails if index.html loses one of the anchors.
 */
import { apiBase, notConfigured } from '../../_lib/config.js';
import {
  SITE_NAME, TARGET_LANGUAGE, escapeHtml, jsonForScript, headwordOf, translationsOf, buildTitle, buildDescription,
  renderWordDetailHtml, renderNotFoundHtml,
} from '../../_lib/word.js';

export async function onRequestGet(context) {
  const { params, request, env } = context;
  const base = apiBase(env);
  if (!base) return notConfigured();

  const lang = String(params.lang || '').toLowerCase();
  // The path segment arrives still percent-encoded ("go%20out", Myanmar text as %E1%80...): decode it, or every phrase and every
  // Myanmar word is looked up under a name that does not exist.
  let term = String(params.term || '').trim();
  try { term = decodeURIComponent(term).trim(); } catch (_) { /* a broken escape: use the text as it came */ }
  term = term.normalize('NFC').replace(/[​‌‍⁠﻿]/g, '');

  if ((lang !== 'en' && lang !== 'my') || !term) return new Response('Not found', { status: 404 });

  let data = null;
  let upstreamDown = false;
  try {
    const res = await fetch(`${base}/api/word?q=${encodeURIComponent(term)}&lang=${lang}`);
    if (res.ok) data = await res.json(); else upstreamDown = res.status >= 500;
  } catch (_) { upstreamDown = true; }
  // The API being down is not "this word does not exist": a 404 would make a search engine forget a good page.
  if (upstreamDown) {
    return new Response('The dictionary is temporarily unavailable. Please try again in a few minutes.', {
      status: 503, headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Retry-After': '300', 'Cache-Control': 'no-store' },
    });
  }

  const found = !!(data && data.results && data.results.length);
  const pageUrl = new URL(request.url);

  // One address per word: looking a word up ignores letter case, so /word/en/Water and /word/en/water both find it; the one
  // that is not the stored spelling is a permanent redirect.
  let canonicalTerm = term;
  if (found) {
    const stored = headwordOf(data.results[0], lang);
    if (stored && stored.toLowerCase() === term.toLowerCase()) canonicalTerm = stored;
  }
  const wordUrl = `${pageUrl.origin}/word/${lang}/${encodeURIComponent(canonicalTerm)}`;
  if (found && canonicalTerm !== term) {
    return new Response(null, { status: 301, headers: { Location: wordUrl, 'Cache-Control': 'public, max-age=3600' } });
  }

  // The real home page: navigation, footer, modals, CSS and JS always match it exactly.
  const baseRes = await env.ASSETS.fetch(new Request(new URL('/', request.url), request));
  let html = await baseRes.text();

  let title, description, bodyHtml, sourceWord, jsonLd = [];
  if (found) {
    let firstDef;
    ({ html: bodyHtml, sourceWord, firstDef } = renderWordDetailHtml(data, lang));
    const translations = translationsOf(data.results, lang);
    title = buildTitle(sourceWord, lang, translations);
    description = buildDescription(sourceWord, lang, translations, firstDef);
    jsonLd = [
      {
        '@context': 'https://schema.org',
        '@type': 'DefinedTerm',
        name: sourceWord,
        url: wordUrl,
        inLanguage: lang,
        description: firstDef || description,
        inDefinedTermSet: { '@type': 'DefinedTermSet', name: SITE_NAME, url: pageUrl.origin + '/' },
      },
      {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'MyanDict', item: pageUrl.origin + '/' },
          { '@type': 'ListItem', position: 2, name: `${sourceWord} in ${TARGET_LANGUAGE[lang]}`, item: wordUrl },
        ],
      },
    ];
  } else {
    sourceWord = term;
    title = `${term} — ${SITE_NAME}`;
    description = `No definition found for "${term}" yet in the English ⇄ Myanmar Dictionary.`;
    bodyHtml = renderNotFoundHtml(term);
  }

  // Function replacers everywhere: a headword containing "$&" or "$1" must not be read as a replacement pattern.
  html = html.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapeHtml(title)}</title>`);
  html = html.replace(/<meta name="description" content="[^"]*">/, () => `<meta name="description" content="${escapeHtml(description)}">`);
  // A word that is not there is a 404 and says so ("noindex"); it gets no canonical link or social card.
  const headExtras = (found ? [
    `<link rel="canonical" href="${wordUrl}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${escapeHtml(SITE_NAME)}">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${wordUrl}">`,
    ...jsonLd.map((block) => `<script type="application/ld+json">${jsonForScript(block)}</script>`),
  ] : [`<meta name="robots" content="noindex">`]).join('\n  ');
  html = html.replace('</head>', () => `  ${headExtras}\n</head>`);

  // The word is the page's one <h1>: the home page's hero heading becomes a plain paragraph with the same look.
  if (found) {
    html = html.replace(/<h1 class="hero-title" id="lang-indicator">([\s\S]*?)<\/h1>/, (_, inner) => `<p class="hero-title" id="lang-indicator">${inner}</p>`);
  }
  html = html.replace('<div id="results-container" class="results-area"></div>', () => `<div id="results-container" class="results-area">${bodyHtml}</div>`);
  if (found) {
    html = html.replace('<div id="results-count" class="results-meta hidden"></div>', () => `<div id="results-count" class="results-meta">Definition of “${escapeHtml(sourceWord)}”</div>`);
  }
  html = html.replace(/(<input\s+id="search-input"[^>]*?)>/, (_, open) => `${open} value="${escapeHtml(term)}">`);
  if (lang === 'my') {
    html = html
      .replace('class="lang-btn active" data-lang="en" aria-pressed="true"', 'class="lang-btn" data-lang="en" aria-pressed="false"')
      .replace('class="lang-btn" data-lang="my" aria-pressed="false"', 'class="lang-btn active" data-lang="my" aria-pressed="true"')
      .replace('id="lang-label">English — Myanmar<', 'id="lang-label">Myanmar — English<');
  }

  return new Response(html, {
    status: found ? 200 : 404,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': found ? 'public, max-age=300' : 'public, max-age=60' },
  });
}
