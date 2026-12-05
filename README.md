# English ⇄ Myanmar Dictionary

A fast, offline-capable English ⇄ Myanmar dictionary: plain HTML/CSS/JS in the browser, a Cloudflare Worker with a D1
database behind it, and Cloudflare Pages Functions that pre-render every word page for search engines.

It follows the structure and design of the English ⇄ Mara dictionary (`EngMaraDictionary`): the same three parts, the same
glass-card look and six colour themes (light and dark), the same word-page / browse / sitemap design. Where Myanmar needed
something different, it is called out below.

> **Before you publish:** the 184 sample entries in `worker/data/sample-words.jsonl` were written to make the dictionary work
> end to end. Their Myanmar translations and example sentences have **not** been reviewed by a second native speaker. Have them
> reviewed (or replace them with your own data) before the site goes public. Likewise read `privacy.html`, `terms.html` and
> `links-disclaimer.html`: they describe what the code actually does, but they name no operator, contact or jurisdiction.

---

## Project structure

```
English-MyanmarDictionary/
├── dictionary/                  ← the website (static HTML/CSS/JS, served by Cloudflare Pages)
│   ├── index.html               ← search app: hero, search, A–Z browser, word of the day, suggest form
│   ├── script.js                ← search, autocomplete, word page, browse, offline cache, suggest form (home page only)
│   ├── chrome.js                ← every page: dark mode, colour theme, appearance panel
│   ├── config.js                ← the ONE place the API address is written down
│   ├── style.css                ← design system (tokens, six themes, Myanmar script rules at the end)
│   ├── about.html  feedback.html  privacy.html  terms.html  links-disclaimer.html  404.html
│   ├── favicon_light.svg  favicon_dark.svg  robots.txt  _headers
│
├── functions/                   ← Cloudflare Pages Functions (server-side, for search engines and crawlers)
│   ├── word/[lang]/[term].js    ← /word/<en|my>/<word>: index.html + the word pre-rendered, title, canonical, JSON-LD
│   ├── browse/[lang].js, browse/[lang]/[page].js   ← /browse/<en|my>[/n]: A–Z lists of every word, plain links
│   ├── sitemap.xml.js, sitemap-pages.xml.js, sitemap/[lang]/[page].js
│   └── _lib/                    ← word.js (titles, markup), browse.js, config.js (API_BASE)
│
├── worker/                      ← the API (Cloudflare Worker + D1)
│   ├── src/worker.js            ← routes, validation, Turnstile, CORS
│   ├── src/queries.mjs          ← all SQL
│   ├── src/lib.mjs              ← pure helpers (normalisation, ranking, validation)
│   ├── migrations/              ← 0001_core.sql (dictionary), 0002_community.sql (suggestions, feedback, rate limits)
│   ├── data/sample-words.jsonl  ← the sample data, one English entry (word + part of speech) per line
│   ├── seed.sql                 ← generated from the data file by scripts/build-seed.mjs
│   ├── test/                    ← node:test suites (see "Tests")
│   └── wrangler.toml  package.json  .dev.vars.example
└── README.md
```

