/**
 * /browse/<en|my> — the index of the A–Z pages of one language: a link to every page, labelled with its first and last word.
 * See functions/_lib/browse.js for why these pages exist and how they are built.
 */
import { renderIndex } from '../_lib/browse.js';

export async function onRequestGet(context) {
  return renderIndex(String(context.params.lang || '').toLowerCase(), context);
}
