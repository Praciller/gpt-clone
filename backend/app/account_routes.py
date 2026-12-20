from __future__ import annotations

import json
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

import asyncpg
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import StreamingResponse

from app.config import Settings
from app.models import ProfilePatchBody, ProjectBody
from app.utils import utc_iso

MAX_EXPORT_BYTES = 5 * 1024 * 1024
MAX_EXPORT_MESSAGE_BYTES = 100_000
MAX_EXPORT_MESSAGES = 10_000
MAX_EXPORT_CONVERSATIONS = 100


def _profile(row: asyncpg.Record) -> dict[str, str]:
    return {
        "displayName": row["display_name"],
        "nickname": row["nickname"],
        "customInstructions": row["custom_instructions"],
    }


def register_account_routes(
    app: FastAPI,
    config: Settings,
    current_session_id: Callable[..., Any],
) -> None:
    @app.get("/api/profile")
    async def get_profile(
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> dict[str, str]:
        async with request.app.state.pool.acquire() as connection:
            row = await connection.fetchrow(
                "SELECT display_name, nickname, custom_instructions FROM sessions WHERE id = $1",
                session_id,
            )
        if row is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        return _profile(row)

    @app.patch("/api/profile")
    async def update_profile(
        body: ProfilePatchBody,
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> dict[str, str]:
        fields = body.model_fields_set
        async with request.app.state.pool.acquire() as connection:
            row = await connection.fetchrow(
                """
                UPDATE sessions
                SET display_name = CASE WHEN $2 THEN $3 ELSE display_name END,
                    nickname = CASE WHEN $4 THEN $5 ELSE nickname END,
                    custom_instructions = CASE WHEN $6 THEN $7 ELSE custom_instructions END
                WHERE id = $1
                RETURNING display_name, nickname, custom_instructions
                """,
                session_id,
                "display_name" in fields,
                body.display_name,
                "nickname" in fields,
                body.nickname,
                "custom_instructions" in fields,
                body.custom_instructions,
            )
        if row is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        return _profile(row)

    @app.get("/api/usage")
    async def get_usage(
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> dict[str, Any]:
        now = datetime.now(UTC)
        reset_at = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        models: list[dict[str, Any]] = []
        if config.chat_mode == "live":
            async with request.app.state.pool.acquire() as connection:
                rows = await connection.fetch(
                    """
                    SELECT scope_key, request_count, reserved_tokens
                    FROM daily_live_usage
                    WHERE usage_day = (NOW() AT TIME ZONE 'UTC')::date
                      AND scope = 'session_model'
                      AND scope_key = ANY($1::text[])
                    """,
                    [f"{session_id}:{target.id}" for target in config.targets],
                )
            usage = {
                row["scope_key"].split(":", 1)[1]: row
                for row in rows
                if row["scope_key"].startswith(f"{session_id}:")
            }
            for target in config.targets:
                row = usage.get(target.id)
                models.append(
                    {
                        "model": target.id,
                        "requests": row["request_count"] if row else 0,
                        "requestLimit": config.session_live_requests_per_model_per_day,
                        "reservedTokens": row["reserved_tokens"] if row else 0,
                        "tokenLimit": config.session_live_tokens_per_model_per_day,
                    }
                )
        return {"resetAt": utc_iso(reset_at), "models": models}

    @app.delete("/api/session", status_code=204)
    async def delete_session(
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> Response:
        async with request.app.state.pool.acquire() as connection:
            async with connection.transaction():
                locked_session = await connection.fetchrow(
                    "SELECT id, account_id FROM sessions WHERE id = $1 FOR UPDATE",
                    session_id,
                )
                if locked_session is None:
                    raise HTTPException(status_code=404, detail="Session not found.")
                if locked_session["account_id"] is not None:
                    raise HTTPException(
                        status_code=409,
                        detail="Account workspaces cannot be deleted from this endpoint.",
                    )
                active_message = await connection.fetchval(
                    """
                    SELECT m.id
                    FROM messages m
                    JOIN conversations c ON c.id = m.conversation_id
                    WHERE c.session_id = $1 AND m.role = 'assistant' AND m.status = 'streaming'
                    LIMIT 1
                    """,
                    session_id,
                )
                active_task = any(
                    active.session_id == session_id
                    and active.task is not None
                    and not active.task.done()
                    for active in request.app.state.active_turns.values()
                )
                if active_message is not None or active_task:
                    raise HTTPException(
                        status_code=409,
                        detail="Stop active responses before deleting this session.",
                    )
                await connection.execute(
                    "DELETE FROM daily_live_usage WHERE scope = 'session_model' AND scope_key LIKE $1",
                    f"{session_id}:%",
                )
                deleted = await connection.fetchval(
                    "DELETE FROM sessions WHERE id = $1 RETURNING id", session_id
                )
        if deleted is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        response = Response(status_code=204)
        response.delete_cookie(
            key=config.cookie_name,
            path="/",
            secure=config.cookie_secure,
            httponly=True,
            samesite="lax",
        )
        return response

    @app.get("/api/projects")
    async def list_projects(
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> dict[str, Any]:
        async with request.app.state.pool.acquire() as connection:
            rows = await connection.fetch(
                "SELECT id, name FROM projects WHERE session_id = $1 ORDER BY created_at, id",
                session_id,
            )
        return {"projects": [{"id": row["id"], "name": row["name"]} for row in rows]}

    @app.post("/api/projects")
    async def create_project(
        body: ProjectBody,
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> dict[str, str]:
        project_id = str(uuid4())
        async with request.app.state.pool.acquire() as connection:
            async with connection.transaction():
                locked_session = await connection.fetchval(
                    "SELECT id FROM sessions WHERE id = $1 FOR UPDATE", session_id
                )
                if locked_session is None:
                    raise HTTPException(status_code=404, detail="Session not found.")
                count = await connection.fetchval(
                    "SELECT COUNT(*) FROM projects WHERE session_id = $1", session_id
                )
                if count >= 30:
                    raise HTTPException(status_code=429, detail="Project limit reached.")
                row = await connection.fetchrow(
                    "INSERT INTO projects(id, session_id, name) VALUES ($1, $2, $3) RETURNING id, name",
                    project_id,
                    session_id,
                    body.name,
                )
        return {"id": row["id"], "name": row["name"]}

    @app.patch("/api/projects/{project_id}")
    async def update_project(
        project_id: str,
        body: ProjectBody,
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> dict[str, str]:
        if "\x00" in project_id:
            raise HTTPException(status_code=404, detail="Project not found.")
        async with request.app.state.pool.acquire() as connection:
            row = await connection.fetchrow(
                """
                UPDATE projects SET name = $3, updated_at = NOW()
                WHERE id = $1 AND session_id = $2
                RETURNING id, name
                """,
                project_id,
                session_id,
                body.name,
            )
        if row is None:
            raise HTTPException(status_code=404, detail="Project not found.")
        return {"id": row["id"], "name": row["name"]}

    @app.delete("/api/projects/{project_id}", status_code=204)
    async def delete_project(
        project_id: str,
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> Response:
        if "\x00" in project_id:
            raise HTTPException(status_code=404, detail="Project not found.")
        async with request.app.state.pool.acquire() as connection:
            async with connection.transaction():
                row = await connection.fetchrow(
                    "SELECT id FROM projects WHERE id = $1 AND session_id = $2 FOR UPDATE",
                    project_id,
                    session_id,
                )
                if row is None:
                    raise HTTPException(status_code=404, detail="Project not found.")
                await connection.execute(
                    "UPDATE conversations SET project_id = NULL WHERE session_id = $1 AND project_id = $2",
                    session_id,
                    project_id,
                )
                await connection.execute(
                    "DELETE FROM projects WHERE id = $1 AND session_id = $2",
                    project_id,
                    session_id,
                )
        return Response(status_code=204)

    @app.get("/api/export")
    async def export_data(
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> StreamingResponse:
        async def stream_export():
            async with request.app.state.pool.acquire() as connection:
                async with connection.transaction():
                    profile_row = await connection.fetchrow(
                        """
                        SELECT display_name, nickname, custom_instructions
                        FROM sessions WHERE id = $1 FOR SHARE
                        """,
                        session_id,
                    )
                    if profile_row is None:
                        return
                    project_rows = await connection.fetch(
                        "SELECT id, name FROM projects WHERE session_id = $1 ORDER BY created_at, id",
                        session_id,
                    )
                    header = (
                        "{\"profile\":"
                        + json.dumps(_profile(profile_row), ensure_ascii=False, separators=(",", ":"))
                        + ",\"projects\":"
                        + json.dumps(
                            [{"id": row["id"], "name": row["name"]} for row in project_rows],
                            ensure_ascii=False,
                            separators=(",", ":"),
                        )
                        + ",\"conversations\":["
                    )
                    total_bytes = len(header.encode("utf-8"))
                    suffix_reserve = 64
                    yield header

                    current_id: str | None = None
                    current_has_messages = False
                    current_message_count = 0
                    exported_conversations = 0
                    exported_messages = 0
                    truncated = False

                    cursor = connection.cursor(
                        """
                        WITH selected AS (
                            SELECT id, title, created_at, updated_at, pinned, archived, project_id,
                                   temporary, session_id
                            FROM conversations
                            WHERE session_id = $1 AND temporary = FALSE
                            ORDER BY updated_at DESC, id DESC
                            LIMIT 101
                        )
                        SELECT c.id, c.title, c.created_at, c.updated_at, c.pinned,
                               c.archived, c.project_id, c.temporary,
                               m.id AS message_id, m.role,
                               CASE WHEN octet_length(m.content) <= $2 THEN m.content END AS content,
                               octet_length(m.content) AS content_bytes, m.status,
                               m.created_at AS message_created_at, m.model
                        FROM selected c
                        LEFT JOIN messages m ON m.conversation_id = c.id
                        ORDER BY c.updated_at DESC, c.id DESC, m.sequence
                        """,
                        session_id,
                        MAX_EXPORT_MESSAGE_BYTES,
                    )
                    async for row in cursor:
                        if row["id"] != current_id:
                            if current_id is not None:
                                yield "]}"
                                total_bytes += 2
                                current_id = None
                            if exported_conversations >= MAX_EXPORT_CONVERSATIONS:
                                truncated = True
                                break
                            conversation = {
                                "id": row["id"],
                                "title": row["title"],
                                "createdAt": utc_iso(row["created_at"]),
                                "updatedAt": utc_iso(row["updated_at"]),
                                "pinned": row["pinned"],
                                "archived": row["archived"],
                                "projectId": row["project_id"],
                                "temporary": row["temporary"],
                            }
                            chat_header = (
                                ("," if exported_conversations else "")
                                + json.dumps(conversation, ensure_ascii=False, separators=(",", ":"))[:-1]
                                + ",\"messages\":["
                            )
                            chat_header_bytes = len(chat_header.encode("utf-8"))
                            if total_bytes + chat_header_bytes + 2 + suffix_reserve > MAX_EXPORT_BYTES:
                                truncated = True
                                break
                            yield chat_header
                            total_bytes += chat_header_bytes
                            current_id = row["id"]
                            current_has_messages = False
                            current_message_count = 0
                            exported_conversations += 1

                        if row["message_id"] is None:
                            continue
                        if row["content_bytes"] > MAX_EXPORT_MESSAGE_BYTES:
                            truncated = True
                            break
                        if current_message_count >= 200 or exported_messages >= MAX_EXPORT_MESSAGES:
                            truncated = True
                            break
                        message = {
                            "id": row["message_id"],
                            "role": row["role"],
                            "content": row["content"],
                            "status": row["status"],
                            "createdAt": utc_iso(row["message_created_at"]),
                            "model": row["model"],
                        }
                        serialized_message = json.dumps(
                            message, ensure_ascii=False, separators=(",", ":")
                        )
                        chunk = ("," if current_has_messages else "") + serialized_message
                        chunk_bytes = len(chunk.encode("utf-8"))
                        if total_bytes + chunk_bytes + 2 + suffix_reserve > MAX_EXPORT_BYTES:
                            truncated = True
                            break
                        yield chunk
                        total_bytes += chunk_bytes
                        current_has_messages = True
                        current_message_count += 1
                        exported_messages += 1

                    if current_id is not None:
                        yield "]}"
                    yield f"],\"truncated\":{str(truncated).lower()}}}"

        return StreamingResponse(
            stream_export(),
            media_type="application/json",
            headers={"Content-Disposition": 'attachment; filename="gpt-data-export.json"'},
        )
