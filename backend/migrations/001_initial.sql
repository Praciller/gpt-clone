CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    token_hash BYTEA NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    rate_minute TIMESTAMPTZ NOT NULL DEFAULT date_trunc('minute', NOW()),
    minute_count INTEGER NOT NULL DEFAULT 0 CHECK (minute_count >= 0),
    rate_day DATE NOT NULL DEFAULT (NOW() AT TIME ZONE 'UTC')::date,
    day_count INTEGER NOT NULL DEFAULT 0 CHECK (day_count >= 0)
);

CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT 'New chat' CHECK (length(title) BETWEEN 1 AND 120),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX conversations_owner_updated_idx
    ON conversations(session_id, updated_at DESC, id DESC);

CREATE TABLE chat_turns (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    client_turn_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    user_message_id TEXT NOT NULL,
    assistant_message_id TEXT NOT NULL,
    requested_model TEXT NOT NULL,
    is_regeneration BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(conversation_id, client_turn_id)
);

CREATE INDEX chat_turns_conversation_created_idx
    ON chat_turns(conversation_id, created_at DESC);

CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
    sequence BIGSERIAL NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL DEFAULT '',
    model TEXT,
    status TEXT NOT NULL CHECK (
        status IN ('streaming', 'completed', 'stopped', 'failed', 'interrupted')
    ),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX messages_conversation_created_idx
    ON messages(conversation_id, sequence);

CREATE INDEX messages_turn_idx ON messages(turn_id);

CREATE UNIQUE INDEX one_active_assistant_per_conversation_idx
    ON messages(conversation_id)
    WHERE role = 'assistant' AND status = 'streaming';

CREATE TABLE message_revisions (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    source_turn_id TEXT NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('completed', 'stopped', 'failed', 'interrupted')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX message_revisions_message_created_idx
    ON message_revisions(message_id, created_at DESC);

CREATE TABLE daily_live_usage (
    usage_day DATE NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('global', 'model', 'session_model', 'ip')),
    scope_key TEXT NOT NULL,
    request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
    reserved_tokens INTEGER NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (usage_day, scope, scope_key)
);

CREATE INDEX daily_live_usage_cleanup_idx ON daily_live_usage(usage_day);
