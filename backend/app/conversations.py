"""Shared ownership and creation rules for text and voice transactions."""
from uuid import uuid4

import asyncpg
from fastapi import HTTPException

from app.models import CreateConversationBody


async def get_owned_conversation(
    connection: asyncpg.Connection,
    conversation_id: str,
    session_id: str,
    *,
    for_update: bool = False,
) -> asyncpg.Record | None:
    suffix = " FOR UPDATE" if for_update else ""
    return await connection.fetchrow(
        f"""
        SELECT id, title, created_at, updated_at, pinned, archived, project_id,
               temporary, temporary_expires_at
        FROM conversations
        WHERE id = $1 AND session_id = $2
          AND (temporary = FALSE OR temporary_expires_at > NOW())
        {suffix}
        """,
        conversation_id,
        session_id,
    )


async def insert_conversation(
    connection: asyncpg.Connection, session_id: str, body: CreateConversationBody,
) -> asyncpg.Record:
    conversation_id = str(uuid4())
    locked_session = await connection.fetchval(
        "SELECT id FROM sessions WHERE id = $1 FOR UPDATE", session_id
    )
    if locked_session is None:
        raise HTTPException(status_code=404, detail="Session not found.")
    count = await connection.fetchval(
        """
        SELECT COUNT(*) FROM conversations
        WHERE session_id = $1
          AND (temporary = FALSE OR temporary_expires_at > NOW())
        """,
        session_id,
    )
    if count >= 100:
        raise HTTPException(status_code=429, detail="Conversation limit reached.")
    if body.project_id is not None:
        project = await connection.fetchval(
            "SELECT id FROM projects WHERE id = $1 AND session_id = $2 FOR KEY SHARE",
            body.project_id,
            session_id,
        )
        if project is None:
            raise HTTPException(status_code=404, detail="Project not found.")
    row = await connection.fetchrow(
        """
        INSERT INTO conversations(
            id, session_id, project_id, temporary, temporary_expires_at
        )
        VALUES (
            $1, $2, $3, $4,
            CASE WHEN $4 THEN NOW() + INTERVAL '24 hours' ELSE NULL END
        )
        RETURNING id, title, updated_at, pinned, archived, project_id, temporary
        """,
        conversation_id,
        session_id,
        body.project_id,
        body.temporary,
    )
    return row
