from __future__ import annotations

import asyncio
import hashlib
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import asyncpg
import httpx
import pytest
from fastapi.testclient import TestClient

from app.database import purge_expired_data, run_migrations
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
        assert session.json() == {"mode": "demo", "model": "GPT Demo", "models": ["GPT Demo"]}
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


def test_history_search_treats_punctuation_as_literal_text(client: TestClient):
    client.get("/api/session")
    target = client.post("/api/conversations", json={}).json()["id"]
    client.post("/api/conversations", json={})
    title = r"Rate_100%\Notes"
    assert client.patch(f"/api/conversations/{target}", json={"title": title}).status_code == 200
    for query in ("%", "_", "\\", title.lower()):
        hits = client.get("/api/conversations", params={"q": query}).json()["conversations"]
        assert [hit["id"] for hit in hits] == [target]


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
    assert messages[1]["model"] == "GPT Demo"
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
        model="GPT Demo",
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


def test_sse_response_is_not_cached_or_transformed(client: TestClient):
    conversation_id = client.post("/api/conversations", json={}).json()["id"]
    with client.stream(
        "POST",
        f"/api/conversations/{conversation_id}/turns",
        json={"clientTurnId": str(uuid4()), "content": "hello"},
        headers={"Origin": "http://testserver"},
    ) as response:
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store, no-transform"
        assert _events(response)[-1]["type"] == "completed"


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


class CapturingLiveProvider(FastLiveProvider):
    def __init__(self) -> None:
        self.histories: list[list[tuple[str, str]]] = []

    async def stream(
        self,
        target: ModelTarget,
        history: list[tuple[str, str]],
        max_output_tokens: int,
    ):
        self.histories.append(list(history))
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
            requested_model="GPT Demo",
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

        def next_request():
            return client.post(
                f"/api/conversations/{conversation_id}/turns",
                json={"clientTurnId": str(uuid4()), "content": "next"},
                headers={"Origin": "http://testserver"},
            )

        response = next_request()
        if response.status_code == 200:
            # A slow first stream can finish in a different PostgreSQL minute bucket.
            # Require proof of rollover before checking the new bucket's second request.
            async def distinct_minutes():
                db = await asyncpg.connect(settings.database_url)
                try:
                    return await db.fetchval(
                        """SELECT count(DISTINCT date_trunc('minute', created_at))
                           FROM messages WHERE conversation_id=$1 AND role='user'""",
                        conversation_id,
                    )
                finally:
                    await db.close()

            assert asyncio.run(distinct_minutes()) == 2
            response = next_request()
        assert response.status_code == 429
        assert response.headers["retry-after"] == "60"
        assert response.json()["scope"] == "global"
        assert response.json()["model"] == "GPT Demo"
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


