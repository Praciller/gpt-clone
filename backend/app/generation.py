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
    image: str | None = None
    pdf: str | None = None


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
) -> bool:
    async with app.state.pool.acquire() as connection:
        updated = await connection.fetchval(
            """
            UPDATE messages
            SET content = $2, status = $3, updated_at = NOW()
            WHERE id = $1
              AND (status = 'streaming' OR ($3 = 'stopped' AND status = 'stopped'))
            RETURNING id
            """,
            active.message_id,
            content,
            status,
        )
        if updated is None:
            return False
        await connection.execute(
            "UPDATE conversations SET updated_at = NOW() WHERE id = $1",
            active.conversation_id,
        )
        return True


def failed_event(error: ApiError) -> dict[str, Any]:
    event: dict[str, Any] = {"type": "failed", "detail": error.detail}
    if error.scope is not None:
        event["scope"] = error.scope
    if error.retry_after_seconds is not None:
        event["retryAfterSeconds"] = error.retry_after_seconds
    if error.model is not None:
        event["model"] = error.model
    return event


def _fallback_failure(active: ActiveTurn) -> dict[str, Any]:
    model = active.target.id if active.target else "GPT Demo"
    return {
        "type": "failed",
        "detail": "The response could not be completed. Try again shortly.",
        "scope": "global",
        "retryAfterSeconds": 30,
        "model": model,
    }


def _enqueue_terminal(active: ActiveTurn, event: dict[str, Any]) -> None:
    active.queue.put_nowait(event)


async def run_generation(app: FastAPI, active: ActiveTurn) -> None:
    content = ""
    terminal_event = _fallback_failure(active)
    target = active.target
    try:
        if target is None:
            async for delta in active.provider.stream(active.history):
                content += delta
                await active.queue.put({"type": "delta", "text": delta, "model": "GPT Demo"})
                if len(content) % 96 < len(delta):
                    await persist_message(app, active, content, "streaming")
        else:
            async for delta in active.provider.stream(
                target, active.history, target.output_limit(app.state.settings.max_output_tokens),
                **({"image": active.image} if active.image else {}),
                **({"pdf": active.pdf} if active.pdf else {}),
            ):
                content += delta
                await active.queue.put({"type": "delta", "text": delta, "model": target.id})
                if len(content) % 96 < len(delta):
                    await persist_message(app, active, content, "streaming")
            if not content:
                raise ProviderError(target.id)

        if active.stop_reason:
            raise asyncio.CancelledError
        if not await persist_message(app, active, content, "completed"):
            if active.stop_reason is None:
                active.stop_reason = "interrupted"
            raise asyncio.CancelledError
        terminal_event = {"type": "completed", "model": target.id if target else "GPT Demo"}
    except asyncio.CancelledError:
        final_status = active.stop_reason or "interrupted"
        if final_status not in {"stopped", "interrupted"}:
            final_status = "interrupted"
        terminal_event = (
            {"type": "stopped", "model": target.id if target else "GPT Demo"}
            if final_status == "stopped"
            else {
                "type": "failed",
                "detail": "The response was interrupted. You can try again.",
                "scope": "model",
                "retryAfterSeconds": 0,
                "model": target.id if target else "GPT Demo",
            }
        )
        await persist_message(app, active, content, final_status)
    except ApiError as error:
        terminal_event = failed_event(error)
        await persist_message(app, active, content, "failed")
    except ProviderError as provider_error:
        target_name = target.id if target else "GPT Demo"
        terminal_event = failed_event(
            ApiError(
                503,
                (f"{target_name} reached its upstream limit. Switch models or retry later."
                 if provider_error.limited else
                 f"{target_name} is temporarily unavailable. Switch models or retry shortly."),
                scope="model",
                retry_after_seconds=provider_error.retry_after_seconds,
                model=target_name,
            )
        )
        await persist_message(app, active, content, "failed")
    except Exception:
        logger.error("Generation failed for message %s", active.message_id)
        target_name = target.id if target else "GPT Demo"
        terminal_event = failed_event(
            ApiError(
                503,
                "The response could not be completed. Try again shortly.",
                scope="global",
                retry_after_seconds=30,
                model=target_name,
            )
        )
        await persist_message(app, active, content, "failed")
    finally:
        try:
            if active.slot_target is not None:
                release_slot(app, active.slot_target)
                active.slot_target = None
        except Exception:
            logger.error("Could not release generation slot for message %s", active.message_id)
        finally:
            if app.state.active_turns.get(active.conversation_id) is active:
                app.state.active_turns.pop(active.conversation_id, None)
            _enqueue_terminal(active, terminal_event)


def turn_stream(request: Request, active: ActiveTurn) -> AsyncIterator[str]:
    async def generate() -> AsyncIterator[str]:
        terminal = False
        accepted_model = active.target.id if active.target else "GPT Demo"
        accepted = {"type": "accepted", "messageId": active.message_id, "model": accepted_model}
        try:
            yield f"data: {json.dumps(accepted, ensure_ascii=False)}\n\n"
            while True:
                if await request.is_disconnected():
                    if active.stop_reason is None:
                        active.stop_reason = "interrupted"
                    break
                try:
                    event = await asyncio.wait_for(active.queue.get(), timeout=1)
                except TimeoutError:
                    continue
                terminal = event.get("type") in {"completed", "stopped", "failed"}
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                if terminal:
                    break
        finally:
            task = active.task
            if task is not None:
                if not terminal and not task.done():
                    if active.stop_reason is None:
                        active.stop_reason = "interrupted"
                    if not task.cancelling():
                        task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    return generate()
