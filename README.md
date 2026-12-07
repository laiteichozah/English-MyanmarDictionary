# English ⇄ Myanmar Dictionary

A fast, offline-capable English ⇄ Myanmar dictionary: plain HTML/CSS/JS in the browser, a Cloudflare Worker with a D1
database behind it, and Cloudflare Pages Functions that pre-render every word page for search engines.

It follows the structure and design of the English ⇄ Mara dictionary (`EngMaraDictionary`): the same three parts, the same
glass-card look and six colour themes (light and dark), the same word-page / browse / sitemap design. Where Myanmar or the
data needed something different, it is called out below.

The data is a Myanmar dictionary database (`worker/migrations/myandict.sqlite`, **never committed**: see `.gitignore`):
about **56,600 English words and phrases**, each with its Myanmar meaning for every part of speech and its IPA, plus a
**phrasebook** of 690 sentences. Searching works both ways: English → Myanmar, and Myanmar → English through an index of the
Myanmar terms found in the definitions (88,000 of them).

---

## Project structure

```
English-MyanmarDictionary/
├── dictionary/                  ← the website (static HTML/CSS/JS, served by Cloudflare Pages)
│   ├── index.html  script.js    ← search app: search, autocomplete, word page, A–Z browser, word of the day, suggest form
│   ├── phrasebook.html  phrasebook.js   ← the phrasebook: categories, then the sentences of one
│   ├── about.html  feedback.html  privacy.html  terms.html  links-disclaimer.html  404.html
│   ├── chrome.js                ← every page: dark mode, colour theme, appearance panel
│   ├── config.js                ← the ONE place the API address is written down
│   ├── style.css                ← design system (tokens, six themes, Myanmar script rules, phrasebook)
│   └── favicon_*.svg  robots.txt  _headers
│
├── functions/                   ← Cloudflare Pages Functions (server-side, for search engines and crawlers)
│   ├── word/[lang]/[term].js    ← /word/<en|my>/<word>: index.html + the word pre-rendered, title, canonical, JSON-LD
│   ├── browse/[lang].js, browse/[lang]/[page].js   ← /browse/<en|my>[/n]: A–Z lists of every word, plain links
│   ├── sitemap.xml.js, sitemap-pages.xml.js, sitemap/[lang]/[page].js
│   └── _lib/                    ← word.js (titles, markup), browse.js, config.js (API_BASE)
│
├── worker/                      ← the API (Cloudflare Worker + D1) and the data tools
│   ├── src/worker.js            ← routes, validation, Turnstile, CORS
│   ├── src/queries.mjs          ← all SQL
│   ├── src/definition.mjs       ← reads the part-of-speech tags in a definition; finds the Myanmar search terms
│   ├── src/lib.mjs              ← normalisation, validation, helpers
│   ├── migrations/              ← 0001/0002 (the first, sample-data tables + visitors' messages), 0003 (the dictionary)
│   ├── scripts/                 ← import-source.mjs (source database → SQL chunks), load-chunks.mjs (chunks → D1)
│   ├── test/                    ← node:test suites, with a small fixture that goes through the real importer
│   └── wrangler.toml  package.json  .dev.vars.example
├── wrangler.toml                ← the Pages project (output directory, API_BASE)
└── README.md
```

