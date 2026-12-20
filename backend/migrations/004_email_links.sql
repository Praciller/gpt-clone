ALTER TABLE accounts ADD COLUMN email_verified_at TIMESTAMPTZ;
UPDATE accounts SET email_verified_at = created_at WHERE provider = 'google';

CREATE TABLE email_links (
    token_hash BYTEA PRIMARY KEY,
    email TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')),
    account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    UNIQUE (email, purpose),
    CHECK ((purpose = 'reset') = (account_id IS NOT NULL))
);
CREATE INDEX email_links_expiry ON email_links(expires_at);

CREATE TABLE mail_usage (
    day DATE PRIMARY KEY,
    reserved INTEGER NOT NULL CHECK (reserved > 0)
);
