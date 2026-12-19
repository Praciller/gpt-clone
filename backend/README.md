# Luma API

The FastAPI service stores anonymous browser sessions, conversations, messages, regeneration revisions, and live usage counters in PostgreSQL. SQL migrations run once at startup under a PostgreSQL advisory lock. The service listens on port `8000` and exposes a database-aware `GET /health` endpoint.

## Run locally

The default is deterministic demo mode and makes no model-provider calls.

```powershell
uv sync --group test
$env:TEST_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/luma_chat_test"
uv run --group test pytest -q
$env:DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/luma_chat"
uv run uvicorn app.main:app --host 0.0.0.0 --port 8000
```

Tests use a real PostgreSQL database. They require `TEST_DATABASE_URL` and refuse to run when it points to the configured runtime database. The test database must be disposable; migrations and startup recovery update its data.

## Model configuration

`CHAT_MODE=demo` is the default. It returns `Luma Demo` in the model list and provides local examples for name memory, Markdown comparisons, code, and English/Thai prompts.

Set `CHAT_MODE=live` to enable model calls. The default hosted provider uses the OpenAI Responses API with `AI_MODEL=gpt-6-luna` and requires `OPENAI_API_KEY` or `OPENAI_API_KEY_FILE`. OpenAI-compatible chat completions are also supported through `AI_PROVIDER=groq`, `gemini`, or `custom`; use `AI_BASE_URL`, `AI_MODEL`, and `AI_API_STYLE` to set the server-owned route.

For the self-hosted Qwen models:

```text
CHAT_MODE=live
AI_PROVIDER=local
AI_MODEL=Qwen3-1.7B
AI_BASE_URL=http://llm:8080/v1
AI_API_STYLE=chat_completions
AI_DISABLE_THINKING=true
AI_FALLBACK_MODEL=Qwen3-0.6B
AI_FALLBACK_BASE_URL=http://llm-fallback:8080/v1
```

The local provider sends no authorization header. `AI_FALLBACK_MODEL` adds a second selectable model; users explicitly choose it in the UI. The backend does not retry or switch models automatically. The local payload asks the compatible server to disable Qwen thinking with `chat_template_kwargs.enable_thinking=false`.

Model IDs returned by `GET /api/session` are the complete allowlist. A turn may include one of those IDs as `model`; it cannot choose a URL, provider, or credentials. Assistant message objects include the model that generated the answer.

## Limits and trust boundary

Live request reservations are atomic in PostgreSQL and charged to the selected model, the session/model pair, a hashed client IP, and the global budget. Defaults are 100 requests per session/model/day, 300 per IP/day, 750 per model/day, and 1,500 globally/day. Estimated-token caps are 400,000 per session/model/day, 1,200,000 per IP/day, 3,000,000 per model/day, and 6,000,000 globally/day. The estimate is conservative for local models: it uses UTF-8 byte length, output allowance, and system-prompt headroom.

Local models use a 3,500-byte history budget, a 256-token output cap, one active request per model, and two active local requests in total. This fits within a 4,096-token context even for multibyte prompts such as Thai. Session burst limits default to 8 requests/minute and 300 requests/day in live mode.

The anonymous session cookie is random, HttpOnly, SameSite=Lax, and only its SHA-256 digest is stored. Conversation reads and writes always check the owning session. Configure `COOKIE_SECURE=true` behind HTTPS. Set `APP_ORIGIN` in production; when `TRUST_PROXY_HEADERS=true`, the reverse proxy must overwrite `X-Forwarded-For` with the browser peer address. The API stores only a hash of that address for quotas.

Quota and concurrency errors use JSON `{ "detail", "scope", "retryAfterSeconds", "model" }` and a `Retry-After` header. `scope: "model"` can be resolved by explicitly selecting an available model; `scope: "global"` applies across models.