Not part of this version (the Mara dictionary has them): an admin dashboard with logins, the offline snapshot for the Android
app, "Help translate", credits. Suggestions and feedback are stored in D1 (see [Reviewing what visitors send](#reviewing-what-visitors-send)).

## The data

**What is used.** The source database has these readable tables, and they are all used:

| Source table | Becomes | Notes |
|---|---|---|
| `myandict_content` (64,000 rows) | `dict_words` (56,600) | headword, Myanmar definition with tags like `(n) … (v) …`, IPA |
| (the definitions) | `dict_terms` (88,000) | the Myanmar terms a definition is made of, for Myanmar → English search |
| `e_category`, `e_sentence` | `phrase_categories` (23), `phrases` (690) | the phrasebook |

**What is not used.** `myandict_detail` (21,000 rows) is **encrypted** by the application the database came from; it is not read
and nothing here tries to. 7,300 entries have an empty definition (their content was probably in the encrypted part) and are left
out, as are two fragments (`_natured`). The importer reports every count.

**Zawgyi.** About 440 texts are in the old Zawgyi encoding, which shows as garbage on current phones. Two different cases:

- The **phrasebook** (23 category names, 690 sentences) is genuine Zawgyi. The importer converts it with `rabbit-node` (a dev
  dependency) and reads the result back: a text that still has a Zawgyi sign afterwards is left out, never shown garbled.
- The **word table** is Unicode with 40 stray signs: `ၤ ႋ ႌ ႍ` are the Zawgyi way of writing the *kinzi*, so `သဘောၤ` should be
  `သင်္ဘော` (ship), `သချာၤ` → `သင်္ချာ` (mathematics), `အကျႌ` → `အင်္ကျီ` (shirt). `repairKinzi()` writes the kinzi where Unicode wants it. The
  word table is **never** passed through the converter, because `rabbit-node` damages Unicode text (`စိတ်` becomes `စိတျ`); two entries
  whose text is really Zawgyi are left out.

Detection is deliberately conservative (a Zawgyi-only letter, or the vowel sign E before its consonant at the start of a word),
because converting text that is not Zawgyi is destructive. Google's `myanmar-tools` would be the usual detector, but its npm package
(1.2.0) is published without its build and cannot load. The importer needs `rabbit-node` (`npm install` brings it); without it, it
stops, or with `--allow-missing-zawgyi-tools` leaves those texts out.

**How a definition is read** (`src/definition.mjs`). A word's whole entry is one text: `(n) ရေ။(ပင်လယ်၊မြစ်)ရေပြင်။ရေထု။ (v) အပင်ရေလောင်း`.
It is split at the tags into one meaning per part of speech: noun, verb, adjective … ; forms of a word (`v[pp]` past participle,
`n[pl]` plural, `Adj[sup]` superlative …) are marked as forms; notes like `(Brit )` or `(medical)` become labels; the first short
Myanmar piece is the headline shown in large type. Nothing of this is stored: it is read from the text each time a word is shown.

## Designed for D1's free plan

D1's free plan allows **100,000 row writes and 5,000,000 row reads a day**, counts every index entry as a write, and a Worker gets
about 10 ms of CPU per request. So:

- Every table is `WITHOUT ROWID`: the primary key is the table, so a row costs one write and there is no second index. There is no
  full-text index; search is a prefix range scan (`go` finds `go`, `go ahead`, `go away`, `goal` …, in order).
- Nothing is counted by scanning. The statistics, the number of words per letter and where each page of the A–Z lists starts
  (`dict_guides`) are computed when the data is imported and stored (`dict_meta`, `dict_guides`), so a page of the A–Z lists is an
  index seek, however far into the alphabet. The word of the day is picked from a stored list of 365.
- `test/api.test.mjs` runs `EXPLAIN QUERY PLAN` on every hot query and fails if one scans a table.
- Loading everything is about **146,000 row writes**: 1.6 days at 90,000 a day. `scripts/load-chunks.mjs` loads chunk by chunk
  within a budget, remembers what is loaded, and carries on the next day. On Workers Paid, one run does it all.

If the plan is upgraded later nothing needs to change except the load command.

## Moving to the real data

**Done on 7 December 2026:** the data is loaded, the new Worker and website are live, and the sample tables are removed (`0004`). The steps below are kept for a future re-import. The live site was first deployed with a 184-word sample. The new Worker and website read the new `dict_*` tables, so the move is:

```bash
cd worker
npm install                                            # (rabbit-node converts the phrasebook's Zawgyi texts)
npm run import                                         # source database → data/build/*.sql (about 15 MB) and manifest.json
npx wrangler d1 migrations apply myandict --remote     # creates the dict_* tables next to the old ones (0003); the live site is unaffected
npm run db:load:remote                                 # loads up to 90,000 row writes, then stops
npm run db:load:remote                                 # … run it again after 00:00 UTC, until it says "All chunks are loaded"
```

Then, **once everything is loaded**, switch over, in this order: (1) `npm run deploy` in `worker/` (the new Worker); (2) delete the
old Pages project and create it again from the GitHub repository ([Deployment](#deployment), step 5): its first build publishes the
new website; (3) remove the old tables with a new migration `0004` that drops the tables of `0001` (`languages … entries_fts`).
Until step 1 the old site keeps answering from the old tables. Between steps 1 and 2 the old website cannot read the new Worker's
answers: do them within a few minutes of each other.

`npm run db:load:local` loads the same chunks into the local development database.

## Local development

Requires Node.js 22+ (the tests use Node's built-in SQLite).

```bash
cd worker
npm install
cp .dev.vars.example .dev.vars        # Cloudflare's always-passing Turnstile test keys
npm run db:migrate:local              # the tables, in a local D1
npm run import && npm run db:load:local   # the data (needs the source database)
npm run dev                           # the API at http://localhost:8787
```

Then serve the site (`dictionary/config.js` finds the API at `localhost:8787` by itself):

```bash
cd dictionary && npx serve .          # http://localhost:3000
```

To run the Pages Functions too (word pages, A–Z pages, sitemaps), from the project root:
`npx wrangler pages dev dictionary --binding API_BASE=http://localhost:8787`.

## How Myanmar is handled

- **Direction codes:** `en` = English → Myanmar, `my` = Myanmar → English. A word's address is `/word/en/water` or `/word/my/ရေ`.
- **Unicode only.** The source's Zawgyi texts are converted at import. The About page tells visitors the site is Unicode.
- **Fonts and line height.** Burmese stacks marks above and below the line, so Myanmar text is marked `lang="my"` everywhere and
  `style.css` gives it Noto Sans Myanmar, a taller line, no italics and no letter-spacing.
- **Invisible characters.** Chat apps and some keyboards put a zero-width space (U+200B) between Burmese words. The browser, the
  API and the importer strip U+200B/C/D, U+2060 and U+FEFF and normalise to NFC.
- **Myanmar → English** looks the typed text up as a Myanmar term *or the start of one* (`သွား` finds `သွားသည်`, the term of "go").
  The terms are the pieces of every definition between `။`, `၊` and spaces that are entirely Myanmar and 2–24 letters long. A term
  lists the English words it is a meaning of: the words for which it is the *first* meaning come first, then shorter words.
- **A–Z.** English A–Z; Myanmar by the 33 consonants plus အ ဥ ဧ ဩ. Terms sort by code point, which for Burmese follows the
  traditional consonant order.
- **Known limits.** Burmese can be typed with different orders of the same marks; only invisible characters and NFC are
  normalised, so a word typed in an unusual order may not match. A term in the middle of a longer one is not found (only
  prefixes are: a middle-of-word search would read every row, which the free plan cannot afford).

## Deployment

**Currently live** (Cloudflare account *Beilaiteichozah's Account*): the website at `https://myandict.pages.dev`, the API at
`https://myandict-api.english-myanmar-dictionary-worker.workers.dev`, the D1 database `myandict`. If your login can see more
than one Cloudflare account, set `CLOUDFLARE_ACCOUNT_ID=32f324d2be7cb653172aa757d67197eb` for the commands below
(`worker/wrangler.toml` names it already; the Pages config cannot).

1. **Database.** `cd worker && npx wrangler d1 create myandict`, paste the `database_id` into `wrangler.toml`, then
   `npm run db:migrate:remote` and load the data ([Moving to the real data](#moving-to-the-real-data)).
2. **Worker.** `npm run deploy` (in `worker/`). The first deploy of an account registers its workers.dev subdomain; the address
   is printed. Optionally give the Worker a hostname in `wrangler.toml` (`routes`), but keep `workers_dev = true`.
3. **Secrets.** `npx wrangler secret put RATE_LIMIT_SALT` with any long random string (it salts the hash of visitors' IP addresses).
4. **Turnstile** (the suggestion and feedback forms need it). In the Cloudflare dashboard, *Turnstile → Add widget*, with the
   hostname of the site. Set the secret **with the value on its own line**: `npx wrangler secret put TURNSTILE_SECRET`, and paste
   the key when asked (not after the name). Put the public site key in `worker/wrangler.toml` as `[vars] TURNSTILE_SITE_KEY`, and
   deploy the Worker again. If a Turnstile widget shows error 110200, the widget's *Hostnames* list lacks the site's hostname.
5. **Website: hosted from this GitHub repo.** The website is a Cloudflare Pages project connected to the repository: every push to
   `main` publishes it (and every other branch gets a preview address). Connect it once in the Cloudflare dashboard, *Workers & Pages →
   Create → Pages → Connect to Git*, choose this repository, and set:

   | Setting | Value |
   |---|---|
   | Project name | `myandict` (must match `name` in the root `wrangler.toml`) |
   | Production branch | `main` |
   | Framework preset | None |
   | Build command | *(empty)* |
   | Build output directory | `dictionary` |
   | Root directory | *(empty: the repository root, where `functions/` and `wrangler.toml` are)* |

   The root `wrangler.toml` then supplies the output directory and `API_BASE`, so nothing else is set in the dashboard. A project
   cannot be switched between *direct upload* and *Git*: the first version of this site was uploaded directly
   (`wrangler pages deploy`), so that project is deleted and recreated from Git. **Order matters**: connect the repository only when `main` matches what the live Worker serves (true since the switch-over
   of 7 December 2026), because the first Git build publishes whatever is on `main` (see
   [Moving to the real data](#moving-to-the-real-data)). After that, do not run `wrangler pages deploy` by hand: push instead.
   The API Worker is still deployed with `npm run deploy` in `worker/` (GitHub cannot host a Worker).
6. **Point the browser at the API.** The same Worker address is in `dictionary/config.js`; keep it and `API_BASE` equal.
7. **Domain.** With your own domain, add it to the Pages project and to the Turnstile widget's hostnames, change the `Sitemap:` line
   of `dictionary/robots.txt`, and in Google Search Console add the site, submit `sitemap.xml` and request indexing.

Pre-launch checklist: the real data loaded and spot-checked by a Myanmar speaker · Turnstile working (send yourself a test
message from the Feedback page) · legal pages checked · a different brand name, if you do not want "MyanDict" (search the
project for `MyanDict`).

## Reviewing what visitors send

Word suggestions and feedback are written to the `suggestions` and `feedback` tables. They are never shown publicly.

```bash
npm run db:inbox         # new suggestions
npm run db:feedback      # new feedback
```

To act on a suggestion, change the data, then mark the row:
`npx wrangler d1 execute myandict --remote --command "UPDATE suggestions SET status = 'done' WHERE id = 12"`.

## API

All responses are JSON. `lang` is the language of the word being looked up (`en` or `my`).

| Endpoint | Parameters | Returns |
|---|---|---|
| `GET /api/search` | `q`, `lang`, `limit` (≤100) | English: `{ results: [{ word, phonetic, parts_of_speech, headline, summary }] }`; Myanmar: `{ results: [{ term, words: [...] }] }`. The exact match first |
| `GET /api/suggest` | `q`, `lang` | `{ suggestions: [word, …] }` (8) |
| `GET /api/nearest` | `q`, `lang`, `limit` | `{ nearest: [word, …] }` ("did you mean") |
| `GET /api/word` | `q`, `lang` | English: `{ results: [{ word, docid, phonetic, segments: [{ pos, form, transitivity, labels, text, headline }] }], related: [phrases] }`; Myanmar: `{ results: [{ term, words, entries: [...] }], related: [terms] }` |
| `GET /api/browse` | `letter`, `lang`, `page` | `{ total, totalPages, words: [{ word, part_of_speech }] }`, 30 a page |
| `GET /api/list` | `lang`, `page`, `span` (≤25) | `{ total, words }`: `span` pages of 200, for the A–Z pages (span 25 = a sitemap chunk) |
| `GET /api/guides` | `lang` | `{ total, pages: [{ n, first, last }] }` |
| `GET /api/word-of-the-day` | | one card; the same word for everyone on a UTC day |
| `GET /api/stats` | | counts for the About page |
| `GET /api/phrases/categories` | | `{ categories: [{ id, english, myanmar, count }] }` |
| `GET /api/phrases` | `category` | `{ category, phrases: [{ id, english, myanmar }] }` |
| `GET /api/public-config` | | `{ turnstile_site_key }` |
| `GET /api/health` | `deep=1` also asks the database | `{ status: "ok" }`, or 503 |
| `POST /api/suggestions` | `source_word`, `source_lang`, `suggested_definition`, optional `english_word`, `myanmar_word`, `suggested_example`, `notes`, `submitter_name`, `submitter_email`, `turnstile_token` | `201 { success, id }` |
| `POST /api/feedback` | `subject`, `message`, optional `email`, `reply_requested`, `turnstile_token` | `201 { success, id }` |

Errors are `{ "error": "…" }` with the usual status codes (400, 404, 405, 429 with `Retry-After`, 500, 503); the cause of a 500 goes to
the Worker's log, never to the visitor. The two POST endpoints check the Turnstile token, then allow 5 submissions per hour per
visitor (counted under a salted hash of the IP address).

## Tests

```bash
cd worker && npm test
```

68 tests, no network and no source database: a small fixture goes through the real importer into an in-memory SQLite loaded
with the real migrations, and the real Worker and Pages Functions run against it.

- `definition.test.mjs` — reading tags, forms, labels, headlines and Myanmar terms
- `importer.test.mjs` — what is left out, sorting, the kinzi repair and Zawgyi policy, term ranking, guides, statistics, chunk size and write counts
- `api.test.mjs` — every endpoint, search in both directions, odd input, rate limiting, and that **no hot query scans a table**
- `lib.test.mjs` — normalisation, edit distance on Burmese, daily word, validation
- `website.test.mjs` — pages and links, shared navigation, ids and CSS classes the scripts use, the word page (title, canonical, 301,
  404/noindex, 503, JSON-LD), A–Z and sitemap functions, the browser builds the same title as the server, WCAG AA contrast (4.5:1) in
  all 6 themes × light/dark

## Licence

Set one before publishing. The data's licence is the source database's; the code is yours to license.
