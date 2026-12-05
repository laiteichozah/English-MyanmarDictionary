/**
 * Where the Pages Functions find the dictionary API.
 *
 * Set `API_BASE` as an environment variable of the Pages project (Settings → Variables), to the address of the deployed Worker,
 * e.g. https://myandict-api.<account>.workers.dev. Use the workers.dev address, not a custom hostname of the SAME zone as the
 * site: a Pages Function cannot fetch a Worker of its own zone by hostname (Cloudflare error 1042).
 * For local work:  npx wrangler pages dev dictionary --binding API_BASE=http://localhost:8787
 */
export function apiBase(env) {
  const base = String((env && env.API_BASE) || '').trim().replace(/\/+$/, '');
  return base || null;
}

export const notConfigured = () =>
  new Response('The API_BASE environment variable of this Pages project is not set.', {
    status: 500, headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Cache-Control': 'no-store' },
  });
