---
name: verify-chat-stream
description: Verify the same-origin conversation flow, SSE delivery through Nginx, and persisted chat history when changing chat, proxy, or session behavior.
---

# Verify the chat stream

Use this workflow when changing any producer or consumer of `/api/conversations`, turn streaming, session cookies, or the Nginx API proxy.

## Safety and scope

- Use the default `CHAT_MODE=demo`; the check must not call a paid model provider.
- Keep the app and database ports private. The browser entry point binds to `127.0.0.1` by default.
- Do not put API keys, cookies, or personal prompts in logs, fixtures, or screenshots.
- Keep the scripted load within its built-in limit of 20 sessions and 5 turns per session.

## Checks

1. Read the live API and frontend code, and confirm the request, SSE event, error, and persistence contract at both sides of the boundary.
2. Start the stack with `docker compose up --build -d --wait`. Check `docker compose ps` and `GET /health` through the web entry point.
3. Run `npm --prefix tests ci` and `npm --prefix tests test`. The browser flow must create a conversation, submit a Thai prompt, receive streamed text, then reload and find the persisted messages.
4. Run `python tests/load_smoke.py`. It checks demo mode before creating data and verifies SSE completion and persisted messages under modest concurrency.
5. Inspect the Nginx config for disabled response buffering on `/api/`, loopback-only host binding, and SPA fallback for `/c/:id`. Review health, logs, and the final diff for credentials or accidental public ports.

Report each executed check and any skipped case. If the same approach fails twice, stop repeating it and identify a new hypothesis.
