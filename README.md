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

The browser posts `{ message, history }` to `/api/chat`. The server validates and redacts the input, searches the FAQ files for relevant evidence, then asks Gemini for a structured answer (`reply`, `confidence`, `topic`, `handoff`). It sends at most 8 recent messages (2,000 characters each; both limits are in `src/config.ts`). Answers below 0.78 confidence, out of scope, escalated or failed use a fixed human-support reply. Retrieval is lexical, not embedding-based; the evaluation mode sends the full FAQ text instead.

Chat requests are rate-limited per client, locally too (20 a minute by default), and Gemini spend has a daily cap.

**Privacy rule:** raw IP addresses are handled only in `src/security/clientKey.ts`. Never log IPs, client keys or message text.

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

- [Configuration](docs/configuration.md)
- [Limits and costs](docs/limits-and-costs.md)
- [Privacy](docs/privacy.md)
- [Proxy setup](docs/proxy-setup.md)
