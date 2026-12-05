/**
 * /browse/<en|my>/<n> — page n of the A–Z list: 200 words, each a link to its word page, and the neighbouring pages.
 * See functions/_lib/browse.js for why these pages exist and how they are built.
 */
import { renderPage } from '../../_lib/browse.js';

export async function onRequestGet(context) {
  return renderPage(String(context.params.lang || '').toLowerCase(), String(context.params.page || ''), context);
}
