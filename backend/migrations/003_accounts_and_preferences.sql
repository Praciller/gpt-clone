CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
    provider TEXT NOT NULL CHECK (provider IN ('email', 'google')),
    password_hash TEXT,
    google_sub TEXT UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT accounts_provider_credentials_check CHECK (
        (provider = 'email' AND password_hash IS NOT NULL AND google_sub IS NULL)
        OR (provider = 'google' AND password_hash IS NULL AND google_sub IS NOT NULL)
    )
);

CREATE UNIQUE INDEX accounts_email_provider_idx
    ON accounts(email)
    WHERE provider = 'email';

ALTER TABLE sessions
    ADD COLUMN account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE;

CREATE UNIQUE INDEX sessions_account_workspace_idx
    ON sessions(account_id)
    WHERE account_id IS NOT NULL;

CREATE TABLE account_auth_credentials (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    token_hash BYTEA NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ
);

CREATE INDEX account_auth_credentials_active_idx
    ON account_auth_credentials(token_hash, expires_at)
    WHERE revoked_at IS NULL;

CREATE TABLE account_preferences (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    theme TEXT NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark', 'light', 'system')),
    model TEXT NOT NULL DEFAULT '' CHECK (length(model) <= 120),
    voice_input_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    read_aloud_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    voice_name TEXT NOT NULL DEFAULT '' CHECK (length(voice_name) <= 120),
    voice_rate DOUBLE PRECISION NOT NULL DEFAULT 1.0 CHECK (voice_rate BETWEEN 0.75 AND 1.25),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE auth_attempts (
    scope_hash TEXT PRIMARY KEY CHECK (length(scope_hash) = 64),
    window_started_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL CHECK (attempts > 0)
);

CREATE TABLE google_nonces (
    nonce_hash BYTEA PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ
);

CREATE INDEX google_nonces_expiry_idx ON google_nonces(expires_at);