Not part of this version (the Mara dictionary has them): the admin dashboard with logins and an editorial workflow, the
offline snapshot for the Android app, "Help translate", credits. Suggestions and feedback are stored in D1 (see
[Reviewing what visitors send](#reviewing-what-visitors-send)); the dictionary itself is edited by changing the data file or
the database directly.

## How Myanmar is handled

- **Direction codes:** `en` = English → Myanmar, `my` = Myanmar → English (the Mara dictionary uses `mrh`). A word's address is
  `/word/en/water` or `/word/my/ရေ`.
- **Unicode only.** Text is Unicode Myanmar, not Zawgyi. The About page says so.
- **Fonts and line height.** Burmese stacks marks above and below the line, so Myanmar text is marked `lang="my"` everywhere
  and `style.css` (last section) gives it Noto Sans Myanmar, a taller line, no italics and no letter-spacing. The base font
  stacks also end in Noto Sans Myanmar, so a Burmese word inside an English sentence (a usage note) still renders properly.
- **Invisible characters.** Chat apps and some keyboards put a zero-width space (U+200B) between Burmese words. The browser and
  the API both strip U+200B/C/D, U+2060 and U+FEFF and normalise to NFC, so a pasted word still matches.
- **Search.** English uses a full-text prefix index (every word of the query must start a word of the headword). Burmese has no
  spaces and SQLite's tokenizer splits it at vowel signs, so Myanmar is searched by *prefix* on an index range scan, and, only if
  there is room left, by *any part of the word*.
- **A–Z.** English A–Z; Myanmar by the 33 consonants plus အ ဥ ဧ ဩ. Words sort by code point, which for Burmese follows the
  traditional consonant order.
- **Known limitation:** Burmese can be typed with different orders of the same marks (for example, vowel and medial signs).
  Only the invisible characters and NFC are normalised; reordering marks is not attempted. A word typed in an unusual order may
  not match until the data or the input is normalised further.
- **Listen:** English words are read by the browser's speech engine; the Myanmar button is shown as "coming soon".

## Local development

Requires Node.js 22+ (the tests use Node's built-in SQLite).

```bash
cd worker
npm install
cp .dev.vars.example .dev.vars        # Cloudflare's always-passing Turnstile test keys
npm run db:migrate:local              # creates the tables in a local D1
npm run db:seed:local                 # loads the sample words (an EMPTY database only)
npm run dev                           # the API at http://localhost:8787
```

Then, in another terminal, serve the site. `dictionary/config.js` finds the API at `localhost:8787` by itself:

```bash
cd dictionary
npx serve .                           # http://localhost:3000
```

To run the Pages Functions too (word pages, browse pages, sitemaps), from the project root:

```bash
npx wrangler pages dev dictionary --binding API_BASE=http://localhost:8787
```

### Editing the data

Edit `worker/data/sample-words.jsonl`, then `npm run seed:build` (regenerates `seed.sql`; `npm test` fails until you do).
One line is one English entry — a word and a part of speech:

```json
{"w":"work","pos":"verb","ipa":"wɜːrk","m":[{"d":"To do a job or a task.","my":["အလုပ်လုပ်"],"n":"usage note","ex":[["Father works in an office.","အဖေက ရုံးမှာ အလုပ်လုပ်တယ်။"]]}]}
```

Every Myanmar word of an entry also becomes a Myanmar entry of the same concept, so it can be looked up. The seed uses fixed ids:
load it only into an empty database. For real data, write your own import against the schema in `migrations/0001_core.sql`
(`concepts` → `entries` → `meanings` → `translations` / `examples`), and set `status = 'approved'` on what may be shown.

## Deployment

1. **Database.** `cd worker && npx wrangler d1 create myandict`, paste the `database_id` into `wrangler.toml`, then
   `npm run db:migrate:remote` and (empty database only) `npm run db:seed:remote`.
2. **Turnstile.** Create a Turnstile widget in the Cloudflare dashboard. `npx wrangler secret put TURNSTILE_SECRET`, and set the
   public `TURNSTILE_SITE_KEY` as a variable of the Worker. `npx wrangler secret put RATE_LIMIT_SALT` with any long random
   string (it salts the hash of visitors' IP addresses).
3. **Worker.** `npm run deploy` → `https://myandict-api.<account>.workers.dev`. Optionally give it a hostname in `wrangler.toml`
   (`routes`), but keep `workers_dev = true` (see the comment there).
4. **Website.** Create a Pages project from `dictionary/` (build command: none; output directory: `dictionary`; the
   `functions/` folder is picked up from the project root). In its settings add the variable `API_BASE` = the Worker address
   from step 3.
5. **Point the browser at the API.** Put that same address in `dictionary/config.js` (production branch).
6. **Domain.** Set your domain in `dictionary/robots.txt` (the `Sitemap:` line) before launch. Then in Google Search Console add the
   site, submit `sitemap.xml` and request indexing for a few word pages.

Pre-launch checklist: sample data reviewed · `config.js` and `API_BASE` set · Turnstile keys set · `robots.txt` sitemap line ·
legal pages checked · a different brand name, if you do not want "MyanDict" (search the project for `MyanDict`: it is in every page, in `script.js` and in `functions/_lib/`).

## Reviewing what visitors send

Word suggestions and feedback are written to the `suggestions` and `feedback` tables. They are never shown publicly.

```bash
npm run db:inbox         # new suggestions
npm run db:feedback      # new feedback
```

To act on a suggestion, change the data (or the database), then mark the row:
`npx wrangler d1 execute myandict --remote --command "UPDATE suggestions SET status = 'done' WHERE id = 12"`.

## API

All responses are JSON. Only `approved` entries are ever returned. `lang` is the language of the word being looked up.

| Endpoint | Parameters | Returns |
|---|---|---|
| `GET /api/search` | `q`, `lang`, `limit` (≤100), `offset` | `{ query, lang, count, results: [card] }`, exact word first |
| `GET /api/suggest` | `q`, `lang` | `{ suggestions: [word, …] }` (8 headwords starting with `q`) |
| `GET /api/nearest` | `q`, `lang`, `limit` | `{ nearest: [word, …] }` ("did you mean") |
| `GET /api/word` | `q`, `lang` | `{ query, lang, count, results: [entry], related: [word, …] }` |
| `GET /api/browse` | `letter`, `lang`, `page` | `{ letter, lang, page, perPage, total, totalPages, words: [{ word, part_of_speech }] }` |
| `GET /api/word-of-the-day` | | one card; the same word for everyone on a UTC day |
| `GET /api/stats` | | counts for the About page |
| `GET /api/sitemap-words` | `lang`, `offset`, `limit` | every headword with a `lastmod`, for sitemaps and the A–Z pages |
| `GET /api/public-config` | | `{ turnstile_site_key }` |
| `GET /api/health` | `deep=1` also asks the database | `{ status: "ok" }`, or 503 |
| `POST /api/suggestions` | `source_word`, `source_lang`, `suggested_definition`, optional `english_word`, `myanmar_word`, `suggested_example`, `notes`, `submitter_name`, `submitter_email`, `turnstile_token` | `201 { success, id }` |
| `POST /api/feedback` | `subject`, `message`, optional `email`, `reply_requested`, `turnstile_token` | `201 { success, id }` |

A **card** is `{ id, english_word, myanmar_word, myanmar_words: [...], part_of_speech, definition, example_sentence, example_translation }`.
An **entry** (from `/api/word`) is a card plus `pronunciation: { ipa, audio_url, accent }` and
`meanings: [{ part_of_speech, definition, usage_note, translations: [...], examples: [{ text, translation }], synonyms, antonyms }]`.
In `en` mode `myanmar_words` are the translations; in `my` mode `myanmar_word` is the word that was looked up and `english_word` is
what it translates. Errors are `{ "error": "…" }` with the usual status codes (400, 404, 405, 429 with `Retry-After`, 500, 503); the
cause of a 500 goes to the Worker's log, never to the visitor. The two POST endpoints check the Turnstile token, then allow 5
submissions per hour per visitor (counted under a salted hash of the IP address).

## Tests

```bash
cd worker && npm test
```

53 tests, no network. They run the real Worker and the real Pages Functions against an in-memory SQLite loaded with the real
migrations and seed:

- `lib.test.mjs` — normalisation (zero-width characters), query building, edit distance on Burmese, daily word, validation
- `api.test.mjs` — every endpoint: search ranking in both directions, FTS operators in input, homographs, rate limiting, 500s that do not leak
- `data.test.mjs` — the data file: complete entries, Myanmar words really in Myanmar script, antonyms mutual, `seed.sql` up to date
- `website.test.mjs` — pages and links, shared navigation/footer, element ids and CSS classes the scripts use, the word page
  (title, canonical, 301, 404/noindex, 503, JSON-LD), browse and sitemap functions, server and browser build the same title,
  WCAG AA contrast (4.5:1) for text, links and buttons in all 6 themes × light/dark

## Licence

Set one before publishing. The sample data is not licensed for reuse.