def test_profile_projects_conversation_organization_and_export(settings: Settings):
    with TestClient(create_app(settings)) as owner, TestClient(create_app(settings)) as other:
        profile = owner.get("/api/profile")
        assert profile.status_code == 200
        assert profile.headers["cache-control"] == "no-store"
        assert profile.json() == {"displayName": "", "nickname": "", "customInstructions": ""}
        assert owner.get("/api/session").json() == {
            "mode": "demo",
            "model": "GPT Demo",
            "models": ["GPT Demo"],
        }

        saved = owner.patch(
            "/api/profile",
            json={
                "displayName": "  Ada Lovelace  ",
                "nickname": "  Ada  ",
                "customInstructions": "  Use short answers.  ",
            },
        )
        assert saved.status_code == 200
        assert saved.json() == {
            "displayName": "Ada Lovelace",
            "nickname": "Ada",
            "customInstructions": "Use short answers.",
        }
        assert owner.patch("/api/profile", json={"nickname": "  A  "}).json() == {
            "displayName": "Ada Lovelace",
            "nickname": "A",
            "customInstructions": "Use short answers.",
        }
        assert owner.patch("/api/profile", json={}).status_code == 422
        assert owner.patch("/api/profile", json={"displayName": None}).status_code == 422
        assert owner.patch("/api/profile", json={"displayName": "x" * 49}).status_code == 422
        assert owner.patch("/api/profile", json={"displayName": "\x00"}).status_code == 422
        assert other.get("/api/profile").json() == {
            "displayName": "",
            "nickname": "",
            "customInstructions": "",
        }

        project = owner.post("/api/projects", json={"name": "  Research  "})
        assert project.status_code == 200
        assert project.json()["name"] == "Research"
        assert project.headers["cache-control"] == "no-store"
        project_id = project.json()["id"]
        assert owner.patch(
            f"/api/projects/{project_id}", json={"name": "  Archive  "}
        ).json() == {"id": project_id, "name": "Archive"}
        assert owner.patch(
            f"/api/projects/{project_id}", json={"name": " "}
        ).status_code == 422
        assert other.patch(
            f"/api/projects/{project_id}", json={"name": "stolen"}
        ).status_code == 404
        assert other.get("/api/projects").json() == {"projects": []}

        conversation = owner.post(
            "/api/conversations", json={"projectId": project_id}
        )
        assert conversation.status_code == 200
        conversation_id = conversation.json()["id"]
        assert conversation.json()["projectId"] == project_id
        assert conversation.json()["pinned"] is False
        assert conversation.json()["archived"] is False
        assert conversation.json()["temporary"] is False
        assert other.get(f"/api/conversations/{conversation_id}").status_code == 404
        assert other.post(
            "/api/conversations", json={"projectId": project_id}
        ).status_code == 404
        other_conversation_id = other.post("/api/conversations", json={}).json()["id"]
        other_token = other.cookies.get(settings.cookie_name)
        assert other_token

        async def reject_cross_session_project_reference() -> None:
            connection = await asyncpg.connect(settings.database_url)
            try:
                other_session_id = await connection.fetchval(
                    "SELECT id FROM sessions WHERE token_hash = $1",
                    hashlib.sha256(other_token.encode("utf-8")).digest(),
                )
                with pytest.raises(asyncpg.ForeignKeyViolationError):
                    await connection.execute(
                        "UPDATE conversations SET project_id = $2 WHERE id = $1",
                        other_conversation_id,
                        project_id,
                    )
                assert other_session_id is not None
            finally:
                await connection.close()

        asyncio.run(reject_cross_session_project_reference())

        assert owner.patch(
            f"/api/conversations/{conversation_id}", json={"pinned": "true"}
        ).status_code == 422
        pinned = owner.patch(
            f"/api/conversations/{conversation_id}", json={"pinned": True}
        )
        assert pinned.status_code == 200 and pinned.json()["pinned"] is True
        archived = owner.patch(
            f"/api/conversations/{conversation_id}", json={"archived": True}
        )
        assert archived.json()["archived"] is True
        assert archived.json()["pinned"] is False
        assert owner.get("/api/conversations").json()["conversations"] == []
        assert owner.get("/api/conversations", params={"archived": "true"}).json()[
            "conversations"
        ][0]["id"] == conversation_id
        assert owner.patch(f"/api/conversations/{conversation_id}", json={}).status_code == 422
        assert owner.patch(
            f"/api/conversations/{conversation_id}", json={"projectId": "bad\x00id"}
        ).status_code == 422

        export_response = owner.get("/api/export")
        assert export_response.status_code == 200
        assert export_response.headers["cache-control"] == "no-store"
        assert export_response.headers["content-disposition"] == (
            'attachment; filename="gpt-data-export.json"'
        )
        exported = export_response.json()
        assert exported["profile"]["displayName"] == "Ada Lovelace"
        assert exported["projects"] == [{"id": project_id, "name": "Archive"}]
        assert exported["conversations"][0]["id"] == conversation_id
        assert exported["conversations"][0]["archived"] is True
        assert exported["conversations"][0]["messages"] == []
        assert exported["truncated"] is False
        assert owner.delete(f"/api/projects/{project_id}").status_code == 204
        assert owner.get(f"/api/conversations/{conversation_id}").json()["projectId"] is None

        for index in range(30):
            created = owner.post("/api/projects", json={"name": f"Project {index}"})
            assert created.status_code == 200
        capped = owner.post("/api/projects", json={"name": "One too many"})
        assert capped.status_code == 429
        assert capped.json() == {"detail": "Project limit reached."}


