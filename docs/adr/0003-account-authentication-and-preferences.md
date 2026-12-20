# ADR 0003: Account authentication and cross-device workspaces

> [ADR 0004](0004-email-recovery.md) supersedes the original email registration and recovery policy for deployments with mail enabled.

- Status: accepted
- Date: 2026-12-19

## Decision

Keep the anonymous session cookie as the guest identity and add email/password and Google sign-in inside the existing API and PostgreSQL service. Migration 003 preserves every existing session as a guest workspace. An account gets one durable workspace represented by a `sessions` row with an `account_id` and an infinite expiry. That row uses a random, unreachable token hash, so the existing guest cookie cannot resolve it. No guest data is copied or merged into an account. After logout, a browser resumes the guest workspace carried by its separate guest cookie.

Each device receives a separate random, HttpOnly, SameSite=Lax auth cookie. PostgreSQL stores only its SHA-256 hash and can revoke that device credential at logout; other devices remain signed in. Normal requests never refresh or reissue the auth cookie. The optional `X-Workspace` header binds data requests to `guest` or the authenticated account ID and returns `409` with `Workspace changed. Reload to continue.` when a tab's identity has changed. Requests without the header remain supported for bootstrap and older clients.

Email registration validates syntax and normalizes the address, hashes passwords with Argon2id, and accepts 12–128 characters. Login uses the same generic `401` response for unknown email and wrong password. Hashed email and client-address scopes in PostgreSQL throttle registration, password login, and Google login separately at eight attempts per scope per hour; successful registrations count toward the registration budget. Limits return `429` and `Retry-After`. Password hashing and verification run in worker threads with a small concurrency bound. The service does not verify email ownership, send email, or provide password reset.

When `GOOGLE_CLIENT_ID` is configured, `GET /api/auth` returns a short-lived nonce and sets its HttpOnly cookie. Google sign-in verifies the credential with Google's `google-auth` ID-token verifier against the configured client ID, then checks issuer, expiration, verified email, subject, and the one-use nonce. Google accounts are identified only by `sub`. Email-provider accounts have a separate partial unique email index, so equal email text never auto-links the two providers or merges their workspaces.

Store theme, model, and voice controls in `account_preferences` for signed-in users. Preserve the existing per-session profile API and guest preferences. The public-facing demo model label is `GPT Demo`; provider and local model IDs, existing database names, and the guest cookie name remain stable.

## Why

The existing `sessions` table already owns profiles, projects, chats, messages, and usage accounting. Adding an account owner to a durable session lets the current API enforce the same ownership rules for guests and signed-in users without a second persistence service or a data-copy flow. Separate account and guest cookies make logout deterministic and prevent account credentials from silently adopting anonymous history.

Google subject-based identity avoids linking separate identity providers from an email claim. A per-device token hash supports targeted logout without storing bearer tokens. One-use nonces bind the GIS credential to this browser's sign-in challenge, and the database update makes nonce consumption atomic across concurrent requests.

## Trade-offs

Email/password registration proves only that the user can submit that address; it does not prove ownership. There is no password recovery flow, so a forgotten password cannot be reset through the application. Google sign-in is unavailable until an operator configures a client ID. The API uses a modest database-backed attempt limit and a bounded Argon2 worker semaphore, which can temporarily throttle shared networks during repeated sign-in failures.

The account workspace is permanent while account data exists. Auth cookies expire after their configured lifetime and are not silently refreshed, so users may need to sign in again. Logout revokes only the current device credential and deliberately leaves the guest cookie and guest data intact. The current guest-session deletion endpoint rejects account workspaces with `409`; it does not delete an account or account data.

## Migration and rollback

Migration 003 adds `accounts`, `account_auth_credentials`, `account_preferences`, `auth_attempts`, and `google_nonces`, then adds nullable `sessions.account_id`. Existing session and conversation rows remain guest-owned and retain their data. Running the migration again is handled by the existing migration ledger.

An API version from before migration 003 ignores the auth credential table and cannot resolve an account workspace from the guest cookie: the workspace hash was generated independently and is not present in any cookie, and its `expires_at` is infinite so old expiry cleanup does not remove it. Rollback to that API therefore pauses account access while leaving account workspaces durable. Do not drop migration 003 or delete its account rows as part of an application rollback.

For rollback to code from before migration 002, follow the earlier [ADR 0002 rollback rule](0002-profile-projects-and-chat-organization.md): remove temporary chats or keep the old API out of service, because that API cannot filter them. Before any schema rollback that drops account tables or columns, take and verify a database backup.
