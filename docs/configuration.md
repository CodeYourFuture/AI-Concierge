# Configuration

Settings are environment variables. Locally, copy `.env.example` to `.env`; it describes each value.

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | No | (none) | Google AI Studio key. Without it, answers go to the human-support reply. |
| `GEMINI_MODEL` | No | `gemini-3.8-flash` | Gemini model to call. |
| `PORT` | No | `3000` | Port the server listens on. |
| `LIVE_WEBSITE_URLS` | No | `https://codeyourfuture.io/train-with-us/` | Comma-separated codeyourfuture.io pages used for start-date questions. |
| `RATE_LIMIT_PER_MIN` | No | `20` | Chat messages one client may send per minute. |
| `RATE_LIMIT_PER_DAY` | No | `300` | Chat messages one client may send per day. |
| `TRUSTED_PROXY_HOPS` | No | `0` | How many of our own proxies add to `X-Forwarded-For` (0 to 3). Only change it after [verifying the chain](proxy-setup.md#verify-the-chain). |
| `TRUSTED_PROXIES` | Required when `TRUSTED_PROXY_HOPS` > 0 | (none) | Comma-separated IPs or CIDR ranges of our own proxies. Forwarding headers are only read from these; use the narrowest ranges possible. |
| `PROXY_DIAGNOSTICS` | No | `false` | `true` logs the shape of the proxy headers for the first 50 chat requests. For the proxy check only. |
| `DAILY_SPEND_CAP_USD` | No | `5` | Daily Gemini spend cap for the whole app, in US dollars. Must be above 0. |
| `GEMINI_INPUT_USD_PER_MTOK` | No | `1.5` | Gemini input price, US dollars per million tokens. |
| `GEMINI_OUTPUT_USD_PER_MTOK` | No | `7.5` | Gemini output price (thinking included), US dollars per million tokens. |
| `SPEND_STATE_FILE` | No | (none) | Absolute path of the file that keeps today's spend total across restarts, e.g. `/app/data/spend.json`. |

Invalid values stop startup with an error naming the setting.

See [limits and costs](limits-and-costs.md) for rate/spend behaviour and [proxy setup](proxy-setup.md) for proxy settings.
