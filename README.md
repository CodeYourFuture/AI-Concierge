# AI Concierge

[![CI](https://github.com/CodeYourFuture/AI-Concierge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/CodeYourFuture/AI-Concierge/actions/workflows/ci.yml)

CodeYourFuture (CYF) learning concierge for trainees, prospective trainees, volunteers, and people exploring digital learning and tech careers. It reads the project FAQ files, finds the most relevant entries by lexical matching, and sends a prompt to Google Gemini. If the answer is low confidence, off-topic, explicitly escalated, it falls back to a fixed human-support reply instead of guessing.

## Local setup

Requirements: Node.js 22 or newer, a Google AI Studio API key, and Docker for the local database.

```sh
npm ci
```

Copy the example settings file and add your Google AI Studio key:

```sh
cp .env.example .env
```

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | No | (none) | Google AI Studio key. Without it, answers go to the human-support reply. |
| `LLM_PROVIDER` | No | `gemini` | The model provider. Only `gemini` for now. |
| `LLM_MODEL` | No | `gemini-3.8-flash` | The pinned model code to call. Must start with `gemini-` and must not contain `latest`. Preview and `-exp` models start with a warning. See [Model provider and keys](#model-provider-and-keys). |
| `LLM_REASONING_EFFORT` | No | (provider default) | How hard the model thinks: `low`, `medium` or `high`. Unset means the provider's default. |
| `MODEL_INPUT_USD_PER_MTOK` | No | `1.5` | The model's price per million input tokens, in US dollars. Update it with `LLM_MODEL`, and update `MODEL_OUTPUT_USD_PER_MTOK` too. |
| `MODEL_OUTPUT_USD_PER_MTOK` | No | `7.5` | The model's price per million output tokens (thinking included), in US dollars. |
| `GEMINI_MODEL` | No | (none) | **Deprecated.** Read only when `LLM_MODEL` is unset, with a warning. Rename it to `LLM_MODEL`. Removed in a later release. |
| `GEMINI_INPUT_USD_PER_MTOK` | No | (none) | **Deprecated.** Read only when `MODEL_INPUT_USD_PER_MTOK` is unset, with a warning. |
| `GEMINI_OUTPUT_USD_PER_MTOK` | No | (none) | **Deprecated.** Read only when `MODEL_OUTPUT_USD_PER_MTOK` is unset, with a warning. |
| `DAILY_SPEND_CAP_USD` | No | `5` | The most the app spends on the model per UTC day, in US dollars. Must be more than 0. See [Daily spend cap](#daily-spend-cap). |
| `PORT` | No | `3000` | Port the server listens on. |
| `LIVE_WEBSITE_URLS` | No | `https://codeyourfuture.io/train-with-us/` | Comma-separated codeyourfuture.io pages used for start-date questions. |
| `DATABASE_URL` | No | (none) | Postgres connection string the app uses. Needed for model answers: without it they're turned off, because the spend cap can't be enforced. When set, migrations run at container start. Local: `postgres://postgres:postgres@localhost:5433/concierge` |
| `RATE_LIMIT_PER_MIN` | No | `20` | Chat messages one client can send per minute. See [Rate limits](#rate-limits). |
| `RATE_LIMIT_PER_DAY` | No | `300` | Chat messages one client can send per day. |
| `TRUSTED_PROXIES` | No | (none) | Comma-separated IPs or CIDR ranges of the proxies in front of the app, whose `X-Forwarded-For` is trusted. Check the proxy chain first. |
| `MIGRATION_DATABASE_URL` | No | `DATABASE_URL` | Connection string migrations use at container start. Set it to the database owner when `DATABASE_URL` is the least-privilege app user (see [Database](#database)). |
| `NOTION_TOKEN` | For `npm run sync` | (none) | Token of the CYF AI Concierge Sync Notion integration. Secret: keep it in `.env` and Coolify only. See [Notion sync](#notion-sync). |
| `NOTION_TRAINEE_FAQ_PAGE_ID` | For `npm run sync` | (none) | The Trainee FAQ page: its URL or id. |
| `NOTION_VOLUNTEER_FAQ_PAGE_ID` | For `npm run sync` | (none) | The Volunteer FAQ page: its URL or id. |

All settings are read and checked in one place, `src/config.ts`. If a value is invalid (for example `PORT=abc`), the server stops at startup with a message naming the bad setting.

Model answers also need the local database, because the daily spend cap is kept there. Set `DATABASE_URL=postgres://postgres:postgres@localhost:5433/concierge` in `.env`, then start the database and create its tables:

```sh
docker compose up -d db
npm run migrate
```

Then run the app:

```sh
npm run dev
```

Open `http://localhost:3000` in the browser.

If `GEMINI_API_KEY` is missing, the UI still loads but every chat request routes to a human-support fallback instead of calling the model.

## Runtime behaviour

The actual runtime flow is:

- The browser sends `POST /api/chat` with `{ message, history }`.
- The server validates the payload, limits the JSON body, and rejects oversized or replies containing detected personal information.
- Personal details are removed from the message and recent history before they are sent to the model. See [Privacy: what we redact](#privacy-what-we-redact).
- Only the 8 most recent messages are sent to the model, and each is trimmed to 2,000 characters. Both limits live in `src/config.ts`.
- At startup it reads both FAQ files and parses them into question/answer entries with their section context.
- Retrieval is lexical: it tokenises the query, expands a small synonym list (for example `join`, `apply`, `signup`, `volunteer`), and ranks the most relevant FAQ entries. It does not use embeddings or PostgreSQL/vector storage.
- The prompt includes only the retrieved evidence (default mode) or the full FAQ text in evaluation mode. The default production path uses retrieved context, not the full document.
- The model must return structured JSON matching a schema with `reply`, `confidence`, `topic`, and `handoff`.
- Unsupported topics, low confidence (< 0.78), explicit handoff flags, or Gemini failures route to a fixed human-support reply.

## Privacy: what we redact

Before a message and its history go to the model, we replace the personal details we detect with markers such as `[REDACTED PHONE]`. Model replies are scanned too: if one contains personal details that aren't in CYF's published content, the user gets the human-support reply instead.

**Redacted:** emails, phone and long ID numbers, National Insurance numbers, postcodes, street addresses, dates of birth, and names after an introduction such as "my name is".

**Kept on purpose:** dates, prices, ages, short numbers, area codes like `E1`, and health, religion and immigration status. People need to mention these to get the right answer.

**This is best-effort.** Some details get through, such as `Sara here` or `5 Church Way`. Known misses are the `test.todo` entries in `src/test/piiScanner.ts`. We also don't store transcripts, use a paid Gemini API tier, and log metadata only, never message text.

**Allowlist:** details CYF publishes, such as its email addresses, are never redacted. The list is built from the FAQ files at startup. Once answers come from Notion, it must be built from the synced content instead.

**To change a pattern,** add a case to `src/test/fixtures/piiCorpus.ts`, watch it fail, then edit `src/utils/piiScanner.ts`.

## Rate limits

Each client can send 20 chat messages a minute and 300 a day (`RATE_LIMIT_PER_MIN`, `RATE_LIMIT_PER_DAY`). Both limits refill gradually, not all at once. Only `POST /api/chat` is limited: `/health` and the page files never are.

Over a limit, the request gets `429` with a `Retry-After` header and `{ error, retryAfterSeconds }`, before its body is read. The page shows the message ("You're sending messages a bit fast…" or "You've reached the daily message limit…") and keeps Send disabled until the wait is over.

A client is identified by the IP address that connects to the app. `X-Forwarded-For` is used only when that address is in `TRUSTED_PROXIES`: it is read from the right, and the first address that isn't a trusted proxy is the client. With `TRUSTED_PROXIES` empty, everyone behind Coolify's proxy shares one limit. List only proxies, not ranges that clients connect from.

**Before production:** confirm Coolify's proxy chain and set `TRUSTED_PROXIES`.

Clients are tracked by a key: an HMAC of their IP address (for IPv6, its /64) with a random salt made at startup. The keys are pseudonymised personal data under UK GDPR, not anonymous. They are kept in memory only, never logged or saved, and removed within 24 hours and a minute of a client's last request. Limits are per running instance and start again from zero when it restarts.

## Database

Postgres 17 with pgvector. Start a local one with `docker compose up -d db`, then `npm run migrate`. Migrations are plain SQL files in `migrations/`, applied by node-pg-migrate.

| Table | Holds |
| --- | --- |
| `sources` | One row per source: a Notion page or the CYF website page used for start dates. Notion pages removed upstream get `status = 'retired'`. |
| `chunks` | Retrievable passages: one per Notion FAQ answer, keyed by its toggle block id, with its last edited time and content hash. `tsv` is generated by Postgres for full-text search. Removed answers are set `active = false`, not deleted. |
| `sync_runs` | One row per content sync, with its mode (`incremental` or `full`), counts, status and error. |
| `sync_page_errors` | Problems found in a sync run: failed or unshared pages, and empty answers (with the toggle's block id). |
| `spend_days` | Gemini spend per UTC day for the daily spend cap, in whole micro-dollars (1 USD = 1,000,000). No personal data. |
| `spend_reservations` | Each model call's estimated cost, reserved before the call, then settled to the actual cost or released. No personal data. |

The migrations create `concierge_app`, a role that cannot log in and can only read and write rows in these tables: no deletes, no schema changes. On a shared environment the app should connect as a login user in that role, and migrations as the owner. Run this once as the owner, after the first deploy has run the migrations:

```sql
CREATE ROLE concierge_web LOGIN PASSWORD '<generated password>' IN ROLE concierge_app;
```

Then set `DATABASE_URL` to `concierge_web` and `MIGRATION_DATABASE_URL` to the owner.

The spend ledger and Notion sync tests need this database. Tests don't read `.env`, so export `DATABASE_URL` in the shell and run `npm run migrate` first. Without `DATABASE_URL`, they're skipped. They never delete rows, so leftover test rows (spend days in 2001, sync rows under random page ids) build up in the local or CI database they run against.

## Notion sync

`npm run sync` copies the answers on the Trainee FAQ and Volunteer FAQ Notion pages into `chunks`, through the CYF AI Concierge Sync integration. Only those two pages are read: child pages and databases on them, such as Master FAQ Table and People, are never opened.

- Each answer toggle is one chunk. The toggle's title is the question, its content is the answer, the nearest heading above it is the section, and the page sets the audience (`trainee` or `volunteer`). The toggle's block id identifies the answer across syncs.
- Mentions of Notion users become "the CYF team". Personal details (see [Privacy: what we redact](#privacy-what-we-redact)) are redacted, except CYF's own contact details in `APPROVED_FAQ_CONTACTS` (`src/sync/faqExtract.ts`): the shared mailboxes and the office address. Add a new CYF address or mailbox there, with a test, or it will be redacted.
- An answer whose content hash hasn't changed is not rewritten, so it won't be re-embedded (#15).
- Answers that were removed or emptied are retired (`active = false`) in the same transaction. A page that is no longer shared with the integration, or is in the trash, has all its answers retired. Empty answers and unshared pages are recorded in `sync_page_errors` and logged.
- A page with no toggles at all is treated as broken: the page fails, nothing on it is retired, and the run is `partial`.
- An incremental run skips a page whose `last_edited_time` hasn't changed since it was last read. `--full` reads every page.
- Two runs never overlap: the second one sees the Postgres advisory lock and exits.

To run it locally, put `NOTION_TOKEN` and the two page settings in `.env`, then run `npm run sync:dev` (or `npm run build && npm run sync`). Add `-- --full` for a full run.

Exit codes: `0` succeeded (or skipped because a run was in progress), `2` partial, `1` failed or not configured.

**In Coolify** (staging and production): set the three Notion settings, then add two Scheduled Tasks on the app:

| Name | Command | Frequency |
| --- | --- | --- |
| Notion sync | `npm run sync` | `*/30 * * * *` |
| Notion full sync | `npm run sync -- --full` | `15 2 * * *` |

The app still answers from `Trainee FAQ.md` and `Volunteer FAQ.md` until retrieval reads `chunks` (#16, #40).

## Model provider and keys

Calls go through one interface (`src/llm/`). Gemini is the only provider for now.

- **Change the model:** set `LLM_MODEL` to a stable code such as `gemini-3.8-flash`. Never use a `-latest` alias. Update `MODEL_INPUT_USD_PER_MTOK` and `MODEL_OUTPUT_USD_PER_MTOK` in the same change. The default is `DEFAULT_LLM_MODEL` in `src/config.ts`.
- **Use a paid key:** create `GEMINI_API_KEY` in a Google Cloud project CYF owns, with billing on. Free-tier content can be used to improve Google's products. Use separate staging and production keys, stored only as Coolify secrets.
- **Staging check:** deploy, then look for `[llm] provider=gemini model=…` at start-up. Ask one FAQ question, and check its log line shows the model version and no message text. In AI Studio, confirm the project is on a paid tier.
- **Evaluation:** `npm run evaluate:faq` uses `LLM_MODEL` and a judge set by `EVAL_JUDGE_MODEL`. Both calls cost money.

## Daily spend cap

Each model call reserves its worst-case cost in Postgres before it's made, then is settled to the real cost. The total is shared by every container and survives restarts. At the cap, or if the database is down, questions get the human-support reply. Greetings and fixed replies still work.

- Logs to watch: `daily_spend_cap_reached`, `spend_store_unavailable`, `spend_settle_failed`, `usage_missing`, `spend_estimate_exceeded`.
- Update the two price settings (`MODEL_INPUT_USD_PER_MTOK` and `MODEL_OUTPUT_USD_PER_MTOK`) whenever `LLM_MODEL` or Google's prices change.
- Keep Google AI Studio's spend cap at about 31 × the daily cap, as a monthly backstop.

**Before deploying:** in Coolify, on staging and production, set `DATABASE_URL` to the least-privilege app user and `MIGRATION_DATABASE_URL` to the owner (see [Database](#database)). Without the owner's URL, the start-up migration fails and the container won't start.

## Security

- Every response, pages and API alike, carries one shared set of browser-security headers (`SECURITY_HEADERS` in `src/app.ts`): a strict Content-Security-Policy, `nosniff`, no framing, no referrer, and HSTS. Embedding on the CYF website (#33) will need `frame-ancestors` to allow that site.
- An unexpected error in a request answers `500` and is logged; it does not crash the server.
- CI runs `npm audit --omit=dev --audit-level=high`, so a high or critical advisory in a production dependency fails the build.
- Dependabot opens one grouped pull request a week each for npm, GitHub Actions and the Docker base image. Security fixes arrive straight away.
- Build tools (`tsx`, `typescript`, `@types/node`) are dev dependencies, so they are not in the production image.
- Secret scanning and push protection are on for the repository (Settings → Code security).

## Useful commands

```sh
npm run dev      # local development server with hot reload
npm run build    # compile TypeScript to dist/
npm start        # run the built server
npm test         # project test suite
npm run typecheck
npm run sync:dev # Notion FAQ sync from source; add -- --full for a full run
```
Run the live FAQ evaluation (calls the model and costs money; requires `GEMINI_API_KEY`):

```sh
npm run evaluate:faq
```