def test_export_bounds_message_size_and_marks_truncated(settings: Settings):
    with TestClient(create_app(settings)) as client:
        conversation_id = client.post("/api/conversations", json={}).json()["id"]
        events, _ = _post_turn(client, conversation_id, content="export this chat")
        assert events[-1]["type"] == "completed"
        messages = client.get(f"/api/conversations/{conversation_id}").json()["messages"]
        user_message_id = next(message["id"] for message in messages if message["role"] == "user")
        marker = "sensitive-export-payload"

        async def replace_with_large_message() -> None:
            connection = await asyncpg.connect(settings.database_url)
            try:
                await connection.execute(
                    "UPDATE messages SET content = $2 WHERE id = $1",
                    user_message_id,
                    marker + ("x" * 100_001),
                )
            finally:
                await connection.close()

        asyncio.run(replace_with_large_message())
        response = client.get("/api/export")
        assert response.status_code == 200
        assert len(response.content) <= 5 * 1024 * 1024
        assert response.json()["truncated"] is True
        assert marker not in response.text


def test_temporary_chat_hidden_expires_and_is_purged(settings: Settings):
    with TestClient(create_app(settings)) as client:
        temporary = client.post("/api/conversations", json={"temporary": True})
        assert temporary.status_code == 200
        conversation_id = temporary.json()["id"]
        assert temporary.json()["temporary"] is True
        assert temporary.json()["projectId"] is None
        assert client.post(
            "/api/conversations", json={"temporary": True, "projectId": str(uuid4())}
        ).status_code == 422

        events, _ = _post_turn(client, conversation_id, content="Sensitive first line")
        assert events[-1]["type"] == "completed"
        detail = client.get(f"/api/conversations/{conversation_id}")
        assert detail.status_code == 200
        assert detail.json()["title"] == "New chat"
        assert detail.json()["temporary"] is True
        assert client.get("/api/conversations").json()["conversations"] == []
        assert client.get("/api/conversations", params={"q": "Sensitive"}).json()[
            "conversations"
        ] == []
        assert client.patch(
            f"/api/conversations/{conversation_id}", json={"pinned": True}
        ).status_code == 409
        export = client.get("/api/export").json()
        assert conversation_id not in json.dumps(export)
        assert "Sensitive first line" not in json.dumps(export)

        token = client.cookies.get(settings.cookie_name)
        assert token
        async def expire_and_purge() -> int:
            connection = await asyncpg.connect(settings.database_url)
            try:
                session_id = await connection.fetchval(
                    "SELECT id FROM sessions WHERE token_hash = $1",
                    hashlib.sha256(token.encode("utf-8")).digest(),
                )
                await connection.execute(
                    "UPDATE conversations SET temporary_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1",
                    conversation_id,
                )
                return await connection.fetchval(
                    "SELECT COUNT(*) FROM conversations WHERE session_id = $1 AND temporary = TRUE",
                    session_id,
                )
            finally:
                await connection.close()

        assert asyncio.run(expire_and_purge()) == 1
        assert client.get(f"/api/conversations/{conversation_id}").status_code == 404
        assert client.delete(f"/api/conversations/{conversation_id}").status_code == 404

        async def purge() -> int:
            connection = await asyncpg.connect(settings.database_url)
            try:
                await purge_expired_data(connection)
                return await connection.fetchval(
                    "SELECT COUNT(*) FROM conversations WHERE id = $1", conversation_id
                )
            finally:
                await connection.close()

        assert asyncio.run(purge()) == 0


def test_session_delete_cascades_and_clears_cookie(settings: Settings):
    with TestClient(create_app(settings)) as owner, TestClient(create_app(settings)) as other:
        token = owner.get("/api/session").status_code == 200 and owner.cookies.get(settings.cookie_name)
        assert token
        project = owner.post("/api/projects", json={"name": "Personal"}).json()
        conversation = owner.post(
            "/api/conversations", json={"projectId": project["id"]}
        ).json()

        deleted = owner.delete("/api/session", headers={"Origin": "http://testserver"})
        assert deleted.status_code == 204
        assert deleted.headers["cache-control"] == "no-store"
        assert "Max-Age=0" in deleted.headers["set-cookie"]
        assert owner.get("/api/profile").json() == {
            "displayName": "",
            "nickname": "",
            "customInstructions": "",
        }
        assert owner.get("/api/projects").json() == {"projects": []}
        assert owner.get(f"/api/conversations/{conversation['id']}").status_code == 404
        assert other.get("/api/projects").json() == {"projects": []}

        async def old_session_exists() -> bool:
            connection = await asyncpg.connect(settings.database_url)
            try:
                return await connection.fetchval(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE token_hash = $1)",
                    hashlib.sha256(token.encode("utf-8")).digest(),
                )
            finally:
                await connection.close()

        assert asyncio.run(old_session_exists()) is False


