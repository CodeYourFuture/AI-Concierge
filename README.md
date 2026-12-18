# AI Concierge

[![CI](https://github.com/CodeYourFuture/AI-Concierge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/CodeYourFuture/AI-Concierge/actions/workflows/ci.yml)

CodeYourFuture (CYF) learning concierge for trainees, prospective trainees, volunteers, and people exploring digital learning and tech careers. It reads the project FAQ files, finds the most relevant entries by lexical matching, and sends a prompt to Google Gemini. If the answer is low confidence, off-topic, explicitly escalated, it falls back to a fixed human-support reply instead of guessing.

## Local setup

Requirements: Node.js 22 or newer and a Google AI Studio API key.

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
| `GEMINI_MODEL` | No | `gemini-3.8-flash` | Gemini model to call. |
| `PORT` | No | `3000` | Port the server listens on. |
| `LIVE_WEBSITE_URLS` | No | `https://codeyourfuture.io/train-with-us/` | Comma-separated codeyourfuture.io pages used for start-date questions. |

All settings are read and checked in `src/config.ts`, and an invalid value stops the server at startup with a message naming the bad setting.

Then run the app:

```sh
npm run dev
```

Open `http://localhost:3000` in the browser.

If `GEMINI_API_KEY` is missing, the UI still loads but every chat request routes to a human-support fallback instead of calling Gemini.

## Runtime behaviour

The actual runtime flow is:

- The browser sends `POST /api/chat` with `{ message, history }`.
- The server validates the payload, limits the JSON body, and rejects oversized or replies containing detected personal information.
- The message and recent history are redacted for email, phone, and common introduced names before they are sent to the model.
- Only the 8 most recent messages are sent to the model, and each is trimmed to 2,000 characters. Both limits live in `src/config.ts`.
- At startup it reads both FAQ files and parses them into question/answer entries with their section context.
- Retrieval is lexical: it tokenises the query, expands a small synonym list (for example `join`, `apply`, `signup`, `volunteer`), and ranks the most relevant FAQ entries. It does not use embeddings or PostgreSQL/vector storage.
- The prompt includes only the retrieved evidence (default mode) or the full FAQ text in evaluation mode. The default production path uses retrieved context, not the full document.
- The model must return structured JSON matching a schema with `reply`, `confidence`, `topic`, and `handoff`.
- Unsupported topics, low confidence (< 0.78), explicit handoff flags, or Gemini failures route to a fixed human-support reply.
- Each client is rate-limited, and Gemini spend has a daily cap. See [Limits, costs and privacy](#limits-costs-and-privacy).

## Limits, costs and privacy

What to know when working on the code. The operational detail is in `docs/`.

- **Rate limits apply locally too.** After 20 chat messages in a minute you get a `429` with a countdown in the page. `GET /health` and static files are never limited. See [docs/limits-and-costs.md](docs/limits-and-costs.md).
- **Gemini spend has a best-effort daily cap.** Each call reserves its worst-case cost first; at the cap, questions get the human-support reply. Locally the total is kept in memory and resets on restart. See [docs/limits-and-costs.md](docs/limits-and-costs.md).
- **Client identity is personal data.** Clients are told apart by a salted hash of their IP, which is still personal data under UK GDPR. Raw IP addresses are handled only in `src/security/clientKey.ts`; nothing logs them, the client keys or message text. See [docs/privacy.md](docs/privacy.md).
- **Proxy settings matter only when deployed.** Leave `TRUSTED_PROXY_HOPS` at `0` locally. See [docs/proxy-setup.md](docs/proxy-setup.md).

## Useful commands

```sh
npm run dev      # local development server with hot reload
npm run build    # compile TypeScript to dist/
npm start        # run the built server
npm test         # project test suite
npm run typecheck
```
Run the live FAQ evaluation (requires a configured Gemini API key):

```sh
npm run evaluate:faq
```

## Documentation

- [docs/configuration.md](docs/configuration.md): every setting, with defaults
- [docs/limits-and-costs.md](docs/limits-and-costs.md): per-client limits, the daily spend cap, keeping the total across restarts, logs
- [docs/privacy.md](docs/privacy.md): how clients are identified, and what that means under UK GDPR
- [docs/proxy-setup.md](docs/proxy-setup.md): getting the real client IP behind Coolify, and the staging proxy check
