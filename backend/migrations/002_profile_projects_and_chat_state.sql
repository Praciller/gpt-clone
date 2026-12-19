ALTER TABLE sessions
    ADD COLUMN display_name TEXT NOT NULL DEFAULT '' CHECK (length(display_name) <= 48),
    ADD COLUMN nickname TEXT NOT NULL DEFAULT '' CHECK (length(nickname) <= 32),
    ADD COLUMN custom_instructions TEXT NOT NULL DEFAULT '' CHECK (length(custom_instructions) <= 300);

CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (id, session_id)
);

CREATE INDEX projects_owner_created_idx ON projects(session_id, created_at, id);

ALTER TABLE conversations
    ADD COLUMN pinned BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN archived BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN project_id TEXT,
    ADD COLUMN temporary BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN temporary_expires_at TIMESTAMPTZ,
    ADD CONSTRAINT conversations_archived_unpinned_check CHECK (NOT (archived AND pinned)),
    ADD CONSTRAINT conversations_temporary_unorganized_check CHECK (
        NOT temporary OR (NOT pinned AND NOT archived AND project_id IS NULL)
    ),
    ADD CONSTRAINT conversations_temporary_expiry_check CHECK (
        (temporary AND temporary_expires_at IS NOT NULL)
        OR (NOT temporary AND temporary_expires_at IS NULL)
    ),
    ADD CONSTRAINT conversations_project_owner_fk
        FOREIGN KEY (project_id, session_id)
        REFERENCES projects(id, session_id)
        ON DELETE SET NULL (project_id);

CREATE INDEX conversations_owner_archive_idx
    ON conversations(session_id, archived, updated_at DESC, id DESC)
    WHERE temporary = FALSE;

CREATE INDEX conversations_temporary_expiry_idx
    ON conversations(temporary_expires_at)
    WHERE temporary = TRUE;
