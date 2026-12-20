CREATE TABLE voice_files (
    message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    media_type TEXT NOT NULL CHECK (media_type IN ('image/jpeg', 'application/pdf')),
    payload BYTEA NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    CHECK (octet_length(payload) BETWEEN 1 AND
           CASE WHEN media_type = 'image/jpeg' THEN 450000 ELSE 4000000 END)
);
CREATE INDEX voice_files_expiry_idx ON voice_files(expires_at);
