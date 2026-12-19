from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any

import asyncpg
from fastapi import FastAPI, Request

from app.config import ModelTarget, Settings
from app.errors import ApiError
from app.providers import DemoProvider, LiveProvider, ProviderError
from app.quotas import release_slot
from app.utils import tail_within_budget, text_budget_size

logger = logging.getLogger("luma.generation")


@dataclass(slots=True)
class ActiveTurn:
    conversation_id: str
    message_id: str
    session_id: str
    ip_key: str
    requested_model: str
    target: ModelTarget | None
    history: list[tuple[str, str]]
    provider: DemoProvider | LiveProvider
    queue: asyncio.Queue[dict[str, Any]]
    task: asyncio.Task[None] | None = None
    stop_reason: str | None = None
    slot_target: ModelTarget | None = None


async def build_history(
    connection: asyncpg.Connection,
    conversation_id: str,
    settings: Settings,
    *,
    reserve_units: int = 0,
    exclude_message_id: str | None = None,
) -> list[tuple[str, str]]:
    rows = await connection.fetch(
        """
        SELECT role, content
        FROM messages
        WHERE conversation_id = $1 AND status = 'completed'
          AND ($2::text IS NULL OR id <> $2)
        ORDER BY sequence DESC
        LIMIT 100
        """,
        conversation_id,
        exclude_message_id,
    )
    recent: list[tuple[str, str]] = []
    budget_used = 0
    history_limit = max(0, settings.max_context_budget - reserve_units)
    for row in rows:
        text = row["content"]
        if not text:
            continue
        size = text_budget_size(text, settings)
        if budget_used + size > history_limit:
            remaining = history_limit - budget_used
            if remaining <= 0:
                break
            text = tail_within_budget(text, remaining, settings)
        recent.append((row["role"], text))
        budget_used += text_budget_size(text, settings)
        if budget_used >= history_limit:
            break
    recent.reverse()
    return recent


def history_with_current(
    history: list[tuple[str, str]], current_content: str | None
) -> list[tuple[str, str]]:
    if current_content is None:
        return history
    return [*history, ("user", current_content)]


async def persist_message(
    app: FastAPI,
    active: ActiveTurn,
    content: str,
    status: str,
) -> None:
    async with app.state.pool.acquire() as connection:
        await connection.execute(
            """
            UPDATE messages
            SET content = $2, status = $3, updated_at = NOW()
            WHERE id = $1 AND status = 'streaming'
            """,
            active.message_id,
            content,
            status,
        )
        await connection.execute(
            "UPDATE conversations SET updated_at = NOW() WHERE id = $1",
            active.conversation_id,
        )


def failed_event(error: ApiError) -> dict[str, Any]:
    event: dict[str, Any] = {"type": "failed", "detail": error.detail}
    if error.scope is not None:
        event["scope"] = error.scope
    if error.retry_after_seconds is not None:
        event["retryAfterSeconds"] = error.retry_after_seconds
    if error.model is not None:
        event["model"] = error.model
    return event


async def run_generation(app: FastAPI, active: ActiveTurn) -> None:
    content = ""
    terminal_event: dict[str, Any]
    target = active.target
    try:
        if target is None:
            async for delta in active.provider.stream(active.history):
                content += delta
                await active.queue.put({"type": "delta", "text": delta, "model": "Luma Demo"})
                if len(content) % 96 < len(delta):
                    await persist_message(app, active, content, "streaming")
        else:
            async for delta in active.provider.stream(
                target, active.history, app.state.settings.max_output_tokens
            ):
                content += delta
                await active.queue.put({"type": "delta", "text": delta, "model": target.id})
                if len(content) % 96 < len(delta):
                    await persist_message(app, active, content, "streaming")
            if not content:
                raise ProviderError(target.id)

        if active.stop_reason:
            raise asyncio.CancelledError
        await persist_message(app, active, content, "completed")
        terminal_event = {"type": "completed", "model": target.id if target else "Luma Demo"}
    except asyncio.CancelledError:
        final_status = active.stop_reason or "interrupted"
        if final_status not in {"stopped", "interrupted"}:
            final_status = "interrupted"
        await persist_message(app, active, content, final_status)
        terminal_event = (
            {"type": "stopped", "model": target.id if target else "Luma Demo"}
            if final_status == "stopped"
            else {
                "type": "failed",
                "detail": "The response was interrupted. You can try again.",
                "scope": "model",
                "retryAfterSeconds": 0,
                "model": target.id if target else "Luma Demo",
            }
        )
    except ApiError as error:
        await persist_message(app, active, content, "failed")
        terminal_event = failed_event(error)
    except ProviderError as provider_error:
        await persist_message(app, active, content, "failed")
        target_name = target.id if target else "Luma Demo"
        terminal_event = failed_event(
            ApiError(
                503,
                f"{target_name} is temporarily unavailable. Switch models or retry shortly.",
                scope="model",
                retry_after_seconds=provider_error.retry_after_seconds,
                model=target_name,
            )
        )
    except Exception:
        logger.error("Generation failed for message %s", active.message_id)
        await persist_message(app, active, content, "failed")
        target_name = target.id if target else "Luma Demo"
        terminal_event = failed_event(
            ApiError(
                503,
                f"{target_name} is temporarily unavailable. Switch models or retry shortly.",
                scope="model",
                retry_after_seconds=30,
                model=target_name,
            )
        )
    finally:
        if active.slot_target is not None:
            release_slot(app, active.slot_target)
            active.slot_target = None
        app.state.active_turns.pop(active.conversation_id, None)

    await active.queue.put(terminal_event)


def turn_stream(request: Request, active: ActiveTurn) -> AsyncIterator[str]:
    async def generate() -> AsyncIterator[str]:
        terminal = False
        accepted_model = active.target.id if active.target else "Luma Demo"
        accepted = {"type": "accepted", "messageId": active.message_id, "model": accepted_model}
        yield f"data: {json.dumps(accepted, ensure_ascii=False)}\n\n"
        try:
            while True:
                if await request.is_disconnected():
                    active.stop_reason = "interrupted"
                    if active.task and not active.task.done():
                        active.task.cancel()
                    break
                try:
                    event = await asyncio.wait_for(active.queue.get(), timeout=1)
                except TimeoutError:
                    continue
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                if event.get("type") in {"completed", "stopped", "failed"}:
                    terminal = True
                    break
        finally:
            if not terminal and active.task and not active.task.done():
                if active.stop_reason is None:
                    active.stop_reason = "interrupted"
                active.task.cancel()
                await asyncio.gather(active.task, return_exceptions=True)

    return generate()
