from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.config import Settings
from app.database import create_pool, purge_expired_data, run_migrations
from app.errors import ApiError
from app.providers import DemoProvider, LiveProvider, create_provider
from app.routes import register_routes
from app.utils import normalize_origin
from app.voice import voice_call

logger = logging.getLogger("luma.api")
MIGRATIONS = Path(__file__).resolve().parent.parent / "migrations"


def create_app(
    settings: Settings | None = None,
    *,
    provider_factory: Callable[[Settings], DemoProvider | LiveProvider] = create_provider,
    migration_dir: Path = MIGRATIONS,
) -> FastAPI:
    config = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        pool = await create_pool(config)
        app.state.pool = pool
        cleanup_task: asyncio.Task[None] | None = None
        try:
            await run_migrations(pool, migration_dir)
            async with pool.acquire() as connection:
                await connection.execute(
                    """
                    UPDATE messages
                    SET status = 'interrupted', updated_at = NOW()
                    WHERE role = 'assistant' AND status = 'streaming'
                    """
                )
            app.state.settings = config
            app.state.provider = provider_factory(config)
            app.state.active_turns = {}
            app.state.voice_calls = set()
            app.state.argon2_semaphore = asyncio.Semaphore(2)
            app.state.model_semaphores = {
                target.id: asyncio.Semaphore(
                    config.local_max_active_per_model if target.provider == "local" else 4
                )
                for target in config.targets
            }
            app.state.local_total_semaphore = asyncio.Semaphore(config.local_max_active_total)

            async def prune_expired_rows() -> None:
                while True:
                    await asyncio.sleep(3_600)
                    try:
                        async with pool.acquire() as connection:
                            await purge_expired_data(connection)
                    except Exception:
                        logger.error("Periodic data cleanup failed")

            cleanup_task = asyncio.create_task(prune_expired_rows())
            yield
        finally:
            if cleanup_task is not None:
                cleanup_task.cancel()
                await asyncio.gather(cleanup_task, return_exceptions=True)

            active_turns = list(getattr(app.state, "active_turns", {}).values())
            for active in active_turns:
                active.stop_reason = "interrupted"
                if active.task and not active.task.done():
                    active.task.cancel()
            if active_turns:
                await asyncio.gather(
                    *(active.task for active in active_turns if active.task is not None),
                    return_exceptions=True,
                )

            provider = getattr(app.state, "provider", None)
            if isinstance(provider, LiveProvider):
                await provider.close()
            await pool.close()

    app = FastAPI(title="GPT Chat API", version="0.1.0", lifespan=lifespan)
    app.state.settings = config

    @app.middleware("http")
    async def same_origin_guard(request: Request, call_next: Callable[..., Any]):
        if request.url.path.startswith("/api/") and request.method in {"POST", "PATCH", "DELETE"}:
            origin = request.headers.get("origin")
            if origin:
                scheme = request.headers.get("x-forwarded-proto", request.url.scheme)
                scheme = scheme.split(",", 1)[0].strip()
                host = request.headers.get("host", request.url.netloc)
                expected = normalize_origin(config.app_origin or f"{scheme}://{host}")
                if normalize_origin(origin) is None or normalize_origin(origin) != expected:
                    return JSONResponse(
                        status_code=403, content={"detail": "Cross-origin request blocked."}
                    )
            elif request.headers.get("sec-fetch-site", "").lower() in {"cross-site", "same-site"}:
                return JSONResponse(
                    status_code=403, content={"detail": "Cross-origin request blocked."}
                )
        response = await call_next(request)
        if request.url.path.startswith("/api/"):
            is_event_stream = response.headers.get("content-type", "").lower().startswith(
                "text/event-stream"
            )
            cache_control = "no-store, no-transform" if is_event_stream else "no-store"
            response.headers["Cache-Control"] = cache_control
        return response

    @app.exception_handler(ApiError)
    async def api_error_handler(_: Request, error: ApiError) -> JSONResponse:
        headers: dict[str, str] = {}
        if error.retry_after_seconds is not None:
            headers["Retry-After"] = str(error.retry_after_seconds)
        return JSONResponse(
            status_code=error.status_code,
            content=error.payload(),
            headers=headers,
        )

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(_: Request, __: RequestValidationError) -> JSONResponse:
        return JSONResponse(status_code=422, content={"detail": "Request data was invalid."})

    @app.exception_handler(StarletteHTTPException)
    async def http_error_handler(_: Request, error: StarletteHTTPException) -> JSONResponse:
        detail = error.detail if isinstance(error.detail, str) else "Request failed."
        return JSONResponse(
            status_code=error.status_code,
            content={"detail": detail},
            headers=error.headers,
        )

    @app.exception_handler(Exception)
    async def internal_error_handler(_: Request, __: Exception) -> JSONResponse:
        return JSONResponse(status_code=500, content={"detail": "Internal server error."})

    register_routes(app, config)
    app.add_api_websocket_route("/api/voice", voice_call)
    return app


app = create_app()