def test_session_delete_rejects_active_response(settings: Settings):
    app = create_app(settings, provider_factory=lambda _: SlowDemoProvider())
    with TestClient(app) as client:
        conversation_id = client.post("/api/conversations", json={}).json()["id"]
        body = {"clientTurnId": str(uuid4()), "content": "slow response"}

        def send_turn():
            with client.stream(
                "POST",
                f"/api/conversations/{conversation_id}/turns",
                json=body,
                headers={"Origin": "http://testserver"},
            ) as response:
                return response.status_code, _events(response)

        with ThreadPoolExecutor(max_workers=1) as executor:
            first = executor.submit(send_turn)
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                detail = client.get(f"/api/conversations/{conversation_id}").json()
                if any(message["status"] == "streaming" for message in detail["messages"]):
                    break
                time.sleep(0.05)
            else:
                pytest.fail("Response did not enter streaming state.")

            blocked = client.delete("/api/session", headers={"Origin": "http://testserver"})
            assert blocked.status_code == 409
            assert blocked.json() == {
                "detail": "Stop active responses before deleting this session."
            }
            stopped = client.post(
                f"/api/conversations/{conversation_id}/stop",
                json={},
                headers={"Origin": "http://testserver"},
            )
            assert stopped.status_code == 204
            status_code, events = first.result(timeout=5)
            assert status_code == 200 and events[-1]["type"] == "stopped"

        assert client.delete("/api/session", headers={"Origin": "http://testserver"}).status_code == 204


def test_live_preferences_usage_and_regeneration_preserve_current_prompt(settings: Settings):
    _clear_live_usage(settings.database_url)
    live = _live_settings(settings)
    provider = CapturingLiveProvider()
    app = create_app(live, provider_factory=lambda _: provider)
    with TestClient(app) as client:
        profile = client.patch(
            "/api/profile", json={"customInstructions": "Use concise bullet points."}
        )
        assert profile.status_code == 200
        conversation_id = client.post("/api/conversations", json={}).json()["id"]
        prompt = "Explain indexes. " + ("Keep the answer practical. " * 110)
        first, _ = _post_turn(
            client,
            conversation_id,
            content=prompt,
            model="Primary-Qwen",
        )
        assert first[-1]["type"] == "completed"
        assert provider.histories[0][0][0] == "user"
        assert "Use concise bullet points." in provider.histories[0][0][1]
        assert provider.histories[0][-1] == ("user", prompt)

        regenerate = {
            "clientTurnId": str(uuid4()),
            "regenerate": True,
            "model": "Primary-Qwen",
        }
        with client.stream(
            "POST",
            f"/api/conversations/{conversation_id}/turns",
            json=regenerate,
            headers={"Origin": "http://testserver"},
        ) as response:
            assert response.status_code == 200
            regen_events = _events(response)
        assert regen_events[-1]["type"] == "completed"
        assert provider.histories[1][0][0] == "user"
        assert provider.histories[1][-1] == ("user", prompt)

        usage = client.get("/api/usage")
        assert usage.status_code == 200
        assert usage.headers["cache-control"] == "no-store"
        data = usage.json()
        assert data["resetAt"].endswith("Z")
        assert data["models"] == [
            {
                "model": "Primary-Qwen",
                "requests": 2,
                "requestLimit": live.session_live_requests_per_model_per_day,
                "reservedTokens": data["models"][0]["reservedTokens"],
                "tokenLimit": live.session_live_tokens_per_model_per_day,
            },
            {
                "model": "Alternate-Qwen",
                "requests": 0,
                "requestLimit": live.session_live_requests_per_model_per_day,
                "reservedTokens": 0,
                "tokenLimit": live.session_live_tokens_per_model_per_day,
            },
        ]
        assert data["models"][0]["reservedTokens"] > 0

        temporary_id = client.post(
            "/api/conversations", json={"temporary": True}
        ).json()["id"]
        temp_events, _ = _post_turn(
            client,
            temporary_id,
            content="temporary prompt",
            model="Primary-Qwen",
        )
        assert temp_events[-1]["type"] == "completed"
        assert provider.histories[2] == [("user", "temporary prompt")]


