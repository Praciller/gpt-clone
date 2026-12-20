from __future__ import annotations

import asyncio
import math
from datetime import UTC, datetime, timedelta

import asyncpg
from fastapi import FastAPI

from app.config import ModelTarget, Settings
from app.errors import ApiError

RETRY_MINUTE_SECONDS = 60


def next_utc_midnight_seconds() -> int:
    now = datetime.now(UTC)
    midnight = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    return max(1, math.ceil((midnight - now).total_seconds()))


def local_token_estimate(
    history: list[tuple[str, str]], settings: Settings, target: ModelTarget | None
) -> int:
    text_size = sum(
        len(content.encode("utf-8")) if target and target.provider == "local" else len(content)
        for _, content in history
    )
    prompt_tokens = text_size if target and target.provider == "local" else math.ceil(text_size / 4)
    output_limit = target.output_limit(settings.max_output_tokens) if target else settings.max_output_tokens
    return prompt_tokens + output_limit + 128


def quota_error(scope: str, model: str, *, retry_after: int) -> ApiError:
    if scope == "global":
        detail = "The shared live usage limit has been reached. Try again after the reset."
        return ApiError(
            429,
            detail,
            scope="global",
            retry_after_seconds=retry_after,
            model=model,
        )
    if scope == "ip":
        detail = "The shared network usage limit has been reached. Try again after the reset."
        return ApiError(
            429,
            detail,
            scope="global",
            retry_after_seconds=retry_after,
            model=model,
        )
    detail = f"The daily limit for {model} has been reached. Switch models or try again after the reset."
    return ApiError(
        429,
        detail,
        scope="model",
        retry_after_seconds=retry_after,
        model=model,
    )


async def reserve_live_usage(
    connection: asyncpg.Connection,
    settings: Settings,
    session_id: str,
    ip_key: str,
    target: ModelTarget,
    estimated_tokens: int,
) -> None:
    retry_after = next_utc_midnight_seconds()
    scopes = [
        ("global", "all", settings.global_live_requests_per_day, settings.global_live_tokens_per_day),
        ("model", target.id, settings.model_live_requests_per_day, settings.model_live_tokens_per_day),
        (
            "session_model",
            f"{session_id}:{target.id}",
            settings.session_live_requests_per_model_per_day,
            settings.session_live_tokens_per_model_per_day,
        ),
        ("ip", ip_key, settings.ip_live_requests_per_day, settings.ip_live_tokens_per_day),
    ]
    for scope, key, request_cap, token_cap in scopes:
        if estimated_tokens > token_cap:
            raise quota_error(scope, target.id, retry_after=retry_after)
        row = await connection.fetchrow(
            """
            INSERT INTO daily_live_usage
                (usage_day, scope, scope_key, request_count, reserved_tokens)
            VALUES ((NOW() AT TIME ZONE 'UTC')::date, $1, $2, 1, $3)
            ON CONFLICT (usage_day, scope, scope_key)
            DO UPDATE SET
                request_count = daily_live_usage.request_count + 1,
                reserved_tokens = daily_live_usage.reserved_tokens + EXCLUDED.reserved_tokens,
                updated_at = NOW()
            WHERE daily_live_usage.request_count + 1 <= $4
              AND daily_live_usage.reserved_tokens + EXCLUDED.reserved_tokens <= $5
            RETURNING request_count
            """,
            scope,
            key,
            estimated_tokens,
            request_cap,
            token_cap,
        )
        if row is None:
            raise quota_error(scope, target.id, retry_after=retry_after)


async def try_acquire_slot(app: FastAPI, target: ModelTarget) -> bool:
    model_semaphore: asyncio.Semaphore = app.state.model_semaphores[target.id]
    total_semaphore: asyncio.Semaphore | None = None
    if target.provider == "local":
        total_semaphore = app.state.local_total_semaphore
    if model_semaphore.locked() or (total_semaphore and total_semaphore.locked()):
        return False
    await model_semaphore.acquire()
    if total_semaphore is not None:
        await total_semaphore.acquire()
    return True


def release_slot(app: FastAPI, target: ModelTarget) -> None:
    app.state.model_semaphores[target.id].release()
    if target.provider == "local":
        app.state.local_total_semaphore.release()
