# ADR 0001: PostgreSQL and a modular monolith

- Status: accepted
- Date: 2026-12-19

## Decision

Run the browser app, one API service, and PostgreSQL in Docker Compose. Keep conversation rules and storage behind the API modules; use PostgreSQL as the durable source of truth. Nginx serves the static SPA and proxies `/api/` on the same origin.

## Why

The interview app needs durable conversation history and reliable idempotency across API restarts. PostgreSQL handles both without introducing another datastore. One API process and one database are easier to operate on a small single VM, while the same-origin proxy preserves streaming without requiring CORS configuration.

## Trade-offs

This is not highly available: the VM and database volume remain single failure domains. A named volume survives container recreation but is not a backup; operators must schedule and test database backups. Avoid splitting the API into workers, queues, or additional services until measured load or availability needs justify the added cost. Keep the database and API unexposed, and put a trusted HTTPS and authentication proxy in front of the loopback web port before public use.
