/**
 * Sitemap index at /sitemap.xml: the static pages (/sitemap-pages.xml) plus one /sitemap/<lang>/<page> per chunk of 5,000
 * entries in each language. The number of chunks comes from the API's /api/list, whose answer carries the total (asking for a
 * page past the end costs two reads and returns no words).
 */
import { apiBase, notConfigured } from './_lib/config.js';

export const SITEMAP_PAGE_SIZE = 5000;

async function countFor(base, lang) {
  try {
    const res = await fetch(`${base}/api/list?lang=${lang}&page=100000`);
    if (!res.ok) return 0;
    return (await res.json()).total || 0;
  } catch (_) {
    return 0;
  }
}

export async function onRequestGet(context) {
  const base = apiBase(context.env);
  if (!base) return notConfigured();
  const origin = new URL(context.request.url).origin;
  const [enTotal, myTotal] = await Promise.all([countFor(base, 'en'), countFor(base, 'my')]);

  const entries = [`${origin}/sitemap-pages.xml`];
  const enPages = Math.max(1, Math.ceil(enTotal / SITEMAP_PAGE_SIZE));
  const myPages = Math.max(1, Math.ceil(myTotal / SITEMAP_PAGE_SIZE));
  for (let i = 1; i <= enPages; i++) entries.push(`${origin}/sitemap/en/${i}`);
  for (let i = 1; i <= myPages; i++) entries.push(`${origin}/sitemap/my/${i}`);

  const sitemaps = entries.map((loc) => `<sitemap><loc>${loc}</loc></sitemap>`).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${sitemaps}</sitemapindex>`;
  return new Response(xml, { headers: { 'Content-Type': 'application/xml;charset=UTF-8', 'Cache-Control': 'public, max-age=3600' } });
}
