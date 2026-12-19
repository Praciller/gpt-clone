from __future__ import annotations

import asyncio
import hashlib
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from urllib.parse import urlsplit
from uuid import uuid4

import asyncpg
import pytest
from fastapi.testclient import TestClient

from app.config import ModelTarget, Settings
from app.generation import ActiveTurn, turn_stream
from app.main import create_app


@pytest.fixture
def settings(monkeypatch: pytest.MonkeyPatch) -> Settings:
    test_database_url = (os.getenv("TEST_DATABASE_URL") or "").strip()
    if not test_database_url:
        pytest.fail("TEST_DATABASE_URL must point to an isolated PostgreSQL test database.")
    monkeypatch.setenv("CHAT_MODE", "demo")
    base = Settings.from_env()
    test_target = urlsplit(test_database_url)
    runtime_target = urlsplit(base.database_url)
    if test_target.scheme not in {"postgres", "postgresql"} or not test_target.hostname or not test_target.path:
        pytest.fail("TEST_DATABASE_URL must be a PostgreSQL URL naming a database.")
    test_scheme = "postgresql" if test_target.scheme == "postgres" else test_target.scheme
    runtime_scheme = "postgresql" if runtime_target.scheme == "postgres" else runtime_target.scheme
    if (
        test_scheme,
        test_target.hostname,
        test_target.port or 5432,
        test_target.path.rstrip("/"),
    ) == (
        runtime_scheme,
        runtime_target.hostname,
        runtime_target.port or 5432,
        runtime_target.path.rstrip("/"),
    ):
        pytest.fail("TEST_DATABASE_URL must not point to the configured runtime database.")
    return replace(
        base,
        database_url=test_database_url,
        chat_mode="demo",
        cookie_secure=False,
        app_origin=None,
        session_requests_per_minute=12,
        session_requests_per_day=120,
    )


@pytest.fixture
def client(settings: Settings):
    app = create_app(settings)
    with TestClient(app) as test_client:
        yield test_client


def _events(response) -> list[dict[str, object]]:
    return [
        json.loads(line[6:])
        for line in response.iter_lines()
        if line.startswith("data: ")
    ]


def _post_turn(client: TestClient, conversation_id: str, **payload):
    body = {"clientTurnId": str(uuid4()), **payload}
    with client.stream(
        "POST",
        f"/api/conversations/{conversation_id}/turns",
        json=body,
        headers={"Origin": "http://testserver"},
    ) as response:
        response.raise_for_status()
        return _events(response), body


