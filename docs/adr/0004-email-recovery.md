# 0004 · Verified signup and password recovery

## Decision

Use Resend for hosted transactional email and Mailpit for local browser tests. Direct registration remains available in the offline demo. The production overlay requires a sending key and an HTTPS origin. The browser uses the API's emailLinks flag to select the flow.

A request for verification or recovery returns the same acknowledgement regardless of account existence. Only the mailbox holder can choose the initial password. A link opens a form, so mail scanners that fetch a URL cannot consume the link. A random 256-bit token travels in the URL fragment and is removed from browser history on load. Only its digest is persisted. A new link replaces its predecessor after a 60-second cooldown. Each link expires after 15 minutes.

PostgreSQL consumes a matching link and applies the account change in one transaction. A reset revokes all credentials for that email identity. A concurrent login rechecks the password hash under the account lock. Google identities and guest data stay separate. Existing email accounts can still log in and can verify ownership through recovery.

## Trade-offs and operations

A managed sender avoids running an SMTP server on the VM. The provider receives the address and message. Disable tracking. Protect the domain-scoped key and exclude email bodies, passwords and links from logs and test artifacts.

The API limits requests by address and client IP and reserves a daily send budget in PostgreSQL. Background delivery retries transient errors with the same idempotency key. A restart can interrupt delivery. Users can request a new link after the cooldown. Monitor the sanitized Account mail failed log, daily reservations and provider bounces. Consider a durable queue if delivery requirements grow.

Migration 004 is additive. Back up the database before deploying. Keep the columns and tables on rollback, restore the prior images and configuration, and block direct registration at the edge if reverting to an API without verification. Never restore an older snapshot over newer conversations as a routine rollback.
