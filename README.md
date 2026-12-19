# Luma

[![CI](https://github.com/Praciller/luma-chat/actions/workflows/ci.yml/badge.svg)](https://github.com/Praciller/luma-chat/actions/workflows/ci.yml)

Luma is a small, bilingual chat app with streamed replies, saved conversations, projects, temporary chats, profile personalization, and privacy controls. The local default is a deterministic demo service. The public demo uses private CPU model servers and does not need a paid provider key.

**Try the public demo:** [luma.dreamlogsdata.com](https://luma.dreamlogsdata.com). Its live CPU models can take longer than the local demo to answer.

![Luma on desktop](docs/screenshots/luma-desktop.png)

Screenshots: [Chat](docs/screenshots/luma-chat.png) · [Mobile](docs/screenshots/luma-mobile.png) · [Profile menu](docs/screenshots/luma-profile.png) · [Account](docs/screenshots/luma-settings-account.png) · [Personalization](docs/screenshots/luma-settings-personalization.png). Settings examples use synthetic profile data.

## Try the live demo in two minutes

1. Open the [public demo](https://luma.dreamlogsdata.com) and start a chat. Try a short English prompt: “Give me three low-cost ideas for a rainy afternoon.”
2. Try a bilingual prompt: “Plan one relaxed day in Bangkok with food and transit tips. / ช่วยวางแผนเที่ยวกรุงเทพฯ แบบสบาย ๆ หนึ่งวัน พร้อมร้านอาหารและการเดินทางด้วย”
3. Use a chat’s menu to pin or archive it. Create a project from the sidebar and start a chat in that project.
4. Open your profile menu to visit Account, Personalization, Appearance, Voice, and Usage. Set a nickname or custom instructions, then use the Temporary button in the page’s upper-right corner. The chat never appears in history or search and expires after 24 hours.

The live demo runs CPU inference, so a complete response may take close to a minute. The composer lets you switch between the available models. Requests are subject to the limits below.

## What Luma includes

- **Chat and history:** streamed English or Thai responses, searchable and renameable conversations, pinning, archiving, and project folders.
- **Temporary chats:** absent from history, search, and exports, with a 24-hour expiry.
- **Personalization:** an editable display name, nickname, and up to 300 characters of custom instructions.
- **Voice tools:** browser speech recognition for dictation and browser speech synthesis for reading responses aloud.
- **Data controls:** export session data as JSON, restore or delete archived chats, and permanently erase the guest session after confirmation.
- **Usage:** per-model request and reserved-token usage for the current live session; demo mode has no metered usage.

## Run the local demo

Requirements: Docker with Compose v2. The default `demo` mode is deterministic and does not call a model provider. No API key is needed.

```sh
docker compose up --build -d --wait
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080). Check container status with `docker compose ps`; the health endpoint is [http://127.0.0.1:8080/health](http://127.0.0.1:8080/health). The browser port is loopback-bound. The API and PostgreSQL ports are private to Compose.

To stop the local stack, run `docker compose down`. Conversation data remains in the `postgres_data` volume. `docker compose down --volumes` permanently removes local database data.

## Privacy and data limits

Luma uses an anonymous guest session, not an account with sign-in or recovery. The API stores a hash of the random session cookie. A session expires after 30 days without activity; activity extends that deadline. The PostgreSQL volume stores saved profile fields, projects, and conversation text. Keep prompts synthetic on a public instance and protect database backups.

Temporary chats are stored by the API while active. They never appear in regular history or search and are excluded from exports. They expire 24 hours after creation. Startup and hourly cleanup physically delete expired temporary rows, so physical removal can happen after the expiry time. Leaving Temporary mode clears the conversation from the current view but does not bypass server-side expiry.

Voice dictation uses the browser’s speech-recognition service. Depending on the browser, audio may be processed by a service configured by the browser. Luma receives recognized text only after you send the message. Read-aloud uses browser speech synthesis; available voices and audio processing depend on the browser and device, and may use remote voices.

Custom instructions are added to saved, non-temporary chats when live models are used. Demo replies and Temporary chats do not include them. Instructions count against the live context limit, so a long instruction and prompt can be rejected together with HTTP 413. Display names are limited to 48 characters, nicknames to 32, and custom instructions to 300.

The JSON export streams profile, projects, saved conversation metadata, and messages. It excludes temporary chats, cookies, credentials, quota internals, and revisions. The response is capped at 5 MiB, 100 conversations, 10,000 messages, 200 messages per conversation, and 100 KB per message. If a bound is reached, the export ends with `"truncated": true`; Settings displays a warning. A truncated export is not a complete backup.

## Architecture

```mermaid
flowchart LR
  B[Browser · React SPA] -->|same origin| N[Nginx · static files + API proxy]
  N -->|SSE without buffering| A[FastAPI modular monolith]
  A --> P[(PostgreSQL · sessions and chat data)]
  A -. live mode .-> L[Private CPU llama.cpp model servers]
  C[Caddy · HTTPS for public serving] --> N
```

The browser and API share one origin and an HttpOnly session cookie. Nginx serves the SPA and proxies `/api/` without buffering streamed events. FastAPI owns session, conversation, profile, project, quota, and persistence rules. PostgreSQL is the source of truth. The app uses one API process and one database volume to keep a single low-cost VM simple to operate.

Architecture decisions: [ADR 0001 — PostgreSQL and a modular monolith](docs/adr/0001-postgres-modular-monolith.md) · [ADR 0002 — Session profile, projects, and chat organization](docs/adr/0002-profile-projects-and-chat-organization.md).

## Public CPU inference and request limits

The live configuration runs Qwen3-1.7B and Qwen3-0.6B GGUF models through the OpenAI-compatible llama.cpp API. Model servers are private Compose services. Input context is limited to 3,500 bytes and output to 256 tokens. At most one generation per model and two total generations run at once. Model errors do not trigger automatic retries or a model change.

The live profile applies these daily request caps: 200 turns per session, 100 turns per session and model, 300 turns per client IP, 750 turns per model, and 1,500 turns globally. It also limits estimated reserved tokens to 400,000 per session and model, 1.2 million per IP, 3 million per model, and 6 million globally per UTC day. The per-session rate limit is 8 turns per minute. The edge proxy rate limits POST traffic to 90 requests per IP per minute with a 100-request burst. These are upper bounds; a limit can reject a turn, and users retry manually after the stated reset time.

For HTTPS staging on loopback, use the private model and Caddy overlays:

```sh
docker compose -f compose.yaml -f compose.models.yaml -f compose.staging.yaml up --build -d --wait
```

Staging is available at `https://localhost:18443`; its local certificate is not publicly trusted. Keep API, database, and model ports private. For public serving, set `APP_DOMAIN` and a strong `POSTGRES_PASSWORD` in an untracked `.env` file, point DNS at the VM, and use `compose.prod.yaml` to serve through Caddy on ports 80 and 443. Never place provider keys in browser code or commit `.env`.

## Migrations and rollback

Migration 002 adds bounded profile fields and conversation organization state while preserving existing titles and messages. New temporary chats expire after 24 hours; the hourly cleanup and startup cleanup remove expired rows.

Before serving an API version older than migration 002, remove temporary rows or keep that old version out of service. The old API does not filter temporary rows from conversation list and search, so it could expose temporary chats. Rolling back the schema also removes profile and project data. Take and restore-test a private PostgreSQL backup before any rollback that drops migrated data. See the [migration and rollback notes in ADR 0002](docs/adr/0002-profile-projects-and-chat-organization.md#migration-and-rollback).

## Verify changes

The CI badge above links to the live workflow, which runs the backend suite, browser flows, and a no-cost demo load check. To reproduce the checks locally:

```sh
docker compose up --build -d --wait
npm --prefix frontend ci
npm --prefix frontend run build
npm --prefix tests ci
npx --prefix tests playwright install chromium
npm --prefix tests test
docker compose --profile test run --rm backend-test
python tests/load_smoke.py --users 8 --turns 2
```

The load script refuses live mode before creating data. Keep test prompts and screenshots synthetic. To refresh Settings screenshots in PowerShell, run:

```powershell
$env:UPDATE_SCREENSHOTS = '1'
npm --prefix tests test -- --grep settings
```

The files are written to `docs/screenshots/luma-settings-*.png`. Check the current workflow for actual pass or failure results; this README does not retain historical test counts.

## Operations

- Run one Compose project per app and do not publish ports 5432, 8000, 8080, or 11434 to the internet.
- Public use requires trusted HTTPS, secure cookies, the configured rate limits, and explicit request and token budgets. A database volume is not a backup; create private backups and restore-test them.
- The API runs one Uvicorn worker. Generation slots are process-local, so horizontal API replicas need shared admission control before they are safe.
- An API restart ends active streams; startup marks unfinished assistant responses as interrupted. Completed messages remain stored.
- To make public serving private again, apply the staging overlay and remove the public DNS record separately if ending service. Preserve PostgreSQL and Caddy volumes; do not run `down --volumes` on a server.

To serve publicly, set `APP_DOMAIN` and a strong `POSTGRES_PASSWORD` in an ignored `.env`, point DNS at the VM, then apply the production overlay:

```sh
docker compose -p luma -f compose.yaml -f compose.models.yaml -f compose.prod.yaml up --build -d --wait
```

Create a private backup and restore-test it in a separate database before relying on it. The export and backups contain sensitive conversation data; keep them out of source control:

```sh
umask 077
docker compose exec -T db pg_dump -U chatgpt chatgpt > backup.sql
docker compose exec -T db createdb -U chatgpt luma_restore_check
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U chatgpt -d luma_restore_check < backup.sql
docker compose exec -T db dropdb -U chatgpt luma_restore_check
```