def test_custom_instruction_context_rejection_does_not_reserve_usage(settings: Settings):
    _clear_live_usage(settings.database_url)
    live = replace(_live_settings(settings), max_context_budget=1_000)
    with TestClient(create_app(live, provider_factory=lambda _: FastLiveProvider())) as client:
        assert client.patch(
            "/api/profile", json={"customInstructions": "i" * 300}
        ).status_code == 200
        conversation_id = client.post("/api/conversations", json={}).json()["id"]
        response = client.post(
            f"/api/conversations/{conversation_id}/turns",
            json={
                "clientTurnId": str(uuid4()),
                "content": "m" * 700,
                "model": "Primary-Qwen",
            },
            headers={"Origin": "http://testserver"},
        )
        assert response.status_code == 413
        assert "custom instructions" in response.json()["detail"]
        usage = client.get("/api/usage").json()["models"][0]
        assert usage["requests"] == 0
        assert usage["reservedTokens"] == 0


def test_live_provider_keeps_saved_preferences_in_user_role(settings: Settings):
    from app.providers import LiveProvider

    live = _live_settings(settings)

    async def run() -> list[dict[str, object]]:
        provider = LiveProvider(live)
        target = live.targets[0]
        original = provider._http_clients[target.id]
        await original.aclose()
        captured: dict[str, object] = {}

        async def respond(request: httpx.Request) -> httpx.Response:
            captured.update(json.loads(request.content))
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content=(
                    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
                    "data: [DONE]\n\n"
                ).encode(),
            )

        provider._http_clients[target.id] = httpx.AsyncClient(
            transport=httpx.MockTransport(respond), trust_env=False
        )
        try:
            output = [
                delta
                async for delta in provider._stream_local(
                    target,
                    [("user", "My saved response preferences: be concise."), ("user", "Prompt")],
                    64,
                )
            ]
            assert output == ["ok"]
            return captured["messages"]
        finally:
            await provider.close()

    messages = asyncio.run(run())
    assert messages[0]["role"] == "system"
    assert messages[0]["content"] != "My saved response preferences: be concise."
    assert messages[1] == {
        "role": "user",
        "content": "My saved response preferences: be concise.",
    }
    assert messages[2] == {"role": "user", "content": "Prompt"}


def test_migration_002_and_003_upgrade_existing_rows_and_rerun_safely(settings: Settings):
    async def run() -> None:
        schema = f"migration_upgrade_{uuid4().hex}"
        connection = await asyncpg.connect(settings.database_url)
        await connection.execute(f'CREATE SCHEMA "{schema}"')
        await connection.close()

        pool = await asyncpg.create_pool(
            settings.database_url,
            min_size=1,
            max_size=1,
            server_settings={"search_path": schema},
        )
        try:
            migration_dir = Path(__file__).resolve().parents[1] / "migrations"
            async with pool.acquire() as isolated:
                await isolated.execute((migration_dir / "001_initial.sql").read_text("utf-8"))
                await isolated.execute(
                    """
                    CREATE TABLE schema_migrations (
                        version TEXT PRIMARY KEY,
                        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    )
                    """
                )
                await isolated.execute(
                    "INSERT INTO schema_migrations(version) VALUES ('001_initial.sql')"
                )
                await isolated.execute(
                    """
                    INSERT INTO sessions(id, token_hash, expires_at)
                    VALUES ('legacy-session', $1, NOW() + INTERVAL '1 day')
                    """,
                    bytes(range(32)),
                )
                await isolated.execute(
                    """
                    INSERT INTO conversations(id, session_id, title)
                    VALUES ('legacy-conversation', 'legacy-session', 'Older title')
                    """
                )

            await run_migrations(pool, migration_dir)
            await run_migrations(pool, migration_dir)
            async with pool.acquire() as isolated:
                row = await isolated.fetchrow(
                    """
                    SELECT c.title, c.pinned, c.archived, c.project_id, c.temporary,
                           s.display_name, s.nickname, s.custom_instructions
                    FROM conversations c JOIN sessions s ON s.id = c.session_id
                    WHERE c.id = 'legacy-conversation'
                    """
                )
                versions = await isolated.fetchval("SELECT COUNT(*) FROM schema_migrations")
            assert row["title"] == "Older title"
            assert row["pinned"] is False
            assert row["archived"] is False
            assert row["project_id"] is None
            assert row["temporary"] is False
            assert row["display_name"] == row["nickname"] == row["custom_instructions"] == ""
            assert versions == 7
        finally:
            await pool.close()
            cleanup = await asyncpg.connect(settings.database_url)
            try:
                await cleanup.execute(f'DROP SCHEMA "{schema}" CASCADE')
            finally:
                await cleanup.close()

    asyncio.run(run())


