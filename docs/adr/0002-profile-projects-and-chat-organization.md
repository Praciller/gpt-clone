# ADR 0002: Session profile, projects, and chat organization

- Status: accepted
- Date: 2026-12-19

## Decision

Extend the existing anonymous session and conversation records in PostgreSQL. Store three bounded profile fields on `sessions`; keep projects session-owned; add pin, archive, project, and temporary state to conversations. A composite foreign key binds each project assignment to the conversation's owning session. Add account endpoints to the existing API process and use the existing hourly cleanup task for temporary-chat deletion.

The public API keeps `/api/session` unchanged. API responses use `Cache-Control: no-store`. Temporary chats are hidden from list, search, and export and are filtered by expiry on reads before the hourly cleanup removes their rows. They cannot be pinned, archived, or filed and never derive a title from a user prompt. Session deletion takes the session row lock shared by turn creation and rejects with `409` while a response is active; otherwise the session cascade removes its owned data and the API clears the cookie.

Saved custom instructions are added to live, non-temporary model context as a separate user-role preference before chat history. The text and its framing count against the context limit and live reserved-token estimate. This keeps the preference in user input instead of elevating user-authored text into privileged system instructions. If the preference and current prompt exceed the available context, the API returns `413` with a prompt-specific explanation.

Export streams JSON from PostgreSQL with a 5 MiB total limit, up to 100 conversations, 10,000 messages, and 100,000 bytes per message. It can end with `truncated: true` when a bound is reached. It includes only profile, projects, non-temporary conversation metadata, and messages. Credentials, session tokens, quota internals, and revisions are excluded.

## Why

The existing session cookie is already the API's identity boundary, so profile and project ownership can be enforced without adding authentication infrastructure or another service. PostgreSQL can enforce project ownership even if an application path misses a validation check. Temporary expiry filtering makes the 24-hour boundary effective between hourly cleanup runs. Streaming with fixed limits keeps export memory and response size bounded.

## Trade-offs

The profile is tied to one anonymous browser session and is not available across devices. Deleting a session during a generation is rejected until the response ends or is stopped. The export may be incomplete after a documented size bound, and clients must inspect `truncated`. Custom instructions consume user context and can make an otherwise valid prompt too large; the API explains that failure before it consumes a live quota reservation.

## Migration and rollback

Migration 002 adds defaults so existing sessions and conversations retain empty profile fields and unpinned, active, non-temporary state. It does not rewrite legacy titles or messages. Migration startup records applied versions and skips them on rerun.

Before restoring an API version that predates migration 002, remove all temporary rows or keep that old version out of service. The old API does not filter `temporary` and would expose temporary conversations through its normal list and search. Schema rollback also discards profile and project data, so take a verified database backup before any rollback that drops these columns or tables.
