# Limits and costs

See [configuration](configuration.md) for settings.

## Rate limits

Each `POST /api/chat` needs a token in both per-client buckets: per minute (`RATE_LIMIT_PER_MIN`, default 20) and per day (`RATE_LIMIT_PER_DAY`, default 300). Tokens refill gradually. Blocked requests return `429` and a retry time; the browser shows a countdown. Health checks and static files are exempt.

State is in memory: up to 50,000 clients, idle entries swept each minute, and all entries cleared at UTC midnight. Limits are per process, not shared between app instances. See [privacy](privacy.md) and [proxy setup](proxy-setup.md) for client identification.

## Gemini spend cap

`DAILY_SPEND_CAP_USD` (default $5) is a **best-effort** UTC-day cap. Before each Gemini call, the app reserves an estimate: prompt characters ÷ 3 for input tokens, plus 700 × 2 output tokens. If the reservation would exceed the cap, Gemini is skipped and the user gets the support reply; fixed replies still work.

Successful calls settle against Gemini usage metadata (prompt/tool-use input and answer/thinking output). Missing usage keeps the estimate (`usage_missing`); HTTP errors release it; network failures keep it because billing is uncertain. Malformed replies are still charged. Actual cost can exceed the estimate (`spend_estimate_exceeded`), so spend may exceed the cap.

Token prices default to $1.50 input and $7.50 output per million tokens. Verify them against [Google's pricing](https://ai.google.dev/pricing), and update them whenever the model or its prices change. `[spend] threshold` logs mark 50%, 80%, and 100%.

## Persisting spend

Set `SPEND_STATE_FILE` to persist the total across restarts (on Coolify, mount `/app/data` and use `/app/data/spend.json`). Without it, totals reset on restart. The file stores only the UTC date and committed spend; writes use a temporary file and rename.

Missing or old state starts at $0. Corrupt/unreadable state (`spend_state_unavailable`) or a failed save (`spend_state_write_failed`) pauses Gemini calls; service resumes after a restart with usable storage or at the next UTC day, when the new total is saved first. In-flight reservations are not persisted. Separate instances keep separate totals, so the real cap multiplies: run one instance until the total moves to a shared store.

**Provider guard:** Google budget alerts notify but do not stop charges. For enforcement, configure and verify a Gemini quota or an automated action that blocks API use, sized at about 31 × `DAILY_SPEND_CAP_USD` a month; provider billing data may lag.

## Logs

Each chat log includes a request ID, status, reply source, fallback reason, cost, daily total, cap, and latency. It excludes message text, IP addresses, and client keys.