def test_openrouter_is_opt_in_and_rejects_paid_models(monkeypatch):
    monkeypatch.setenv("CHAT_MODE", "live")
    monkeypatch.setenv("AI_PROVIDER", "local")
    monkeypatch.setenv("OPENROUTER_FREE_MODELS", "google/gemma-4-31b-it")
    with pytest.raises(ValueError, match="FREE_ROUTER_MODELS"):
        Settings.from_env()
    monkeypatch.setenv("OPENROUTER_FREE_MODELS", "google/gemma-4-31b-it:free")
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    with pytest.raises(ValueError, match="OPENROUTER_API_KEY"):
        Settings.from_env()


def test_router_vision_is_scoped_to_a_single_turn(settings, monkeypatch):
    from app import providers
    from app.config import free_router_targets

    _clear_live_usage(settings.database_url)
    vision = "google/gemma-4-31b-it:free"
    text = "liquid/lfm-3-1.7b:free"
    monkeypatch.setenv("OPENROUTER_FREE_MODELS", f"{text},{vision}")
    monkeypatch.setenv("OPENROUTER_API_KEY", str(uuid4()))
    live = _live_settings(settings)
    live = replace(live, targets=live.targets + free_router_targets())
    captured = []

    def respond(request):
        assert str(request.url) == "https://openrouter.ai/api/v1/chat/completions"
        captured.append(json.loads(request.content))
        if len(captured) == 3:
            return httpx.Response(429, json={"error": {"message": "busy"}})
        chunk = {"id": "answer", "model": vision, "created": 1, "object": "chat.completion.chunk",
                 "choices": [{"index": 0, "delta": {"content": "blue"}, "finish_reason": "stop"}]}
        return httpx.Response(200, headers={"content-type": "text/event-stream"},
                              text="data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n")

    original = providers.AsyncOpenAI
    monkeypatch.setattr(providers, "AsyncOpenAI", lambda **kw: original(
        **kw, http_client=httpx.AsyncClient(transport=httpx.MockTransport(respond))
    ))
    with TestClient(create_app(live)) as client:
        session = client.get("/api/session").json()
        assert session["openRouter"] == {text: {"image": False}, vision: {"image": True}}
        assert session["model"] == "Primary-Qwen"
        assert live.targets[-1].api_key not in json.dumps(session)
        cid = client.post("/api/conversations", json={}).json()["id"]
        path = f"/api/conversations/{cid}"
        image = "data:image/jpeg;base64,/9j/4AAQ/9k="
        turn = {"clientTurnId": str(uuid4()), "model": vision, "content": "Color?", "image": image}

        def send(**overrides):
            return client.post(path + "/turns", json={**turn, **overrides}, headers={"Origin": "http://testserver"})

        assert send(model=text).status_code == 422
        assert send(model="Primary-Qwen").status_code == 422
        assert send(image="https://example.com/photo").status_code == 422
        assert send(image="data:image/jpeg;base64,bad").status_code == 422
        assert not captured
        events, _ = _post_turn(client, cid, **turn)
        assert events[-1]["type"] == "completed"
        assert captured[0]["messages"][-1]["content"][-1]["image_url"]["url"] == image
        assert set(captured[0]["provider"]["max_price"].values()) == {0}
        assert send(image=None).status_code == 409
        assert send(clientTurnId=str(uuid4()), image=None, content=None, regenerate=True).status_code == 409
        saved = client.get(path)
        assert image not in saved.text and saved.json()["messages"][0]["hadImage"]
        _post_turn(client, cid, content="Next question", model=text)
        assert image not in json.dumps(captured[1])
        events, _ = _post_turn(client, cid, content="One more", model=text)
        assert events[-1]["type"] == "failed" and events[-1]["model"] == text
        assert events[-1]["scope"] == "model" and len(captured) == 3


