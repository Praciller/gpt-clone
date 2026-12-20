from __future__ import annotations

import asyncio
import hashlib
import secrets
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

import asyncpg
from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse

from app.config import ModelTarget, Settings
from app.account_routes import register_account_routes
from app.auth import resolve_account_context, verify_workspace_header
from app.auth_routes import register_auth_routes
from app.errors import ApiError
from app.generation import (
    ActiveTurn,
    build_history as _build_history,
    history_with_current as _history_with_current,
    run_generation as _run_generation,
    turn_stream as _turn_stream,
)
from app.models import (
    CreateConversationBody,
    TurnBody,
    UpdateConversationBody,
)
from app.quotas import (
    RETRY_MINUTE_SECONDS,
    local_token_estimate as _local_token_estimate,
    next_utc_midnight_seconds as _next_utc_midnight_seconds,
    release_slot as _release_slot,
    reserve_live_usage as _reserve_live_usage,
    try_acquire_slot as _try_acquire_slot,
)
from app.utils import (
    client_ip_key as _client_ip_key,
    request_hash as _request_hash,
    request_title as _request_title,
    text_budget_size as _text_budget_size,
    utc_iso as _utc_iso,
)

def register_routes(app: FastAPI, config: Settings) -> None:
    async def current_session_id(request: Request, response: Response) -> str:
        account = await resolve_account_context(request, config)
        bootstrap = (
            request.url.path == "/api/session" and request.method == "GET"
        ) or request.url.path.startswith("/api/auth")
        if not bootstrap:
            verify_workspace_header(
                request,
                account.account_id if account is not None else "guest",
            )
        if account is not None:
            return account.workspace_id

        token = request.cookies.get(config.cookie_name)
        session_id: str | None = None
        if token and 20 <= len(token) <= 128:
            token_hash = hashlib.sha256(token.encode("utf-8")).digest()
            async with request.app.state.pool.acquire() as connection:
                session_id = await connection.fetchval(
                    """
                    UPDATE sessions
                    SET expires_at = NOW() + ($2 * INTERVAL '1 second')
                    WHERE token_hash = $1 AND account_id IS NULL AND expires_at > NOW()
                    RETURNING id
                    """,
                    token_hash,
                    config.cookie_max_age_seconds,
                )
        if session_id is None:
            token = secrets.token_urlsafe(32)
            session_id = str(uuid4())
            token_hash = hashlib.sha256(token.encode("utf-8")).digest()
            expires_at = datetime.now(UTC) + timedelta(seconds=config.cookie_max_age_seconds)
            async with request.app.state.pool.acquire() as connection:
                await connection.execute(
                    "INSERT INTO sessions(id, token_hash, expires_at) VALUES ($1, $2, $3)",
                    session_id,
                    token_hash,
                    expires_at,
                )
        response.set_cookie(
            key=config.cookie_name,
            value=token,
            max_age=config.cookie_max_age_seconds,
            path="/",
            httponly=True,
            secure=config.cookie_secure,
            samesite="lax",
        )
        return session_id

    async def _get_conversation(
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

    def _conversation_summary(row: asyncpg.Record) -> dict[str, Any]:
        return {
            "id": row["id"],
            "title": row["title"],
            "updatedAt": _utc_iso(row["updated_at"]),
            "pinned": row["pinned"],
            "archived": row["archived"],
            "projectId": row["project_id"],
            "temporary": row["temporary"],
        }

    def _preference_context(instructions: str) -> str:
        return (
            "My saved response preferences are below. Follow them when relevant:\n"
            f"{instructions}"
        )

    @app.get("/health")
    async def health(request: Request) -> dict[str, str]:
        try:
            async with request.app.state.pool.acquire() as connection:
                await connection.fetchval("SELECT 1")
        except Exception:
            raise HTTPException(status_code=503, detail="Database unavailable.")
        return {"status": "ok", "database": "ok"}

    register_auth_routes(app, config)

    @app.get("/api/session")
    async def get_session(
        session_id: str = Depends(current_session_id),
    ) -> dict[str, Any]:
        gemini = next((t.id for t in config.targets if t.provider == "google_ai_studio"), None)
        router_models = {
            target.id: {"image": target.accepts_images}
            for target in config.targets if target.provider == "openrouter"
        }
        return {
            "mode": config.chat_mode,
            "model": config.primary_model,
            "models": config.model_ids,
            **({"liveVoice": True} if config.voice_target else {}),
            **({"geminiModel": gemini} if gemini else {}),
            **({"openRouter": router_models} if router_models else {}),
        }

    register_account_routes(app, config, current_session_id)

    @app.get("/api/conversations")
    async def list_conversations(
        request: Request,
        q: str | None = Query(default=None, max_length=120),
        archived: bool = Query(default=False),
        session_id: str = Depends(current_session_id),
    ) -> dict[str, Any]:
        search = q.strip() if q and q.strip() else None
        async with request.app.state.pool.acquire() as connection:
            rows = await connection.fetch(
                """
                SELECT c.id, c.title, c.updated_at, c.pinned, c.archived, c.project_id,
                       c.temporary
                FROM conversations c
                WHERE c.session_id = $1
                  AND c.archived = $3
                  AND c.temporary = FALSE
                  AND (
                    $2::text IS NULL
                    OR strpos(lower(c.title), lower($2)) > 0
                    OR EXISTS (
                        SELECT 1 FROM messages m
                        WHERE m.conversation_id = c.id
                          AND strpos(lower(m.content), lower($2)) > 0
                    )
                  )
                ORDER BY c.updated_at DESC, c.id DESC
                LIMIT 100
                """,
                session_id,
                search,
                archived,
            )
        return {"conversations": [_conversation_summary(row) for row in rows]}

    @app.post("/api/conversations")
    async def create_conversation(
        request: Request,
        body: CreateConversationBody | None = None,
        session_id: str = Depends(current_session_id),
    ) -> dict[str, Any]:
        body = body or CreateConversationBody()
        conversation_id = str(uuid4())
        async with request.app.state.pool.acquire() as connection:
            async with connection.transaction():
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
        return _conversation_summary(row)

    @app.get("/api/conversations/{conversation_id}")
    async def get_conversation(
        conversation_id: str,
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> dict[str, Any]:
        async with request.app.state.pool.acquire() as connection:
            conversation = await _get_conversation(connection, conversation_id, session_id)
            if conversation is None:
                raise HTTPException(status_code=404, detail="Conversation not found.")
            messages = await connection.fetch(
                """
                SELECT id, role, content, status, created_at, model, had_image, had_pdf
                FROM messages
                WHERE conversation_id = $1
                ORDER BY sequence
                """,
                conversation_id,
            )
        return {
            **_conversation_summary(conversation),
            "messages": [
                {
                    "id": row["id"],
                    "role": row["role"],
                    "content": row["content"],
                    "status": row["status"],
                    "createdAt": _utc_iso(row["created_at"]),
                    "model": row["model"],
                    **({"hadImage": True} if row["had_image"] else {}),
                    **({"hadPdf": True} if row["had_pdf"] else {}),
                }
                for row in messages
            ],
        }

    @app.patch("/api/conversations/{conversation_id}")
    async def update_conversation(
        conversation_id: str,
        body: UpdateConversationBody,
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> dict[str, Any]:
        async with request.app.state.pool.acquire() as connection:
            async with connection.transaction():
                current = await _get_conversation(
                    connection, conversation_id, session_id, for_update=True
                )
                if current is None:
                    raise HTTPException(status_code=404, detail="Conversation not found.")
                fields = body.model_fields_set
                if current["temporary"] and fields.intersection({"pinned", "archived", "project_id"}):
                    raise HTTPException(status_code=409, detail="Temporary conversations cannot be organized.")
                project_id = body.project_id if "project_id" in fields else current["project_id"]
                if project_id is not None and "project_id" in fields:
                    project = await connection.fetchval(
                        "SELECT id FROM projects WHERE id = $1 AND session_id = $2 FOR KEY SHARE",
                        project_id,
                        session_id,
                    )
                    if project is None:
                        raise HTTPException(status_code=404, detail="Project not found.")
                archived_value = body.archived if "archived" in fields else current["archived"]
                pinned_value = False if archived_value else (
                    body.pinned if "pinned" in fields else current["pinned"]
                )
                row = await connection.fetchrow(
                    """
                    UPDATE conversations
                    SET title = $3, pinned = $4, archived = $5, project_id = $6,
                        updated_at = NOW()
                    WHERE id = $1 AND session_id = $2
                    RETURNING id, title, updated_at, pinned, archived, project_id, temporary
                    """,
                    conversation_id,
                    session_id,
                    body.title if "title" in fields else current["title"],
                    pinned_value,
                    archived_value,
                    project_id,
                )
        if row is None:
            raise HTTPException(status_code=404, detail="Conversation not found.")
        return _conversation_summary(row)

    @app.delete("/api/conversations/{conversation_id}", status_code=204)
    async def delete_conversation(
        conversation_id: str,
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> Response:
        async with request.app.state.pool.acquire() as connection:
            deleted = await connection.fetchval(
                """
                DELETE FROM conversations
                WHERE id = $1 AND session_id = $2
                  AND (temporary = FALSE OR temporary_expires_at > NOW())
                RETURNING id
                """,
                conversation_id,
                session_id,
            )
        if deleted is None:
            raise HTTPException(status_code=404, detail="Conversation not found.")
        active = request.app.state.active_turns.get(conversation_id)
        if active is not None and active.task is not None and not active.task.done():
            active.stop_reason = "interrupted"
            active.task.cancel()
        return Response(status_code=204)

    @app.post("/api/conversations/{conversation_id}/turns")
    async def create_turn(
        conversation_id: str,
        body: TurnBody,
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> Response:
        content = body.content
        if content is not None and len(content) > config.max_input_chars:
            raise HTTPException(status_code=413, detail="Message is too long.")

        requested_model = body.model or config.primary_model
        if requested_model not in config.model_ids:
            raise HTTPException(status_code=422, detail="That model is not available.")
        requested_target = config.target_for(requested_model)
        uses_gemini = requested_target and requested_target.provider == "google_ai_studio"
        if body.pdf and not uses_gemini:
            raise HTTPException(status_code=422, detail="Choose Gemini to send a PDF.")
        if uses_gemini and not body.gemini_consent:
            raise HTTPException(status_code=403, detail="Review the Google data notice before sending.")
        if body.image and not (requested_target and requested_target.accepts_images):
            raise HTTPException(status_code=422, detail="Choose an image-capable model or remove the image.")
        ip_key = _client_ip_key(request, config)
        body_hash = _request_hash(body, requested_model)
        client_turn_id = str(body.client_turn_id)
        new_turn_id = str(uuid4())
        new_user_message_id = str(uuid4())
        assistant_message_id = str(uuid4())
        duplicate: dict[str, str] | None = None
        failure: ApiError | None = None
        serving_target: ModelTarget | None = None
        slot_target: ModelTarget | None = None
        active_history: list[tuple[str, str]] = []
        preference_context: str | None = None
        user_message_id = new_user_message_id
        regenerate_target: asyncpg.Record | None = None

        try:
            async with request.app.state.pool.acquire() as connection:
                async with connection.transaction():
                    session = await connection.fetchrow(
                        "SELECT id, custom_instructions FROM sessions WHERE id = $1 FOR UPDATE",
                        session_id,
                    )
                    if session is None:
                        raise HTTPException(status_code=404, detail="Session not found.")
                    conversation = await _get_conversation(
                        connection, conversation_id, session_id, for_update=True
                    )
                    if conversation is None:
                        raise HTTPException(status_code=404, detail="Conversation not found.")
                    if (
                        config.chat_mode == "live"
                        and requested_target is not None
                        and not conversation["temporary"]
                        and session["custom_instructions"]
                    ):
                        preference_context = _preference_context(session["custom_instructions"])
                    preference_units = (
                        _text_budget_size(preference_context, config)
                        if preference_context is not None
                        else 0
                    )

                    prior = await connection.fetchrow(
                        """
                        SELECT t.request_hash, m.id, m.status
                        FROM chat_turns t
                        JOIN messages m ON m.id = t.assistant_message_id
                        WHERE t.conversation_id = $1 AND t.client_turn_id = $2
                        """,
                        conversation_id,
                        client_turn_id,
                    )
                    if prior is not None:
                        if prior["request_hash"] != body_hash:
                            raise HTTPException(
                                status_code=409,
                                detail="clientTurnId was already used with a different request.",
                            )
                        duplicate = {"messageId": prior["id"], "status": prior["status"]}
                    else:
                        message_units = (
                            _text_budget_size(content, config)
                            if content is not None and not body.regenerate
                            else 0
                        )
                        if message_units + preference_units > config.max_context_budget:
                            if preference_context is not None:
                                raise HTTPException(
                                    status_code=413,
                                    detail="Message and custom instructions exceed the model context limit. Shorten the message or custom instructions.",
                                )
                            raise HTTPException(
                                status_code=413,
                                detail="Message exceeds the model context limit.",
                            )
                        active_message_id = await connection.fetchval(
                            """
                            SELECT id FROM messages
                            WHERE conversation_id = $1 AND role = 'assistant' AND status = 'streaming'
                            LIMIT 1
                            """,
                            conversation_id,
                        )
                        if active_message_id is not None:
                            raise HTTPException(
                                status_code=409, detail="A response is already in progress."
                            )

                        counts = await connection.fetchrow(
                            """
                            UPDATE sessions
                            SET minute_count = CASE
                                    WHEN rate_minute < date_trunc('minute', NOW()) THEN 1
                                    ELSE minute_count + 1
                                END,
                                rate_minute = date_trunc('minute', NOW()),
                                day_count = CASE
                                    WHEN rate_day < (NOW() AT TIME ZONE 'UTC')::date THEN 1
                                    ELSE day_count + 1
                                END,
                                rate_day = (NOW() AT TIME ZONE 'UTC')::date
                            WHERE id = $1
                            RETURNING minute_count, day_count
                            """,
                            session_id,
                        )
                        if counts["minute_count"] > config.session_requests_per_minute:
                            failure = ApiError(
                                429,
                                "This session is sending requests too quickly. Wait a moment and try again.",
                                scope="global",
                                retry_after_seconds=RETRY_MINUTE_SECONDS,
                                model=requested_model,
                            )
                        elif counts["day_count"] > config.session_requests_per_day:
                            failure = ApiError(
                                429,
                                "This session has reached its daily request limit.",
                                scope="global",
                                retry_after_seconds=_next_utc_midnight_seconds(),
                                model=requested_model,
                            )

                        if failure is None:
                            try:
                                async with connection.transaction():
                                    current_content: str | None
                                    if body.regenerate:
                                        regenerate_target = await connection.fetchrow(
                                            """
                                            SELECT m.id AS message_id, m.turn_id, m.status, m.content,
                                                   t.user_message_id, um.content AS current_user_content, um.had_image, um.had_pdf
                                            FROM messages m
                                            JOIN chat_turns t ON t.id = m.turn_id
                                            JOIN messages um ON um.id = t.user_message_id
                                            WHERE m.conversation_id = $1 AND m.role = 'assistant'
                                            ORDER BY m.sequence DESC
                                            LIMIT 1
                                            """,
                                            conversation_id,
                                        )
                                        latest = await connection.fetchrow(
                                            "SELECT role FROM messages WHERE conversation_id = $1 ORDER BY sequence DESC LIMIT 1",
                                            conversation_id,
                                        )
                                        if (
                                            regenerate_target is None
                                            or latest is None
                                            or latest["role"] != "assistant"
                                            or regenerate_target["status"] == "streaming"
                                        ):
                                            raise HTTPException(
                                                status_code=409,
                                                detail="Only the latest assistant response can be regenerated.",
                                            )
                                        if regenerate_target["had_image"] or regenerate_target["had_pdf"]:
                                            raise HTTPException(
                                                status_code=409, detail="Reattach the file in a new message."
                                            )
                                        assistant_message_id = regenerate_target["message_id"]
                                        user_message_id = regenerate_target["user_message_id"]
                                        current_content = None
                                        regeneration_prompt_units = _text_budget_size(
                                            regenerate_target["current_user_content"], config
                                        )
                                        if regeneration_prompt_units + preference_units > config.max_context_budget:
                                            raise HTTPException(
                                                status_code=413,
                                                detail="The current message and custom instructions exceed the model context limit. Shorten the custom instructions before regenerating.",
                                            )
                                        active_history = await _build_history(
                                            connection,
                                            conversation_id,
                                            config,
                                            reserve_units=preference_units,
                                            exclude_message_id=assistant_message_id,
                                        )
                                    else:
                                        current_content = content
                                        message_count = await connection.fetchval(
                                            "SELECT COUNT(*) FROM messages WHERE conversation_id = $1",
                                            conversation_id,
                                        )
                                        if message_count >= 200:
                                            raise HTTPException(
                                                status_code=409,
                                                detail="This conversation has reached its message limit.",
                                            )
                                        active_history = await _build_history(
                                            connection,
                                            conversation_id,
                                            config,
                                            reserve_units=message_units + preference_units,
                                        )
                                        active_history = _history_with_current(
                                            active_history, current_content
                                        )

                                    if preference_context is not None:
                                        active_history.insert(0, ("user", preference_context))

                                    if requested_target is not None:
                                        estimate = _local_token_estimate(
                                            active_history, config, requested_target
                                        ) + (8192 if body.pdf else 1024 if body.image else 0)
                                        if not await _try_acquire_slot(request.app, requested_target):
                                            failure = ApiError(
                                                503,
                                                f"{requested_model} is at its active request limit. Switch models or retry shortly.",
                                                scope="model",
                                                retry_after_seconds=15,
                                                model=requested_model,
                                            )
                                        else:
                                            slot_target = requested_target
                                            try:
                                                async with connection.transaction():
                                                    await _reserve_live_usage(
                                                        connection,
                                                        config,
                                                        session_id,
                                                        ip_key,
                                                        requested_target,
                                                        estimate,
                                                    )
                                            except ApiError as error:
                                                _release_slot(request.app, requested_target)
                                                slot_target = None
                                                failure = error
                                            else:
                                                serving_target = requested_target

                                    if failure is None:
                                        if body.regenerate:
                                            if regenerate_target["content"]:
                                                await connection.execute(
                                                    """
                                                    INSERT INTO message_revisions
                                                        (id, message_id, source_turn_id, content, status)
                                                    VALUES ($1, $2, $3, $4, $5)
                                                    """,
                                                    str(uuid4()),
                                                    assistant_message_id,
                                                    regenerate_target["turn_id"],
                                                    regenerate_target["content"],
                                                    regenerate_target["status"],
                                                )
                                            await connection.execute(
                                                """
                                                INSERT INTO chat_turns
                                                    (id, conversation_id, client_turn_id, request_hash,
                                                     user_message_id, assistant_message_id, requested_model,
                                                     is_regeneration)
                                                VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
                                                """,
                                                new_turn_id,
                                                conversation_id,
                                                client_turn_id,
                                                body_hash,
                                                user_message_id,
                                                assistant_message_id,
                                                requested_model,
                                            )
                                            await connection.execute(
                                                """
                                                UPDATE messages
                                                SET turn_id = $2, content = '', status = 'streaming',
                                                    model = $3, updated_at = NOW()
                                                WHERE id = $1
                                                """,
                                                assistant_message_id,
                                                new_turn_id,
                                                serving_target.id if serving_target else "GPT Demo",
                                            )
                                        else:
                                            await connection.execute(
                                                """
                                                INSERT INTO chat_turns
                                                    (id, conversation_id, client_turn_id, request_hash,
                                                     user_message_id, assistant_message_id, requested_model,
                                                     is_regeneration)
                                                VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE)
                                                """,
                                                new_turn_id,
                                                conversation_id,
                                                client_turn_id,
                                                body_hash,
                                                user_message_id,
                                                assistant_message_id,
                                                requested_model,
                                            )
                                            await connection.execute(
                                                """
                                                INSERT INTO messages
                                                    (id, conversation_id, turn_id, role, content, status, had_image, had_pdf)
                                                VALUES ($1, $2, $3, 'user', $4, 'completed', $5, $6)
                                                """,
                                                user_message_id,
                                                conversation_id,
                                                new_turn_id,
                                                content,
                                                body.image is not None,
                                                body.pdf is not None,
                                            )
                                            await connection.execute(
                                                """
                                                INSERT INTO messages
                                                    (id, conversation_id, turn_id, role, content, status, model)
                                                VALUES ($1, $2, $3, 'assistant', '', 'streaming', $4)
                                                """,
                                                assistant_message_id,
                                                conversation_id,
                                                new_turn_id,
                                                serving_target.id if serving_target else "GPT Demo",
                                            )
                                            prior_user_count = await connection.fetchval(
                                                """
                                                SELECT COUNT(*) FROM messages
                                                WHERE conversation_id = $1 AND role = 'user' AND id <> $2
                                                """,
                                                conversation_id,
                                                user_message_id,
                                            )
                                            if prior_user_count == 0 and not conversation["temporary"]:
                                                await connection.execute(
                                                    "UPDATE conversations SET title = $2 WHERE id = $1",
                                                    conversation_id,
                                                    _request_title(content or ""),
                                                )
                                        await connection.execute(
                                            "UPDATE conversations SET updated_at = NOW() WHERE id = $1",
                                            conversation_id,
                                        )
                            except ApiError as error:
                                failure = error
                                if slot_target is not None:
                                    _release_slot(request.app, slot_target)
                                    slot_target = None
        except Exception:
            if slot_target is not None:
                _release_slot(request.app, slot_target)
                slot_target = None
            raise

        if duplicate is not None:
            return JSONResponse(status_code=200, content=duplicate)
        if failure is not None:
            if slot_target is not None:
                _release_slot(request.app, slot_target)
                slot_target = None
            raise failure

        active = ActiveTurn(
            conversation_id=conversation_id,
            message_id=assistant_message_id,
            session_id=session_id,
            ip_key=ip_key,
            requested_model=requested_model,
            target=serving_target,
            history=active_history,
            image=body.image,
            pdf=body.pdf,
            provider=request.app.state.provider,
            # Provider output is capped by max_output_tokens, bounding this stream buffer.
            queue=asyncio.Queue(),
            slot_target=slot_target,
        )
        slot_target = None
        request.app.state.active_turns[conversation_id] = active
        active.task = asyncio.create_task(_run_generation(request.app, active))
        return StreamingResponse(
            _turn_stream(request, active),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache, no-transform",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/api/conversations/{conversation_id}/stop", status_code=204)
    async def stop_generation(
        conversation_id: str,
        request: Request,
        session_id: str = Depends(current_session_id),
    ) -> Response:
        async with request.app.state.pool.acquire() as connection:
            conversation = await _get_conversation(connection, conversation_id, session_id)
            if conversation is None:
                raise HTTPException(status_code=404, detail="Conversation not found.")
            message_id = await connection.fetchval(
                """
                SELECT id FROM messages
                WHERE conversation_id = $1 AND role = 'assistant' AND status = 'streaming'
                LIMIT 1
                """,
                conversation_id,
            )
        active = request.app.state.active_turns.get(conversation_id)
        if message_id:
            matching_active = (
                active is not None and active.message_id == message_id and active.task is not None
            )
            if matching_active:
                active.stop_reason = "stopped"
            async with request.app.state.pool.acquire() as connection:
                async with connection.transaction():
                    stopped_id = await connection.fetchval(
                        """
                        UPDATE messages SET status = 'stopped', updated_at = NOW()
                        WHERE id = $1 AND status = 'streaming'
                        RETURNING id
                        """,
                        message_id,
                    )
                    if stopped_id:
                        await connection.execute(
                            "UPDATE conversations SET updated_at = NOW() WHERE id = $1",
                            conversation_id,
                        )
            if stopped_id and matching_active:
                if not active.task.done() and not active.task.cancelling():
                    active.task.cancel()
                await asyncio.gather(active.task, return_exceptions=True)
        return Response(status_code=204)
