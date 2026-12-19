# ADR 0001: PostgreSQL and a modular monolith

- Status: accepted
- Date: 2026-12-19

## Decision

Run the browser app, one API service, and PostgreSQL in Docker Compose. Keep conversation rules and storage behind the API modules; use PostgreSQL as the durable source of truth. Nginx serves the static SPA and proxies `/api/` on the same origin.

## Why

The app needs durable conversation history and reliable idempotency across API restarts. PostgreSQL handles both without introducing another datastore. One API process and one database are easier to operate on a small single VM, while the same-origin proxy preserves streaming without requiring CORS configuration.

## Trade-offs

This is not highly available: the VM and database volume remain single failure domains. A named volume survives container recreation but is not a backup; operators must schedule, secure, and test database backups. Generation slots are process-local, so the current one-worker API must not be horizontally scaled until admission control is shared. The public demo intentionally has no sign-in; add an identity gateway in front of the HTTPS web entry point if access must be restricted.
