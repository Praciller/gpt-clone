# Project guidance

- Treat `backend/app/` as the owner of session, conversation, persistence, and stream behavior; treat `frontend/src/` as its same-origin consumer.
- Before changing chat streaming or proxy behavior, use `.agents/skills/verify-chat-stream/SKILL.md` and keep both sides of the API contract aligned.
- Use the no-cost `demo` mode for default local and CI checks. Never put a provider key or user data in source, fixtures, screenshots, or logs.
- Start the stack with `docker compose up --build -d --wait`; verify the browser flow with `npm --prefix tests ci` and `npm --prefix tests test`, then run `python tests/load_smoke.py` in demo mode.
- Keep API, database, and model ports private. The web port is loopback-bound by default. Public use requires Caddy HTTPS, secure cookies, rate limits, and explicit request/token budgets; never expose an external provider key in browser code.
- Before staging a live CPU model, use `compose.models.yaml` with the private TLS overlay. Before public serving, verify DNS and use `compose.prod.yaml`; never publish ports before a staging check succeeds.
- Keep the service count small for a single low-cost VM. Record consequential architecture changes in `docs/adr/`.