def test_local_model_allowlist_needs_no_provider_key(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CHAT_MODE", "live")
    monkeypatch.setenv("AI_PROVIDER", "local")
    monkeypatch.setenv("AI_MODEL", "Qwen3-1.7B")
    monkeypatch.setenv("AI_BASE_URL", "http://llm:8080/v1")
    monkeypatch.setenv("AI_FALLBACK_PROVIDER", "local")
    monkeypatch.setenv("AI_FALLBACK_MODEL", "Qwen3-0.6B")
    monkeypatch.setenv("AI_FALLBACK_BASE_URL", "http://llm-fallback:8080/v1")
    monkeypatch.setenv("MAX_CONTEXT_BYTES", "3500")
    monkeypatch.setenv("MAX_OUTPUT_TOKENS", "256")
    monkeypatch.delenv("AI_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    settings = Settings.from_env()
    assert settings.model_ids == ["Qwen3-1.7B", "Qwen3-0.6B"]
    assert settings.targets[0].api_key is None
    assert settings.targets[0].base_url == "http://llm:8080/v1"
    assert settings.targets[1].base_url == "http://llm-fallback:8080/v1"
    assert settings.max_context_budget == 3_500
    assert settings.max_output_tokens == 256


def test_session_cookie_conversation_crud_search_and_owner_isolation(settings: Settings):
    owner_app = create_app(settings)
    other_app = create_app(settings)
    with TestClient(owner_app) as owner, TestClient(other_app) as other:
        session = owner.get("/api/session")
        assert session.status_code == 200
        assert session.json() == {"mode": "demo", "model": "Luma Demo", "models": ["Luma Demo"]}
        cookie = session.headers["set-cookie"]
        assert "HttpOnly" in cookie
        assert "SameSite=lax" in cookie

        created = owner.post(
            "/api/conversations", json={}, headers={"Origin": "http://testserver"}
        )
        assert created.status_code == 200
        conversation = created.json()
        assert conversation["title"] == "New chat"
        conversation_id = conversation["id"]

        assert other.get(f"/api/conversations/{conversation_id}").status_code == 404
        assert (
            other.patch(
                f"/api/conversations/{conversation_id}",
                json={"title": "stolen"},
                headers={"Origin": "http://testserver"},
            ).status_code
            == 404
        )

        renamed = owner.patch(
            f"/api/conversations/{conversation_id}",
            json={"title": "Interview notes"},
            headers={"Origin": "http://testserver"},
        )
        assert renamed.status_code == 200
        assert renamed.json()["title"] == "Interview notes"
        assert renamed.json()["updatedAt"].endswith("Z")
        assert owner.get("/api/conversations", params={"q": "Interview"}).json()[
            "conversations"
        ][0]["id"] == conversation_id

        deleted = owner.delete(
            f"/api/conversations/{conversation_id}", headers={"Origin": "http://testserver"}
        )
        assert deleted.status_code == 204
        assert owner.get(f"/api/conversations/{conversation_id}").status_code == 404


def test_conversation_cap_serializes_parallel_creates(client: TestClient, settings: Settings):
    client.get("/api/session")
    token = client.cookies.get(settings.cookie_name)
    assert token

    async def seed_conversations() -> str:
        connection = await asyncpg.connect(settings.database_url)
        try:
            session_id = await connection.fetchval(
                "SELECT id FROM sessions WHERE token_hash = $1",
                hashlib.sha256(token.encode("utf-8")).digest(),
            )
            await connection.executemany(
                "INSERT INTO conversations(id, session_id) VALUES ($1, $2)",
                [(str(uuid4()), session_id) for _ in range(99)],
            )
            return session_id
        finally:
            await connection.close()

    session_id = asyncio.run(seed_conversations())
    assert session_id

    def create_one():
        return client.post(
            "/api/conversations", json={}, headers={"Origin": "http://testserver"}
        )

    with ThreadPoolExecutor(max_workers=6) as executor:
        responses = list(executor.map(lambda _: create_one(), range(6)))

    assert sum(response.status_code == 200 for response in responses) == 1
    assert sum(response.status_code == 429 for response in responses) == 5

    async def count_conversations() -> int:
        connection = await asyncpg.connect(settings.database_url)
        try:
            return await connection.fetchval(
                "SELECT COUNT(*) FROM conversations WHERE session_id = $1", session_id
            )
        finally:
            await connection.close()

    assert asyncio.run(count_conversations()) == 100


def test_turn_sse_persistence_idempotency_and_regeneration(client: TestClient, settings: Settings):
    conversation_id = client.post("/api/conversations", json={}).json()["id"]
    events, body = _post_turn(client, conversation_id, content="My name is Ada Lovelace.")
    assert events[0]["type"] == "accepted"
    assert any(event["type"] == "delta" for event in events)
    assert events[-1]["type"] == "completed"

    conversation = client.get(f"/api/conversations/{conversation_id}").json()
    messages = conversation["messages"]
    assert [message["role"] for message in messages] == ["user", "assistant"]
    assert messages[0]["content"] == "My name is Ada Lovelace."
    assert "Ada Lovelace" in messages[1]["content"]
    assert all(message["createdAt"].endswith("Z") for message in messages)
    assert messages[1]["status"] == "completed"
    assert messages[1]["model"] == "Luma Demo"
    assert client.get("/api/conversations", params={"q": "Ada Lovelace"}).json()[
        "conversations"
    ][0]["id"] == conversation_id

    duplicate = client.post(
        f"/api/conversations/{conversation_id}/turns",
        json=body,
        headers={"Origin": "http://testserver"},
    )
    assert duplicate.status_code == 200
    assert duplicate.json() == {
        "messageId": events[0]["messageId"],
        "status": "completed",
    }

    mismatch = client.post(
        f"/api/conversations/{conversation_id}/turns",
        json={**body, "content": "A different request."},
        headers={"Origin": "http://testserver"},
    )
    assert mismatch.status_code == 409
    assert isinstance(mismatch.json()["detail"], str)

    prior_answer = messages[1]["content"]
    regenerated_events, _ = _post_turn(
        client,
        conversation_id,
        regenerate=True,
        model="Luma Demo",
    )
    assert regenerated_events[0]["messageId"] == messages[1]["id"]
    assert regenerated_events[-1]["type"] == "completed"
    after_regeneration = client.get(f"/api/conversations/{conversation_id}").json()["messages"]
    assert len(after_regeneration) == 2
    assert after_regeneration[1]["status"] == "completed"
    assert after_regeneration[1]["content"] == prior_answer

    async def revision_text() -> str | None:
        connection = await asyncpg.connect(settings.database_url)
        try:
            return await connection.fetchval(
                "SELECT content FROM message_revisions WHERE message_id = $1 ORDER BY created_at DESC LIMIT 1",
                messages[1]["id"],
            )
        finally:
            await connection.close()

    assert asyncio.run(revision_text()) == prior_answer


def test_cross_origin_write_is_rejected(client: TestClient):
    response = client.post(
        "/api/conversations",
        json={},
        headers={"Origin": "https://attacker.example"},
    )
    assert response.status_code == 403
    assert response.json() == {"detail": "Cross-origin request blocked."}


class SlowDemoProvider:
    async def stream(self, history: list[tuple[str, str]]):
        yield "first chunk "
        await asyncio.sleep(10)
        yield "second chunk"


class FastLiveProvider:
    async def stream(
        self,
        target: ModelTarget,
        history: list[tuple[str, str]],
        max_output_tokens: int,
    ):
        yield f"Answer from {target.id}."


class SlowLiveProvider(FastLiveProvider):
    async def stream(
        self,
        target: ModelTarget,
        history: list[tuple[str, str]],
        max_output_tokens: int,
    ):
        yield f"Working with {target.id}. "
        await asyncio.sleep(10)
        yield "done"


def _live_settings(settings: Settings, *, session_model_limit: int = 100, global_limit: int = 100):
    primary = ModelTarget(
        id="Primary-Qwen",
        provider="local",
        api_key=None,
        base_url="http://primary.invalid/v1",
        api_style="chat_completions",
        timeout_seconds=30,
        disable_thinking=True,
    )
    alternate = ModelTarget(
        id="Alternate-Qwen",
        provider="local",
        api_key=None,
        base_url="http://alternate.invalid/v1",
        api_style="chat_completions",
        timeout_seconds=30,
        disable_thinking=True,
    )
    return replace(
        settings,
        chat_mode="live",
        targets=(primary, alternate),
        session_requests_per_minute=20,
        session_requests_per_day=300,
        global_live_requests_per_day=global_limit,
        model_live_requests_per_day=100,
        session_live_requests_per_model_per_day=session_model_limit,
        ip_live_requests_per_day=300,
        global_live_tokens_per_day=6_000_000,
        model_live_tokens_per_day=3_000_000,
        session_live_tokens_per_model_per_day=400_000,
        ip_live_tokens_per_day=1_200_000,
        local_max_active_total=2,
        local_max_active_per_model=1,
    )


def _clear_live_usage(database_url: str) -> None:
    async def clear() -> None:
        connection = await asyncpg.connect(database_url)
        try:
            await connection.execute("DELETE FROM daily_live_usage")
        finally:
            await connection.close()

    asyncio.run(clear())


def test_concurrent_turn_denied_and_stop_marks_message_stopped(settings: Settings):
    app = create_app(settings, provider_factory=lambda _: SlowDemoProvider())
    with TestClient(app) as client:
        conversation_id = client.post("/api/conversations", json={}).json()["id"]
        body = {"clientTurnId": str(uuid4()), "content": "Explain a database index."}

        def send_first_turn():
            with client.stream(
                "POST",
                f"/api/conversations/{conversation_id}/turns",
                json=body,
                headers={"Origin": "http://testserver"},
            ) as response:
                return response.status_code, _events(response)

        with ThreadPoolExecutor(max_workers=1) as executor:
            first = executor.submit(send_first_turn)
            deadline = time.monotonic() + 5
            streaming = False
            while time.monotonic() < deadline:
                detail = client.get(f"/api/conversations/{conversation_id}").json()
                if any(message["status"] == "streaming" for message in detail["messages"]):
                    streaming = True
                    break
                time.sleep(0.05)
            assert streaming

            concurrent = client.post(
                f"/api/conversations/{conversation_id}/turns",
                json={"clientTurnId": str(uuid4()), "content": "Another turn"},
                headers={"Origin": "http://testserver"},
            )
            assert concurrent.status_code == 409

            stopped = client.post(
                f"/api/conversations/{conversation_id}/stop",
                json={},
                headers={"Origin": "http://testserver"},
            )
            assert stopped.status_code == 204
            status_code, events = first.result(timeout=5)

        assert status_code == 200
        assert events[-1]["type"] == "stopped"
        persisted = client.get(f"/api/conversations/{conversation_id}").json()["messages"]
        assert persisted[-1]["status"] == "stopped"
        assert persisted[-1]["content"] == "first chunk "


def test_closing_stream_after_accept_cancels_generation():
    class ConnectedRequest:
        async def is_disconnected(self) -> bool:
            return False

    async def run() -> None:
        started = asyncio.Event()
        cancellations = 0

        async def hold_generation() -> None:
            nonlocal cancellations
            started.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                cancellations += 1
                raise

        active = ActiveTurn(
            conversation_id="conversation",
            message_id="message",
            session_id="session",
            ip_key="ip",
            requested_model="Luma Demo",
            target=None,
            history=[],
            provider=SlowDemoProvider(),
            queue=asyncio.Queue(),
        )
        active.task = asyncio.create_task(hold_generation())
        await started.wait()
        stream = turn_stream(ConnectedRequest(), active)
        accepted = await stream.__anext__()
        assert '"type": "accepted"' in accepted
        await stream.aclose()
        assert active.task.done()
        assert active.task.cancelled()
        assert active.stop_reason == "interrupted"
        assert cancellations == 1

    asyncio.run(run())


def test_terminal_sse_is_sent_when_persistence_fails_twice(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
):
    from app import generation

    attempts = 0

    async def fail_persist(*_args, **_kwargs):
        nonlocal attempts
        attempts += 1
        raise RuntimeError("database unavailable")

    class LongDemoProvider:
        async def stream(self, _history):
            yield "x" * 120

    monkeypatch.setattr(generation, "persist_message", fail_persist)
    app = create_app(settings, provider_factory=lambda _: LongDemoProvider())
    with TestClient(app) as client:
        conversation_id = client.post("/api/conversations", json={}).json()["id"]
        events, _ = _post_turn(client, conversation_id, content="trigger persistence")
        assert events[-1]["type"] == "failed"
        assert events[-1]["scope"] == "global"
        assert attempts == 2
        assert conversation_id not in app.state.active_turns


def test_session_rate_limit_has_retry_contract(settings: Settings):
    limited = replace(settings, session_requests_per_minute=1)
    with TestClient(create_app(limited)) as client:
        conversation_id = client.post("/api/conversations", json={}).json()["id"]
        first_events, _ = _post_turn(client, conversation_id, content="first")
        assert first_events[-1]["type"] == "completed"

        response = client.post(
            f"/api/conversations/{conversation_id}/turns",
            json={"clientTurnId": str(uuid4()), "content": "second"},
            headers={"Origin": "http://testserver"},
        )
        assert response.status_code == 429
        assert response.headers["retry-after"] == "60"
        assert response.json()["scope"] == "global"
        assert response.json()["model"] == "Luma Demo"
        assert response.json()["retryAfterSeconds"] == 60


def test_model_quota_is_separate_but_global_quota_blocks_both(settings: Settings):
    _clear_live_usage(settings.database_url)
    live = _live_settings(settings, session_model_limit=1, global_limit=100)
    with TestClient(create_app(live, provider_factory=lambda _: FastLiveProvider())) as client:
        session = client.get("/api/session").json()
        assert session["models"] == ["Primary-Qwen", "Alternate-Qwen"]
        conversation_id = client.post("/api/conversations", json={}).json()["id"]

        first, _ = _post_turn(
            client, conversation_id, content="first", model="Primary-Qwen"
        )
        assert first[-1]["type"] == "completed"

        limited = client.post(
            f"/api/conversations/{conversation_id}/turns",
            json={"clientTurnId": str(uuid4()), "content": "second", "model": "Primary-Qwen"},
            headers={"Origin": "http://testserver"},
        )
        assert limited.status_code == 429
        assert limited.json()["scope"] == "model"
        assert limited.json()["model"] == "Primary-Qwen"
        assert limited.headers["retry-after"] == str(limited.json()["retryAfterSeconds"])

        other_model, _ = _post_turn(
            client, conversation_id, content="third", model="Alternate-Qwen"
        )
        assert other_model[-1]["type"] == "completed"

        async def count_global_requests() -> int:
            connection = await asyncpg.connect(live.database_url)
            try:
                return await connection.fetchval(
                    "SELECT request_count FROM daily_live_usage WHERE scope = 'global' AND scope_key = 'all' ORDER BY usage_day DESC LIMIT 1"
                )
            finally:
                await connection.close()

        assert asyncio.run(count_global_requests()) == 2

    _clear_live_usage(settings.database_url)
    global_limited = _live_settings(settings, session_model_limit=100, global_limit=1)
    with TestClient(
        create_app(global_limited, provider_factory=lambda _: FastLiveProvider())
    ) as client:
        conversation_id = client.post("/api/conversations", json={}).json()["id"]
        first, _ = _post_turn(
            client, conversation_id, content="first", model="Primary-Qwen"
        )
        assert first[-1]["type"] == "completed"
        blocked = client.post(
            f"/api/conversations/{conversation_id}/turns",
            json={"clientTurnId": str(uuid4()), "content": "alternate", "model": "Alternate-Qwen"},
            headers={"Origin": "http://testserver"},
        )
        assert blocked.status_code == 429
        assert blocked.json()["scope"] == "global"
        assert blocked.json()["model"] == "Alternate-Qwen"


def test_local_model_slot_returns_503_then_releases_after_stop(settings: Settings):
    _clear_live_usage(settings.database_url)
    live = _live_settings(settings)
    app = create_app(live, provider_factory=lambda _: SlowLiveProvider())
    with TestClient(app) as client:
        first_conversation = client.post("/api/conversations", json={}).json()["id"]
        second_conversation = client.post("/api/conversations", json={}).json()["id"]
        first_body = {
            "clientTurnId": str(uuid4()),
            "content": "slow request",
            "model": "Primary-Qwen",
        }

        def send_first_turn():
            with client.stream(
                "POST",
                f"/api/conversations/{first_conversation}/turns",
                json=first_body,
                headers={"Origin": "http://testserver"},
            ) as response:
                return response.status_code, _events(response)

        with ThreadPoolExecutor(max_workers=1) as executor:
            first = executor.submit(send_first_turn)
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                detail = client.get(f"/api/conversations/{first_conversation}").json()
                if any(message["status"] == "streaming" for message in detail["messages"]):
                    break
                time.sleep(0.05)
            else:
                pytest.fail("First live request did not enter streaming state.")

            busy = client.post(
                f"/api/conversations/{second_conversation}/turns",
                json={
                    "clientTurnId": str(uuid4()),
                    "content": "busy request",
                    "model": "Primary-Qwen",
                },
                headers={"Origin": "http://testserver"},
            )
            assert busy.status_code == 503
            assert busy.json()["scope"] == "model"
            assert busy.json()["model"] == "Primary-Qwen"

            stopped = client.post(
                f"/api/conversations/{first_conversation}/stop",
                json={},
                headers={"Origin": "http://testserver"},
            )
            assert stopped.status_code == 204
            status_code, events = first.result(timeout=5)
            assert status_code == 200
            assert events[-1]["type"] == "stopped"

        after_release, _ = _post_turn(
            client,
            second_conversation,
            content="request after stop",
            model="Primary-Qwen",
        )
        assert after_release[-1]["type"] == "completed"
