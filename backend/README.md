# GPT API

The FastAPI service stores guest sessions, account workspaces, conversations, messages, regeneration revisions, and live usage counters in PostgreSQL. SQL migrations run once at startup under a PostgreSQL advisory lock. The service listens on port `8000` and exposes a database-aware `GET /health` endpoint.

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

`CHAT_MODE=demo` is the default. It returns `GPT Demo` in the model list and provides local examples for name memory, Markdown comparisons, code, and English/Thai prompts.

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

The guest session cookie is random, HttpOnly, SameSite=Lax, and only its SHA-256 digest is stored. Conversation reads and writes always check the owning workspace. Configure `COOKIE_SECURE=true` behind HTTPS. Set `APP_ORIGIN` in production; when `TRUST_PROXY_HEADERS=true`, the reverse proxy must overwrite `X-Forwarded-For` with the browser peer address. The API stores only a hash of that address for quotas and sign-in throttling.

Quota and concurrency errors use JSON `{ "detail", "scope", "retryAfterSeconds", "model" }` and a `Retry-After` header. `scope: "model"` can be resolved by explicitly selecting an available model; `scope: "global"` applies across models.

## Profile, projects, and data controls

`GET /api/profile` returns the current session's `displayName`, `nickname`, and `customInstructions`. `PATCH /api/profile` accepts any non-empty subset; values are trimmed and limited to 48, 32, and 300 characters. Profile fields are private to the anonymous session. For live, non-temporary chats, saved custom instructions are sent as a separate user-role preference before the conversation history. They are included in context and reserved-token estimates. If the current prompt and preferences cannot fit together, the turn is rejected with `413` and a message explaining what to shorten. Temporary chats skip the preferences.

Projects are private to the session, with a limit of 30 and names up to 60 trimmed characters. Project references are owner-checked in the API and constrained by a composite PostgreSQL foreign key. Deleting a project clears its conversations' project assignment. Conversation summaries and details include `pinned`, `archived`, `projectId`, and `temporary`. `GET /api/conversations` lists active chats; `?archived=true` lists archived chats. Both exclude temporary chats. `PATCH /api/conversations/{id}` accepts partial title, pin, archive, and project changes. Archiving always clears the pin.

Create a temporary chat with `POST /api/conversations` and `{ "temporary": true }`. Temporary chats cannot be filed, pinned, or archived, do not receive prompt-based titles, and expire 24 hours after creation. Expired temporary chats are hidden immediately and removed by the existing hourly cleanup task.

`GET /api/usage` reports the next UTC daily reset and the current session's per-model live request and reserved-token totals; demo mode returns an empty `models` array. `GET /api/export` streams the current profile, projects, and non-temporary chats, including archived chats and their messages. The export is capped at 5 MiB, 100 conversations, 10,000 messages, and 100,000 bytes per message; when a bound is reached, it ends with `"truncated": true`. The export does not include session tokens, provider credentials, IP quota keys, usage internals, or turn revisions.

`DELETE /api/session` returns `204`, removes a guest session and its owned data, and clears the guest cookie. It returns `409` while a response is active so a generation cannot race with deletion; it also rejects account workspaces with `409`. All `/api/` responses, including profile, preferences, export, and chat streams, use `Cache-Control: no-store`.

## Sign-in and account preferences

Guests continue to use the existing guest cookie and workspace. Email registration and Google sign-in create an independent account workspace; they never adopt or merge guest chats. Signing out revokes the current device's auth cookie and leaves the separate guest cookie and data available in that browser. Other devices stay signed in. Account workspaces have no idle expiry; guest sessions retain their existing expiry behavior.

`GET /api/auth` returns `{ "user": null | { "id", "email", "provider" }, "googleClientId", "googleNonce" }`. Register and sign in with `POST /api/auth/register` or `/api/auth/login` and `{ "email", "password" }`; passwords must be 12–128 characters. `POST /api/auth/google` accepts a Google Identity Services credential. `POST /api/auth/logout` accepts `{}`. Successful auth mutations return `204` and set or clear the account auth cookie. An invalid email shape returns `422`; invalid login returns the same `401` for unknown email and wrong password; a duplicate email-provider registration returns `409`; configured sign-in throttling returns `429` with `Retry-After`. Registration, password login, and Google login use separate PostgreSQL budgets of eight attempts per email/IP scope per hour; successful registrations count toward that registration budget. No verification email, password reset, or email sending is provided.

Set optional `GOOGLE_CLIENT_ID` in the API environment to enable Google sign-in. `GET /api/auth` then returns a short-lived nonce and sets its HttpOnly cookie. The backend verifies the signed ID token, audience, issuer, expiration, verified-email claim, subject, and one-use nonce. Google accounts are identified by Google subject, not email; an email/password account with the same address stays separate.

The auth cookie is HttpOnly, SameSite=Lax, and Secure when `COOKIE_SECURE=true`; PostgreSQL stores only its SHA-256 hash. Normal API requests do not refresh that cookie. `X-Workspace` is an optional `guest` or account ID header for clients that need stale-tab protection; a mismatch returns `409` and asks the tab to reload. Missing headers remain compatible with older clients. `GET /api/session` keeps its existing shape and can bootstrap the active workspace.

`GET /api/preferences` and partial `PATCH /api/preferences` require a signed-in account. The fields are `theme`, `model`, `voiceInputEnabled`, `readAloudEnabled`, `voiceName`, and `voiceRate`; defaults are `dark`, empty model, `true`, `false`, empty voice name, and `1.0`. Voice rate is limited to `0.75–1.25`. These preferences are shared across devices in the account workspace. `/api/profile` remains scoped to the active workspace.

Migration 003 preserves old rows as guest workspaces and adds account tables. A pre-003 API cannot resolve account workspaces from guest cookies, and the infinite expiry prevents old session cleanup from removing them. Keep migration 003 and account rows during an application rollback. A rollback to code predating migration 002 must also follow the temporary-chat caveat in ADR 0002.