def test_gemini_upload_consent_stream_and_persistence(settings, monkeypatch):
    import base64
    from app import providers

    _clear_live_usage(settings.database_url)
    monkeypatch.setenv("AI_PROVIDER", "local")
    monkeypatch.setenv("GEMINI_VISION_ENABLED", "true")
    monkeypatch.setenv("GEMINI_LIVE_ENABLED", "true")
    assert Settings.from_env().model_ids == ["GPT Demo"]
    monkeypatch.setenv("CHAT_MODE", "live")
    monkeypatch.setenv("GEMINI_API_KEY", str(uuid4()))
    configured = Settings.from_env()
    target = configured.targets[-1]
    live = _live_settings(settings)
    live = replace(live, targets=live.targets + (target,), voice_target=configured.voice_target)
    captured = []

    def respond(request):
        assert request.url.host == "generativelanguage.googleapis.com"
        assert request.headers["x-goog-api-key"] == target.api_key
        assert target.api_key not in str(request.url)
        captured.append(json.loads(request.content))
        if len(captured) == 4:
            return httpx.Response(429)
        part = {"content": {"parts": [{"thought": True, "text": "internal"}, {"text": "answer"}]}}
        if len(captured) != 3:
            part["finishReason"] = "STOP"
        return httpx.Response(200, text="data: " + json.dumps({"candidates": [part]}) + "\n\n")

    original = httpx.AsyncClient

    def factory(config):
        # Intercept the upstream HTTP boundary without opening network connections.
        monkeypatch.setattr(providers.httpx, "AsyncClient", lambda **kw: original(
            transport=httpx.MockTransport(respond), **kw
        ))
        return providers.LiveProvider(config)

    with TestClient(create_app(live, provider_factory=factory)) as client:
        session = client.get("/api/session")
        assert session.json()["geminiModel"] == target.id and target.api_key not in session.text
        path = "/api/conversations/" + client.post("/api/conversations", json={}).json()["id"]
        doc = "data:application/pdf;base64," + base64.b64encode(b"%PDF-1.4\nsample\n%%EOF").decode()
        image = "data:image/jpeg;base64,/9j/4AAQ/9k="
        turn = {"clientTurnId": str(uuid4()), "model": target.id, "content": "Read", "pdf": doc}

        def send(**overrides):
            return client.post(path + "/turns", json={**turn, **overrides}, headers={"Origin": "http://testserver"})

        assert send().status_code == 403
        turn["geminiConsent"] = True
        assert send(model="Primary-Qwen").status_code == 422
        assert send(pdf="https://example.com/example.pdf").status_code == 422
        assert send(pdf=doc[:-5]).status_code == 422
        assert send(image=image).status_code == 422
        assert send(keepForVoice=True, pdf=None).status_code == 422
        assert not captured
        turn["keepForVoice"] = True
        events = _events(send())
        assert events[-1]["type"] == "completed" and "internal" not in str(events)
        assert captured[0]["contents"][-1]["parts"][0]["inlineData"]["mimeType"] == "application/pdf"
        assert send(pdf=None, keepForVoice=False).status_code == 409
        assert send(clientTurnId=str(uuid4()), pdf=None, regenerate=True, content=None, keepForVoice=False).status_code == 409
        assert send(keepForVoice=False).status_code == 409
        assert send().status_code == 200
        assert len(captured) == 1
        turn.pop("keepForVoice")
        assert _events(send(clientTurnId=str(uuid4()), pdf=None, image=image))[-1]["type"] == "completed"
        assert captured[1]["contents"][-1]["parts"][0]["inlineData"]["mimeType"] == "image/jpeg"
        assert "inlineData" not in json.dumps(captured[1]["contents"][:-1])
        saved = client.get(path)
        assert saved.json()["messages"][0]["hadPdf"] and doc not in saved.text and image not in saved.text
        assert saved.json()["messages"][0]["voiceFileUntil"]
        assert "voiceFileUntil" not in saved.json()["messages"][2]
        assert _events(send(clientTurnId=str(uuid4()), pdf=None))[-1]["type"] == "failed"
        limited = _events(send(clientTurnId=str(uuid4()), pdf=None))[-1]
        assert limited["type"] == "failed" and limited["scope"] == "model" and limited["model"] == target.id
