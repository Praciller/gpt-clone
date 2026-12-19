# Luma

[![CI](https://github.com/Praciller/luma-chat/actions/workflows/ci.yml/badge.svg)](https://github.com/Praciller/luma-chat/actions/workflows/ci.yml)

Luma is a small ChatGPT-style web app with Thai and English prompts, persisted conversations, and server-sent response streaming. It runs as a single Compose project for a low-cost VM. The default demo mode is deterministic and never calls a model provider.

**Public demo:** [luma.dreamlogsdata.com](https://luma.dreamlogsdata.com). It runs CPU inference; the larger model can take close to a minute to finish a response. A smaller model is available in the composer.

![Luma chat in demo mode](docs/screenshots/luma-chat.png)

## Run locally

Requirements: Docker with Compose v2. Copy `.env.example` to `.env` only if you want to change the local port or database defaults.

```sh
docker compose up --build -d --wait
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080). The web service binds to loopback, while the API and PostgreSQL have no host-published ports. Demo replies need no API key or network call. Check service health with `docker compose ps`; follow logs with `docker compose logs -f api web`.

Stop with `docker compose down`. Conversation data stays in the `postgres_data` volume. To erase local data, use `docker compose down --volumes`.

## Architecture

```mermaid
flowchart LR
  B[Browser · React SPA] -->|same origin| N[Nginx · static files + proxy]
  N -->|/api · SSE buffering off| A[FastAPI modular monolith]
  A --> P[(PostgreSQL · conversations and turns)]
  A -. optional live inference .-> L[Private CPU model servers]
  C[Caddy · HTTPS on a server] --> N
```

The browser uses one origin for the SPA and `/api`, with an HttpOnly session cookie. Nginx serves the Vite build, falls back to `index.html` for conversation routes, and proxies API responses without buffering SSE. The API owns session, conversation, idempotency, and persistence rules. PostgreSQL is the source of truth for history and request limits.

PostgreSQL plus one modular API keeps durable state and request limits in one database without adding a queue or a second datastore. The trade-off is one VM and one database volume as failure domains. A volume alone does not provide a backup; back up PostgreSQL and test a restore before relying on the data. See [ADR 0001](docs/adr/0001-postgres-modular-monolith.md).

## Live inference

The production deployment runs two private CPU-only [Qwen3 GGUF models](https://huggingface.co/Qwen), Qwen3-1.7B and Qwen3-0.6B, through the OpenAI-compatible llama.cpp API. Thinking is disabled, the context is limited to 3,500 input bytes, and output is capped at 256 tokens. Model data uses named cache volumes. The models are selectable in the composer; errors do not trigger automatic retries or a model change. No paid provider key is configured.

Use the private staging overlay to exercise live responses before production, or to roll the service back to loopback-only access:

```sh
docker compose -f compose.yaml -f compose.models.yaml -f compose.staging.yaml up --build -d --wait
```

Staging serves HTTPS on loopback at `https://localhost:18443` with Caddy's local CA. Its only host ports are loopback-bound. Run Playwright with `BASE_URL=https://localhost:18443` and `PLAYWRIGHT_IGNORE_HTTPS_ERRORS=1` for this untrusted local certificate. To stop live inference and Caddy before starting the no-cost demo, stop the same overlay without deleting its data volumes:

```sh
docker compose -f compose.yaml -f compose.models.yaml -f compose.staging.yaml down
docker compose up --build -d --wait
```

For public serving, set `APP_DOMAIN` in an ignored `.env` file, point its DNS record at the VM, and use the production Caddy overlay:

```sh
docker compose -f compose.yaml -f compose.models.yaml -f compose.prod.yaml up --build -d --wait
```

Caddy requests a publicly trusted certificate and publishes only ports 80 and 443. Keep the database, API, and model servers on private Compose networks. The web entry port remains loopback-bound. The live profile allows one active generation per model and two total. It runs one Uvicorn worker; concurrency controls are process-local, so horizontal API replicas need shared admission control before they are safe.

The live limits are 8 turns per session per minute and 200 per session per day; 100 turns per session/model/day, 300 per client IP/day, 750 per model/day, and 1,500 globally per UTC day. Estimated usage is also capped at 400k units per session/model/day, 1.2M per IP/day, 3M per model/day, and 6M globally per day. The edge proxy caps sustained POST traffic at 90 requests per IP per minute with a 100-request burst. A limit can stop a turn; users can switch models or retry manually.

### Data and operations boundaries

This is an anonymous public demo without sign-in or account recovery. A random HttpOnly, Secure cookie separates each browser session; the API stores only its hash. Session expiry slides with activity and is set to 30 days. An hourly cleanup deletes expired sessions and cascades to their conversations and messages. Users can delete conversations sooner. There is no separate message retention period. The PostgreSQL volume and any operator-created backups contain conversation text; Compose does not schedule backups or prune backup files. Use synthetic prompts and secure backup files.

Prompts are persisted in PostgreSQL and sent to the local model containers on the same VM. Nginx logs client IP, method, path, status, and response size, while excluding query strings and request bodies. Uvicorn access logging is disabled; generation error logs include the message ID but not its content. Compose rotates the live `db`, `api`, `web`, `caddy`, and model-service logs to three 10 MB files each. The app is a single-process deployment: an API restart ends active streams, and the next startup marks unfinished answers as interrupted. Completed messages remain stored.

## Verify changes

```sh
npm --prefix tests ci
npx --prefix tests playwright install chromium
npm --prefix tests test
python tests/load_smoke.py --users 8 --turns 2
docker compose --profile test run --rm backend-test
```

The Playwright flow creates a conversation, sends a Thai prompt through the UI, checks the streamed response, and confirms the messages survive a reload. `tests/load_smoke.py` refuses live mode before generating data; it reports time to first text and full-turn latency. The backend suite uses a separate ephemeral PostgreSQL service.

### Recorded verification

- Backend integration: 11 passed against PostgreSQL. Playwright: 14 passed, including desktop/mobile layout, history, explicit model switching on limits, session ordering, draft isolation, stream stop, and persistence.
- Local demo load: 20 synthetic sessions × 2 turns, 40/40 completed; p95 time to first text 0.252 s and p95 full-turn time 0.451 s on Docker Desktop (16 logical CPUs, 16 GB Docker memory). This measures the deterministic demo provider, not model inference.
- Public live smoke on 2026-12-19: one turn per model on the 6-vCPU/8-GB VM. Qwen3-1.7B reached first text in 2.221 s and completed in 56.484 s; Qwen3-0.6B reached first text in 1.098 s and completed in 9.980 s. Both responses were persisted, and an independent session could not read the first session's conversation. These single samples are not a capacity benchmark.

Normal Playwright runs do not write curated screenshots. To refresh the README chat image, set `SCREENSHOT_PATH=docs/screenshots/luma-chat.png` for a run. To refresh the history and viewport images, set `UPDATE_SCREENSHOTS=1`. Keep test prompts synthetic and inspect generated images before sharing them.

## Operations

- Run one Compose project per app. Do not publish ports 5432, 8000, 8080, or 11434 to the internet.
- On a VM, use a trusted HTTPS reverse proxy on ports 80/443. The included production overlay is Caddy; `COOKIE_SECURE=true` is enabled there.
- Set a strong, URL-safe `POSTGRES_PASSWORD` in the untracked `.env` before server use. Do not commit `.env`, provider credentials, or files under `secrets/`.
- Create a private backup, then restore-test it in a new database before relying on it:

  ```sh
  umask 077
  docker compose exec -T db pg_dump -U chatgpt chatgpt > backup.sql
  docker compose exec -T db createdb -U chatgpt luma_restore_check
  docker compose exec -T db psql -v ON_ERROR_STOP=1 -U chatgpt -d luma_restore_check < backup.sql
  docker compose exec -T db dropdb -U chatgpt luma_restore_check
  ```

  Keep backup retention and off-host copies under operator control.
- To make the server private again, apply the staging overlay; Caddy then binds only to `127.0.0.1:18080` and `127.0.0.1:18443`:
  `docker compose -p luma -f compose.yaml -f compose.models.yaml -f compose.staging.yaml up --build -d --wait`.
  Preserve the PostgreSQL and Caddy volumes. Remove the public DNS record separately if ending service, and avoid `down --volumes` on a server.
- Watch `docker compose ps`, `docker compose logs --since=10m api web`, host memory, disk, and model latency. Search terms and message bodies are excluded from request access logs.
