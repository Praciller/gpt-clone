# GPT Clone

[![CI](https://github.com/Praciller/gpt-clone/actions/workflows/ci.yml/badge.svg)](https://github.com/Praciller/gpt-clone/actions/workflows/ci.yml) · [Source repository](https://github.com/Praciller/gpt-clone)

GPT is an independent, bilingual chat application with streamed replies, saved conversations, projects, temporary chats, profile personalization, and privacy controls. It is not affiliated with or endorsed by OpenAI. The local default is a deterministic demo service; the public site defaults to self-hosted CPU Qwen models with optional free OpenRouter and Gemini models.

**Try the public demo:** [gpt.dreamlogsdata.com](https://gpt.dreamlogsdata.com). CPU inference can take longer than the local demo to answer.

![GPT chat on desktop](docs/screenshots/gpt-desktop.png)

[Chat](docs/screenshots/gpt-chat.png) · [Mobile](docs/screenshots/gpt-mobile.png) · [Email sign-in](docs/screenshots/gpt-sign-in.png) · [Profile menu](docs/screenshots/gpt-profile.png) · [Account](docs/screenshots/gpt-settings-account.png) · [Personalization](docs/screenshots/gpt-settings-personalization.png)

Product details: [About GPT Dream Chat](https://gpt.dreamlogsdata.com/about.html) · [Privacy and data controls](https://gpt.dreamlogsdata.com/privacy.html).

## Try it in two minutes

1. Open the [public demo](https://gpt.dreamlogsdata.com), start a chat, and try: “Give me three low-cost ideas for a rainy afternoon.”
2. Try a bilingual prompt: “Plan one relaxed day in Bangkok with food and transit tips. / ช่วยวางแผนเที่ยวกรุงเทพฯ แบบสบาย ๆ หนึ่งวัน พร้อมร้านอาหารและการเดินทางด้วย”
3. Use a chat’s menu to pin or archive it. Create a project from the sidebar and start a chat in that project.
4. Open the profile menu and visit Account, Personalization, Appearance, Voice, and Usage. Set a nickname or custom instructions. The Temporary button is in the page’s upper-right corner; temporary chats never appear in history or search and expire after 24 hours.

5. Choose **+ → Add photos & files** and select a sample PDF. Select **Use Gemini** if prompted, ask a question, review the data notice and send. Use synthetic data only.
6. Open **Plugins → GitHub → Use example → Preview**. Check the public project summary, select **Add to chat**, then ask what language the repository uses. Wikipedia accepts exact English and Thai article titles.

Create an account with a unique email/password to keep account chats and settings available across devices. Passwords must be 12–128 characters. Google sign-in appears when the deployment has a Google Identity Services client ID configured. On the public site, choose **Sign up**, enter your email and follow the verification link to set your password. Use **Forgot password?** from the sign-in screen to recover access. Both links expire after 15 minutes. Google and email accounts are not automatically linked. Signing in does not merge guest data; signing out returns this device to its existing guest session.

## Features

- **Chat and history:** streamed English or Thai responses, searchable and renameable conversations, pinning, archiving, and project folders.
- **Accounts:** Google or email/password sign-in, with account conversations and preferences available across devices.
- **Temporary chats:** absent from history, search, and exports, with a 24-hour expiry.
- **Personalization:** editable display name, nickname, and up to 300 characters of custom instructions.
- **Voice mode** streams two-way Thai or English audio through Gemini Live, with live captions, mute, interruption and hang-up. Browser dictation and read-aloud are also available.
- **Data controls:** export account or guest session data as JSON, restore or delete archived chats, and erase a guest session after confirmation.
- **Usage:** per-model request and reserved-token usage for the current live session; demo mode has no metered usage.

## Run the local demo

Requirements: Docker with Compose v2. Demo mode is deterministic and does not call a model provider. No model API key is needed.

```sh
docker compose up --build -d --wait
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080). Check container status with `docker compose ps`; the health endpoint is [http://127.0.0.1:8080/health](http://127.0.0.1:8080/health). The browser port is loopback-bound. API and PostgreSQL ports are private to Compose.

To enable Google sign-in locally, create a Google OAuth web client and set `GOOGLE_CLIENT_ID` in an untracked `.env` file. Add the exact browser origin `http://127.0.0.1:8080` to its authorized JavaScript origins. For public use, add `https://gpt.dreamlogsdata.com` as a separate authorized origin and configure the same client ID on the server. Email/password sign-in does not require Google configuration. Never put OAuth client secrets, database credentials, or model-provider credentials in browser code.

To stop the local stack, run `docker compose down`. Conversation data remains in the `postgres_data` volume. `docker compose down --volumes` permanently removes local database data.

## Privacy and data limits

Guests use an anonymous, same-origin HttpOnly session cookie. Guest chats, profile fields, projects, and messages belong to that browser session; a session expires after 30 days without activity, and activity extends its deadline. Signing in creates a separate account workspace. It does not move, copy, or merge guest data. Signing out clears account sign-in on this device and returns to the prior guest session. Use synthetic prompts on a public instance and protect database backups.

Account chats and profile preferences are stored by the service and follow the signed-in account across devices. Resetting your password signs out every device on that email account and preserves your chat history and preferences. Choose a unique password that you do not use elsewhere. A Google account and an email/password account with the same email are separate identities; accounts are not automatically linked. Account deletion is handled by the service operator through the support email shown on the Google sign-in consent screen; individual chats can be deleted in the app. Protected database backups may retain deleted data until backup files are removed.

Temporary chats are stored by the API while active. They never appear in history or search and are excluded from exports. They expire 24 hours after creation. Startup and hourly cleanup physically delete expired temporary rows, so physical removal can happen after expiry. Leaving Temporary mode does not bypass server-side expiry.

Voice dictation uses the browser’s speech-recognition service. Depending on the browser, audio may be processed by a service configured by the browser. GPT receives recognized text only after you send the message. Read-aloud uses browser speech synthesis; available voices and audio processing depend on the browser and device, and may use remote voices.

Custom instructions are added to saved, non-temporary chats when live models are used. Demo replies and Temporary chats do not include them. Instructions count against the live context limit, so a long instruction and prompt can be rejected together with HTTP 413. Display names are limited to 48 characters, nicknames to 32, and custom instructions to 300.

The JSON export streams profile, projects, saved conversation metadata, and messages. It excludes temporary chats, cookies, credentials, quota internals, and revisions. The response is capped at 5 MiB, 100 conversations, 10,000 messages, 200 messages per conversation, and 100 KB per message. If a bound is reached, the export ends with `"truncated": true`; Settings displays a warning. A truncated export is not a complete backup.

## Architecture

```mermaid
flowchart LR
  B[Browser · React SPA] -->|same origin| N[Nginx · static files + API proxy]
  N -->|SSE without buffering| A[FastAPI modular monolith]
  A --> P[(PostgreSQL · accounts, sessions, and chat data)]
  A -. default live mode .-> L[Private CPU Qwen llama.cpp servers]
  A -. optional inference .-> R[OpenRouter and inference provider]
  A -. optional inline files .-> G[Google AI Studio]
  C[Caddy · HTTPS for public serving] --> N
```

The browser and API share one origin. HttpOnly cookies identify the guest session and signed-in account; the API stores credential token hashes. Nginx serves the SPA and proxies `/api/` without buffering streamed events. FastAPI owns authentication, session, conversation, profile, project, preference, quota, and persistence rules. PostgreSQL is the source of truth. The app uses one API process and one database volume to keep a single low-cost VM simple to operate.

### Architecture decisions

- [ADR 0001 — PostgreSQL and a modular monolith](docs/adr/0001-postgres-modular-monolith.md)
- [ADR 0002 — Session profile, projects, and chat organization](docs/adr/0002-profile-projects-and-chat-organization.md)
- [ADR 0003 — Account authentication, device sessions and cross-device preferences](docs/adr/0003-account-authentication-and-preferences.md)
- [ADR 0004 — Verified signup and password recovery](docs/adr/0004-email-recovery.md)

### Test email locally

The default offline demo allows direct registration without mail. Run the Mailpit overlay to enable the production verification flow with an isolated local inbox and no external provider. Install the browser dependencies under `tests` first.

```sh
docker compose -f compose.yaml -f compose.mail.yaml up --build -d --wait
MAILPIT_URL=http://127.0.0.1:8025 npm --prefix tests test
```

Open [the local inbox](http://127.0.0.1:8025) for manual checks with synthetic addresses. In PowerShell set `$env:MAILPIT_URL='http://127.0.0.1:8025'` before running the tests and remove it afterwards. Run `docker compose up -d --wait --remove-orphans` to return to the default demo.

## Public CPU inference and request limits

The live configuration runs Qwen3-1.7B and Qwen3-0.6B GGUF models through the OpenAI-compatible llama.cpp API. Model servers are private Compose services. Input context is limited to 3,500 bytes and output to 256 tokens. The local servers handle one generation per model and two total generations at once. Model errors do not trigger automatic retries or a model change.

#### Live voice calls

With an empty composer, press the waveform, choose ไทย or English, confirm the notice and allow the microphone. Try asking “สองบวกสามเท่ากับเท่าไหร่” followed by “แล้วบวกอีกสองล่ะ”. You can interrupt the answer. Use headphones to reduce echo. Switching tabs ends the call. The separate microphone icon still dictates into the draft.

Set `GEMINI_LIVE_ENABLED=true` and a server-side `GEMINI_API_KEY` from an unbilled project in the live overlay. Use HTTPS. Voice is off by default, including in demo mode. Google receives audio and can review free-tier content. Voice mode continues the current conversation using recent completed text. It saves both speakers’ transcripts to the same chat, so you can type a follow-up or start another call after reloading. Audio is never saved by this app. Temporary voice transcripts expire with the temporary chat. See the [voice architecture and release checks](docs/adr/0006-live-voice.md).

#### Optional Gemini and public plugins

Enable Gemini 3.5 Flash-Lite only on an unbilled [Google AI Studio](https://aistudio.google.com/api-keys) project. Set `GEMINI_VISION_ENABLED=true` and `GEMINI_API_KEY` in the server environment. Never attach billing to this key's project for the free deployment. The app cannot detect a later billing change. Check [Google's terms](https://ai.google.dev/gemini-api/terms), [available regions](https://ai.google.dev/gemini-api/docs/available-regions) and [pricing](https://ai.google.dev/gemini-api/docs/pricing) before enabling it. This professional demo uses self-attestation for adults in eligible regions. It does not verify age or geolocation.

The first Gemini send on a page asks for confirmation. With live voice enabled, attaching an image or PDF shows a checkbox below the file name. Select Gemini to enable it. Google receives the prompt, relevant text history, applicable instructions and any uploaded document. Google can review and use free-tier input and output to improve products. Only use public or synthetic files. Leave **Keep this file for Voice Mode** checked to reuse it in the same chat for up to 24 hours, or uncheck for one reply. Send a prompt, confirm with **Agree and send**, then click the waveform button after the reply. The newest available image and PDF are preselected, and you can change or skip either. The image goes to Live on connection. Document questions use a separate Gemini reader on demand, up to four reads per call. Files sent before this feature, expired files and one-time uploads require reattachment. Text and answers remain in the chat. See [file handling and limits](docs/adr/0007-voice-files.md). The server checks format and size, then Google parses the document. A malformed, encrypted or complex document may be rejected. Usage counters reserve estimates, including a fixed PDF allowance, and do not measure provider billing.

The GitHub and Wikipedia plugins fetch public metadata or article introductions directly in the browser without OAuth, private repository access or write permissions. The lookup goes to the chosen source. Users can inspect it before adding it as text to their next prompt. These services can throttle requests independently. See [ADR 0005](docs/adr/0005-multimodal-input.md).

#### Optional free OpenRouter models

Use a dedicated key with a $0 spending limit. Set `OPENROUTER_API_KEY` and `OPENROUTER_FREE_MODELS=nvidia/nemotron-3.5-lightning:free,liquid/lfm-3-1.7b:free` in the server's ignored environment file. Leave the model list empty to disable external inference. Demo mode ignores these options. The server pins the destination and free model IDs, caps routing prices at zero, and disables SDK retries. [Free model availability and limits](https://openrouter.ai/collections/free-models/) can change independently of the application's usage counters.

| Input | Qwen and OpenRouter text models | Gemini 3.5 Flash-Lite |
| --- | --- | --- |
| Prompt, TXT, Markdown, CSV, JSON | Text, 3,500 bytes including instructions and file label | Same text budget |
| JPEG, PNG, WebP | Unavailable | One image up to 5 MB, resized in the browser to a JPEG up to 896 px |
| PDF | Unavailable | One unencrypted PDF up to 4 MB |
| Audio files, video, arbitrary URLs | Unavailable | Unavailable |
| Output | Streamed text, up to 256 tokens locally or 768 on OpenRouter | Streamed text |

The model selector reads capabilities from `GET /api/session`. Choosing an OpenRouter model sends the next prompt, relevant history (including earlier local turns), applicable custom instructions and attachments to OpenRouter and its inference provider. Image data is transient. Reattach images to retry. The app stores an image flag, the prompt and the reply. It rejects image URLs and attempts to send images to text models.

Before enabling a vision ID in production, run a private staging request with a synthetic image and verify the streamed answer, model, and zero cost. If the provider is unavailable, omit that ID. To roll back, clear the model list and recreate only the API. Keep migration 005 in place.

The live profile applies these daily request caps: 200 turns per session, 100 turns per session and model, 300 turns per client IP, 750 turns per model, and 1,500 turns globally. It also limits estimated reserved tokens to 400,000 per session and model, 1.2 million per IP, 3 million per model, and 6 million globally per UTC day. The per-session rate limit is 8 turns per minute. The edge proxy rate limits POST traffic to 90 requests per IP per minute with a 100-request burst. These are upper bounds; a limit can reject a turn, and users retry manually after the stated reset time.

For HTTPS staging on loopback, use the private model and Caddy overlays:

```sh
docker compose -f compose.yaml -f compose.models.yaml -f compose.staging.yaml up --build -d --wait
```

Staging is available at `https://localhost:18443`; its local certificate is not publicly trusted. Keep API, database, and model ports private. For public serving, set `APP_DOMAIN`, `RESEND_API_KEY` and a strong `POSTGRES_PASSWORD` in an untracked `.env` file, point DNS at the VM, and use `compose.prod.yaml` to serve through Caddy on ports 80 and 443. Never place provider keys in browser code or commit `.env`.

## Migrations and rollback

Migration 002 adds bounded profile fields and conversation organization state while preserving existing titles and messages. New temporary chats expire after 24 hours; hourly and startup cleanup remove expired rows. Migration 003 adds account credentials and account preferences. Migration 004 adds email verification timestamps, single-use link digests and daily mail counters. Migrations 005 and 006 record whether an image or PDF was used for a turn. Take a private PostgreSQL backup and restore-test it before rollback or migration changes.

Before serving an API version older than migration 002, remove temporary rows or keep that old version out of service. The old API does not filter temporary rows from conversation list and search, so it could expose temporary chats. Rolling back the schema can remove profile, project, and account data. See the [migration and rollback notes in ADR 0002](docs/adr/0002-profile-projects-and-chat-organization.md#migration-and-rollback).

## Verify changes

The CI badge links to the workflow for the PostgreSQL integration suite, browser flows, and a no-cost demo load check. A browser test that only passes on retry fails CI.

For a quick product review, try these checks with a fresh guest session.

| Action | Expected behavior | Automated coverage |
| --- | --- | --- |
| Open Templates, send a prompt, then press the waveform button | The original chat stays open. Escape dismisses the panel. | [Sidebar and mobile controls](tests/e2e/controls.spec.ts) |
| Attach a text file, type a question and remove the file | The question stays intact. Only the remaining text is sent. | [Draft and attachment behavior](tests/e2e/controls.spec.ts) |
| Stop while the first chat is being created | The prompt returns to the composer and inference never starts. | [Delayed requests and model limits](tests/e2e/limits.spec.ts) |
| Delete a chat while search is loading | Late results cannot put the deleted chat back in history. | [History and search](tests/e2e/history.spec.ts) |

To reproduce the checks locally:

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

The files are written to `docs/screenshots/gpt-settings-*.png`. Test counts are intentionally not duplicated here; check the current workflow for its actual result.

## Operations

- Run one Compose project per app and do not publish ports 5432, 8000, 8080, or 11434 to the internet.
- Public use requires trusted HTTPS, secure cookies, the configured rate limits, and explicit request and token budgets. A database volume is not a backup; create private backups and restore-test them.
- The API runs one Uvicorn worker. Generation slots are process-local, so horizontal API replicas need shared admission control before they are safe.
- An API restart ends active streams; startup marks unfinished assistant responses as interrupted. Completed messages remain stored.
- To make public serving private again, apply the staging overlay and remove the public DNS record separately if ending service. Preserve PostgreSQL and Caddy volumes; do not run `down --volumes` on a server.

Set `APP_DOMAIN` and a strong `POSTGRES_PASSWORD` in an ignored `.env` and point DNS at the VM. Verify that domain in [Resend](https://resend.com/domains). Leave click tracking disabled to preserve link fragments. Set `RESEND_API_KEY` to a sending-only key restricted to that domain and apply the production overlay. The API uses `accounts@APP_DOMAIN` as the sender and caps delivery at `EMAIL_DAILY_LIMIT` (default 90 per UTC day). Keep the existing Compose project name on upgrades so the PostgreSQL and model volumes stay attached.

```sh
docker compose -f compose.yaml -f compose.models.yaml -f compose.prod.yaml up --build -d --wait
```

### Changing domains

Add the new HTTPS origin to the existing Google Web client. Update the homepage and privacy links to `/about.html` and `/privacy.html` on the new host. Verify sign-in before removing the previous origin.

Set `PREVIOUS_DOMAIN` to the previous hostname and keep its DNS record pointing at Caddy. Old page links redirect with their path and query intact. API writes on the previous host return HTTP 410. Account owners sign in again on the new host to recover their data. Guest cookies are host-only. During the transition, a guest can download a JSON export by opening `/api/export` on the previous host in the original browser. The export limits above apply. No cookies or tokens travel in the redirect URL.

Create a private backup and restore-test it in a separate database before relying on it. The export and backups contain sensitive conversation data; keep them out of source control:

```sh
umask 077
docker compose exec -T db pg_dump --exclude-table-data=voice_files -U chatgpt chatgpt > backup.sql
docker compose exec -T db createdb -U chatgpt gpt_restore_check
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U chatgpt -d gpt_restore_check < backup.sql
docker compose exec -T db dropdb -U chatgpt gpt_restore_check
```
