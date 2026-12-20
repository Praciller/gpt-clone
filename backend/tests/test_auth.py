from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import asyncpg
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.x509.oid import NameOID
from fastapi.testclient import TestClient
from google.oauth2 import id_token

from app.config import Settings
from app.database import purge_expired_data, run_migrations
from app.main import create_app


@pytest.fixture
def auth_settings(monkeypatch: pytest.MonkeyPatch) -> Settings:
    test_database_url = (os.getenv("TEST_DATABASE_URL") or "").strip()
    if not test_database_url:
        pytest.fail("TEST_DATABASE_URL must point to an isolated PostgreSQL test database.")
    monkeypatch.setenv("CHAT_MODE", "demo")
    base = Settings.from_env()
    test_target = urlsplit(test_database_url)
    runtime_target = urlsplit(base.database_url)
    if test_target.scheme not in {"postgres", "postgresql"} or not test_target.hostname:
        pytest.fail("TEST_DATABASE_URL must be a PostgreSQL URL naming a database.")
    if (
        test_target.hostname,
        test_target.port or 5432,
        test_target.path.rstrip("/"),
    ) == (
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
        google_client_id="test-client-id.apps.googleusercontent.com",
        trust_proxy_headers=False,
        session_requests_per_minute=12,
        session_requests_per_day=120,
    )


@pytest.fixture
def auth_client(auth_settings: Settings):
    app = create_app(auth_settings)
    with TestClient(app) as client:
        async def clear_test_attempts() -> None:
            connection = await asyncpg.connect(auth_settings.database_url)
            try:
                await connection.execute("DELETE FROM auth_attempts")
            finally:
                await connection.close()

        asyncio.run(clear_test_attempts())
        yield client


def _db_fetchrow(settings: Settings, query: str, *args):
    async def fetchrow():
        connection = await asyncpg.connect(settings.database_url)
        try:
            row = await connection.fetchrow(query, *args)
            return dict(row) if row is not None else None
        finally:
            await connection.close()

    return asyncio.run(fetchrow())


def _db_fetch(settings: Settings, query: str, *args):
    async def fetch():
        connection = await asyncpg.connect(settings.database_url)
        try:
            return [dict(row) for row in await connection.fetch(query, *args)]
        finally:
            await connection.close()

    return asyncio.run(fetch())


def _db_execute(settings: Settings, query: str, *args) -> None:
    async def execute():
        connection = await asyncpg.connect(settings.database_url)
        try:
            await connection.execute(query, *args)
        finally:
            await connection.close()

    asyncio.run(execute())


def _password_body(email: str | None = None) -> dict[str, str]:
    return {
        "email": email or f"{uuid4().hex}@example.com",
        "password": "correct-horse-battery-staple",
    }


def _b64url(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _google_test_key_and_transport():
    private_key = rsa.generate_private_key(public_exponent=65_537, key_size=2_048)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "offline-google-test")])
    now = datetime.now(UTC)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(days=1))
        .sign(private_key, hashes.SHA256())
    )
    certificate_pem = certificate.public_bytes(serialization.Encoding.PEM).decode("ascii")

    class Response:
        status = 200
        data = json.dumps({"offline-test-key": certificate_pem}).encode("utf-8")

    def transport(_url: str, method: str = "GET", **_kwargs):
        assert method == "GET"
        return Response()

    def verifier(credential: str, audience: str):
        return id_token.verify_oauth2_token(credential, transport, audience=audience)

    return private_key, verifier


def _signed_google_token(
    private_key,
    *,
    audience: str,
    nonce: str,
    email: str,
    subject: str | None = None,
    email_verified: bool = True,
    expires_at: int | None = None,
    issuer: str = "https://accounts.google.com",
) -> str:
    header = {"alg": "RS256", "typ": "JWT", "kid": "offline-test-key"}
    payload = {
        "iss": issuer,
        "sub": subject or uuid4().hex,
        "aud": audience,
        "iat": int(time.time()),
        "exp": expires_at or int(time.time()) + 600,
        "email": email,
        "email_verified": email_verified,
        "nonce": nonce,
    }
    message = f"{_b64url(json.dumps(header, separators=(',', ':')).encode())}.{_b64url(json.dumps(payload, separators=(',', ':')).encode())}"
    signature = private_key.sign(
        message.encode("ascii"),
        padding.PKCS1v15(),
        hashes.SHA256(),
    )
    return f"{message}.{_b64url(signature)}"


def test_account_workspace_syncs_devices_and_preserves_guest(auth_settings: Settings):
    owner_app = create_app(auth_settings)
    device_app = create_app(auth_settings)
    with TestClient(owner_app) as owner, TestClient(device_app) as device:
        session = owner.get("/api/session")
        assert session.status_code == 200
        assert session.json() == {
            "mode": "demo",
            "model": "GPT Demo",
            "models": ["GPT Demo"],
        }
        guest_cookie = owner.cookies.get(auth_settings.cookie_name)
        guest_chat = owner.post("/api/conversations", json={}).json()

        credentials = _password_body()
        registered = owner.post("/api/auth/register", json=credentials)
        assert registered.status_code == 204
        auth_cookie = owner.cookies.get(auth_settings.auth_cookie_name)
        assert auth_cookie
        assert auth_settings.cookie_name in owner.cookies
        assert "HttpOnly" in registered.headers["set-cookie"]
        assert "SameSite=lax" in registered.headers["set-cookie"]

        auth = owner.get("/api/auth")
        user = auth.json()["user"]
        assert user["provider"] == "email"
        account_id = user["id"]
        owner_header = {"X-Workspace": account_id}
        assert owner.get("/api/conversations", headers=owner_header).json() == {
            "conversations": []
        }
        assert owner.get("/api/profile", headers=owner_header).json() == {
            "displayName": "",
            "nickname": "",
            "customInstructions": "",
        }
        updated_profile = owner.patch(
            "/api/profile",
            json={"displayName": "Account profile"},
            headers=owner_header,
        )
        assert updated_profile.status_code == 200
        assert owner.get("/api/profile", headers=owner_header).headers.get("set-cookie") is None
        updated_preferences = owner.patch(
            "/api/preferences",
            json={"theme": "light", "voiceInputEnabled": False},
            headers=owner_header,
        )
        assert updated_preferences.status_code == 200
        account_chat = owner.post(
            "/api/conversations", json={}, headers=owner_header
        ).json()

        wrong_workspace = owner.get(
            "/api/conversations", headers={"X-Workspace": "guest"}
        )
        assert wrong_workspace.status_code == 409
        assert wrong_workspace.json() == {
            "detail": "Workspace changed. Reload to continue."
        }
        bootstrap = owner.get("/api/session", headers={"X-Workspace": "guest"})
        assert bootstrap.status_code == 200
        assert bootstrap.headers.get("set-cookie") is None

        refused_delete = owner.delete("/api/session", headers=owner_header)
        assert refused_delete.status_code == 409
        assert owner.get("/api/profile", headers=owner_header).json()["displayName"] == (
            "Account profile"
        )

        login = device.post("/api/auth/login", json=credentials)
        assert login.status_code == 204
        device_user = device.get("/api/auth").json()["user"]
        assert device_user == user
        assert device.get("/api/profile", headers=owner_header).json()["displayName"] == (
            "Account profile"
        )
        assert device.get(
            f"/api/conversations/{account_chat['id']}", headers=owner_header
        ).status_code == 200
        device_preferences = device.get("/api/preferences", headers=owner_header)
        assert device_preferences.status_code == 200
        assert device_preferences.json()["theme"] == "light"
        assert device_preferences.json()["voiceInputEnabled"] is False

        logged_out = owner.post("/api/auth/logout", json={})
        assert logged_out.status_code == 204
        assert auth_settings.cookie_name in owner.cookies
        assert owner.get("/api/auth").json()["user"] is None
        stale_chat = owner.get(
            f"/api/conversations/{account_chat['id']}", headers=owner_header
        )
        assert stale_chat.status_code == 409
        stale_preferences = owner.get("/api/preferences", headers=owner_header)
        assert stale_preferences.status_code == 409
        assert stale_preferences.json() == {
            "detail": "Workspace changed. Reload to continue."
        }
        stale_delete = owner.delete("/api/session", headers=owner_header)
        assert stale_delete.status_code == 409
        assert owner.get("/api/profile", headers={"X-Workspace": "guest"}).json() == {
            "displayName": "",
            "nickname": "",
            "customInstructions": "",
        }
        guest_chats = owner.get(
            "/api/conversations", headers={"X-Workspace": "guest"}
        ).json()["conversations"]
        assert [chat["id"] for chat in guest_chats] == [guest_chat["id"]]
        assert device.get(
            f"/api/conversations/{account_chat['id']}", headers=owner_header
        ).status_code == 200

        other_account_client = TestClient(create_app(auth_settings))
        with other_account_client:
            other_credentials = _password_body()
            assert other_account_client.post(
                "/api/auth/register", json=other_credentials
            ).status_code == 204
            other_account_id = other_account_client.get("/api/auth").json()["user"]["id"]
            assert other_account_id != account_id
            assert other_account_client.get(
                f"/api/conversations/{account_chat['id']}",
                headers={"X-Workspace": other_account_id},
            ).status_code == 404

        account_session = _db_fetchrow(
            auth_settings,
            """
            SELECT id, token_hash, account_id,
                   expires_at = 'infinity'::timestamptz AS never_expires
            FROM sessions WHERE account_id = $1
            """,
            account_id,
        )
        guest_session = _db_fetchrow(
            auth_settings,
            "SELECT id, account_id FROM sessions WHERE token_hash = $1",
            hashlib.sha256(guest_cookie.encode()).digest(),
        )
        credential_row = _db_fetchrow(
            auth_settings,
            "SELECT token_hash FROM account_auth_credentials WHERE account_id = $1 AND revoked_at IS NULL",
            account_id,
        )
        assert account_session["never_expires"] is True
        assert account_session["token_hash"] != hashlib.sha256(auth_cookie.encode()).digest()
        assert guest_session["account_id"] is None
        assert credential_row["token_hash"] == hashlib.sha256(
            device.cookies.get(auth_settings.auth_cookie_name).encode()
        ).digest()


def test_argon2_generic_failures_and_device_logout_revocation(auth_client, auth_settings: Settings):
    credentials = _password_body()
    assert auth_client.post("/api/auth/register", json=credentials).status_code == 204
    account_id = auth_client.get("/api/auth").json()["user"]["id"]
    first_cookie = auth_client.cookies.get(auth_settings.auth_cookie_name)

    stored = _db_fetchrow(
        auth_settings,
        "SELECT password_hash FROM accounts WHERE id = $1",
        account_id,
    )["password_hash"]
    assert stored.startswith("$argon2id$")
    assert credentials["password"] not in stored

    wrong = auth_client.post(
        "/api/auth/login",
        json={"email": credentials["email"], "password": "wrong-password-value"},
    )
    unknown = auth_client.post(
        "/api/auth/login",
        json={"email": f"{uuid4().hex}@example.com", "password": "wrong-password-value"},
    )
    assert wrong.status_code == unknown.status_code == 401
    assert wrong.json() == unknown.json() == {"detail": "Invalid email or password."}

    second_device = TestClient(create_app(auth_settings))
    with second_device:
        login = second_device.post("/api/auth/login", json=credentials)
        assert login.status_code == 204
        assert second_device.get("/api/auth").json()["user"]["id"] == account_id
        assert second_device.cookies.get(auth_settings.auth_cookie_name) != first_cookie

        stale_device = TestClient(create_app(auth_settings))
        with stale_device:
            stale_device.cookies.set(auth_settings.auth_cookie_name, first_cookie)
            auth_client.post("/api/auth/logout", json={})
            assert stale_device.get("/api/auth").json()["user"] is None
            assert second_device.get("/api/auth").json()["user"]["id"] == account_id


def test_preferences_defaults_partial_patch_and_validation(auth_client, auth_settings: Settings):
    assert auth_client.get("/api/preferences").status_code == 401
    assert auth_client.post(
        "/api/auth/register",
        json={"email": "not-an-email", "password": "correct-horse-battery"},
    ).status_code == 422
    assert auth_client.post(
        "/api/auth/register",
        json={"email": f"short-{uuid4().hex}@example.com", "password": "short-pass"},
    ).status_code == 422
    assert auth_client.post(
        "/api/auth/register",
        json={"email": f"long-{uuid4().hex}@example.com", "password": "x" * 129},
    ).status_code == 422
    credentials = _password_body()
    assert auth_client.post("/api/auth/register", json=credentials).status_code == 204
    user = auth_client.get("/api/auth").json()["user"]
    workspace = {"X-Workspace": user["id"]}

    defaults = auth_client.get("/api/preferences", headers=workspace)
    assert defaults.status_code == 200
    assert defaults.json() == {
        "theme": "dark",
        "model": "",
        "voiceInputEnabled": True,
        "readAloudEnabled": False,
        "voiceName": "",
        "voiceRate": 1.0,
    }
    patch = auth_client.patch(
        "/api/preferences",
        json={
            "theme": "light",
            "model": "GPT Demo",
            "voiceInputEnabled": False,
            "readAloudEnabled": True,
            "voiceName": "English Voice",
            "voiceRate": 1.25,
        },
        headers=workspace,
    )
    assert patch.status_code == 200
    assert patch.json() == {
        "theme": "light",
        "model": "GPT Demo",
        "voiceInputEnabled": False,
        "readAloudEnabled": True,
        "voiceName": "English Voice",
        "voiceRate": 1.25,
    }
    partial = auth_client.patch(
        "/api/preferences", json={"theme": "system"}, headers=workspace
    )
    assert partial.status_code == 200
    assert partial.json()["theme"] == "system"
    assert partial.json()["voiceInputEnabled"] is False
    assert partial.json()["voiceName"] == "English Voice"

    assert auth_client.patch("/api/preferences", json={}, headers=workspace).status_code == 422
    assert (
        auth_client.patch(
            "/api/preferences", json={"voiceRate": 1.5}, headers=workspace
        ).status_code
        == 422
    )
    assert (
        auth_client.patch(
            "/api/preferences", json={"voiceInputEnabled": "true"}, headers=workspace
        ).status_code
        == 422
    )
    wrong_workspace = auth_client.get(
        "/api/preferences", headers={"X-Workspace": "guest"}
    )
    assert wrong_workspace.status_code == 409
    assert wrong_workspace.json() == {
        "detail": "Workspace changed. Reload to continue."
    }


def test_google_signed_identity_does_not_link_same_email_password_account(
    auth_client,
    auth_settings: Settings,
):
    private_key, verifier = _google_test_key_and_transport()
    auth_client.app.state.google_token_verifier = verifier
    shared_email = f"shared-{uuid4().hex}@example.com"
    password_credentials = _password_body(shared_email)
    assert auth_client.post("/api/auth/register", json=password_credentials).status_code == 204
    password_user = auth_client.get("/api/auth").json()["user"]

    challenge = auth_client.get("/api/auth").json()
    nonce = challenge["googleNonce"]
    token = _signed_google_token(
        private_key,
        audience=challenge["googleClientId"],
        nonce=nonce,
        email=shared_email,
    )
    token_parts = token.split(".")
    bad_signature = f"{token_parts[0]}.{token_parts[1]}.{_b64url(bytes(256))}"
    invalid = auth_client.post("/api/auth/google", json={"credential": bad_signature})
    assert invalid.status_code == 401
    assert invalid.json() == {"detail": "Google sign-in could not be verified."}

    invalid_claims = [
        _signed_google_token(
            private_key,
            audience="different-client-id",
            nonce=nonce,
            email=shared_email,
        ),
        _signed_google_token(
            private_key,
            audience=challenge["googleClientId"],
            nonce=nonce,
            email=shared_email,
            expires_at=int(time.time()) - 60,
        ),
        _signed_google_token(
            private_key,
            audience=challenge["googleClientId"],
            nonce="wrong-one-time-nonce",
            email=shared_email,
        ),
    ]
    for invalid_claim in invalid_claims:
        denied = auth_client.post(
            "/api/auth/google", json={"credential": invalid_claim}
        )
        assert denied.status_code == 401
        assert denied.json() == {"detail": "Google sign-in could not be verified."}

    unverified = _signed_google_token(
        private_key,
        audience=challenge["googleClientId"],
        nonce=nonce,
        email=shared_email,
        email_verified=False,
    )
    assert auth_client.post(
        "/api/auth/google", json={"credential": unverified}
    ).status_code == 401

    accepted = auth_client.post("/api/auth/google", json={"credential": token})
    assert accepted.status_code == 204
    google_user = auth_client.get("/api/auth").json()["user"]
    assert google_user["email"] == password_user["email"]
    assert google_user["provider"] == "google"
    assert google_user["id"] != password_user["id"]
    assert auth_client.get("/api/profile").json()["displayName"] == ""

    password_device = TestClient(create_app(auth_settings))
    with password_device:
        assert password_device.post(
            "/api/auth/login", json=password_credentials
        ).status_code == 204
        assert password_device.get("/api/auth").json()["user"]["id"] == password_user["id"]

    accounts = _db_fetch(
        auth_settings,
        "SELECT id, provider FROM accounts WHERE email = $1 ORDER BY provider",
        shared_email.casefold(),
    )
    assert len(accounts) == 2
    assert {row["provider"] for row in accounts} == {"email", "google"}


def test_google_nonce_is_consumed_once_across_parallel_requests(
    auth_client,
    auth_settings: Settings,
):
    private_key, verifier = _google_test_key_and_transport()
    auth_client.app.state.google_token_verifier = verifier
    challenge = auth_client.get("/api/auth").json()
    nonce = challenge["googleNonce"]
    credential = _signed_google_token(
        private_key,
        audience=challenge["googleClientId"],
        nonce=nonce,
        email=f"parallel-{uuid4().hex}@example.com",
    )
    def submit():
        return auth_client.post(
            "/api/auth/google",
            json={"credential": credential},
            headers={
                "Cookie": f"{auth_settings.google_nonce_cookie_name}={nonce}"
            },
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        responses = list(executor.map(lambda _: submit(), range(2)))
    assert sorted(response.status_code for response in responses) == [204, 401]


def test_auth_attempt_budgets_are_separate_and_registration_success_counts(
    auth_client,
    auth_settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
):
    from app import auth_routes

    monkeypatch.setattr(auth_routes, "AUTH_ATTEMPT_LIMIT", 2)
    assert auth_client.post("/api/auth/register", json=_password_body()).status_code == 204
    assert auth_client.post("/api/auth/register", json=_password_body()).status_code == 204
    blocked = auth_client.post("/api/auth/register", json=_password_body())
    assert blocked.status_code == 429
    assert int(blocked.headers["retry-after"]) > 0
    assert blocked.json()["retryAfterSeconds"] > 0

    separate_login_budget = auth_client.post(
        "/api/auth/login",
        json={"email": f"unknown-{uuid4().hex}@example.com", "password": "wrong-password-value"},
    )
    assert separate_login_budget.status_code == 401
    columns = _db_fetch(
        auth_settings,
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'auth_attempts'",
    )
    assert {row["column_name"] for row in columns} == {
        "scope_hash",
        "window_started_at",
        "attempts",
    }


def test_expiry_cleanup_removes_guest_only_and_retains_account_workspace(
    auth_client,
    auth_settings: Settings,
):
    auth_client.get("/api/session")
    guest_token = auth_client.cookies.get(auth_settings.cookie_name)
    credentials = _password_body()
    assert auth_client.post("/api/auth/register", json=credentials).status_code == 204
    account_id = auth_client.get("/api/auth").json()["user"]["id"]
    workspace_id = _db_fetchrow(
        auth_settings,
        "SELECT id FROM sessions WHERE account_id = $1",
        account_id,
    )["id"]
    guest_hash = hashlib.sha256(guest_token.encode()).digest()

    _db_execute(
        auth_settings,
        "UPDATE sessions SET expires_at = NOW() - INTERVAL '1 second' WHERE token_hash = $1",
        guest_hash,
    )
    async def purge() -> None:
        connection = await asyncpg.connect(auth_settings.database_url)
        try:
            await purge_expired_data(connection)
        finally:
            await connection.close()

    asyncio.run(purge())
    assert _db_fetchrow(
        auth_settings, "SELECT id FROM sessions WHERE id = $1", workspace_id
    ) is not None
    assert _db_fetchrow(
        auth_settings, "SELECT id FROM sessions WHERE token_hash = $1", guest_hash
    ) is None
    assert auth_client.get("/api/auth").json()["user"]["id"] == account_id

    _db_execute(
        auth_settings,
        "UPDATE account_auth_credentials SET expires_at = NOW() - INTERVAL '1 second' WHERE account_id = $1",
        account_id,
    )
    assert auth_client.get("/api/auth").json()["user"] is None
    assert _db_fetchrow(
        auth_settings, "SELECT id FROM sessions WHERE id = $1", workspace_id
    ) is not None


def test_migration_003_preserves_legacy_guest_rows_and_reruns_safely(
    auth_settings: Settings,
):
    async def run() -> None:
        schema = f"migration_003_{uuid4().hex}"
        connection = await asyncpg.connect(auth_settings.database_url)
        await connection.execute(f'CREATE SCHEMA "{schema}"')
        await connection.close()

        pool = await asyncpg.create_pool(
            auth_settings.database_url,
            min_size=1,
            max_size=1,
            server_settings={"search_path": schema},
        )
        try:
            migration_dir = Path(__file__).resolve().parents[1] / "migrations"
            async with pool.acquire() as isolated:
                await isolated.execute((migration_dir / "001_initial.sql").read_text("utf-8"))
                await isolated.execute((migration_dir / "002_profile_projects_and_chat_state.sql").read_text("utf-8"))
                await isolated.execute(
                    """
                    CREATE TABLE schema_migrations (
                        version TEXT PRIMARY KEY,
                        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    )
                    """
                )
                await isolated.execute(
                    "INSERT INTO schema_migrations(version) VALUES ('001_initial.sql'), ('002_profile_projects_and_chat_state.sql')"
                )
                await isolated.execute(
                    """
                    INSERT INTO sessions(id, token_hash, expires_at, display_name, nickname)
                    VALUES ('legacy-guest', $1, NOW() + INTERVAL '1 day', 'Legacy', 'Guest')
                    """,
                    bytes(range(32)),
                )
                await isolated.execute(
                    "INSERT INTO conversations(id, session_id, title) VALUES ('legacy-chat', 'legacy-guest', 'Legacy chat')"
                )

            await run_migrations(pool, migration_dir)
            await run_migrations(pool, migration_dir)
            async with pool.acquire() as isolated:
                row = await isolated.fetchrow(
                    """
                    SELECT s.account_id, s.display_name, s.nickname,
                           c.title, c.temporary
                    FROM sessions s JOIN conversations c ON c.session_id = s.id
                    WHERE s.id = 'legacy-guest' AND c.id = 'legacy-chat'
                    """
                )
                versions = await isolated.fetchval("SELECT COUNT(*) FROM schema_migrations")
                email_index = await isolated.fetchval(
                    """
                    SELECT indexdef FROM pg_indexes
                    WHERE schemaname = $1 AND indexname = 'accounts_email_provider_idx'
                    """,
                    schema,
                )
            assert row["account_id"] is None
            assert row["display_name"] == "Legacy"
            assert row["nickname"] == "Guest"
            assert row["title"] == "Legacy chat"
            assert row["temporary"] is False
            assert versions == 4
            assert "provider = 'email'" in email_index
        finally:
            await pool.close()
            cleanup = await asyncpg.connect(auth_settings.database_url)
            try:
                await cleanup.execute(f'DROP SCHEMA "{schema}" CASCADE')
            finally:
                await cleanup.close()

    asyncio.run(run())


def test_email_links_are_single_use_and_revoke_all_devices(
    auth_client: TestClient, auth_settings: Settings, monkeypatch: pytest.MonkeyPatch
):
    settings = replace(auth_settings, mail_transport="mailpit", mail_origin="http://localhost")
    captured = []

    async def deliver(config, address, subject, text):
        captured.append(text.split("http://localhost/account/email#")[1].splitlines()[0].split("=")[1])

    monkeypatch.setattr("app.mail.deliver", deliver)
    first = _password_body()
    email = first["email"]
    verify = {"email": email, "purpose": "verify"}
    reset = {"email": email, "purpose": "reset"}
    request = "/api/auth/email/request"
    confirm = "/api/auth/email/confirm"
    with TestClient(create_app(settings)) as a, TestClient(create_app(settings)) as b:
        assert a.post("/api/auth/register", json=first).status_code == 403
        missing = a.post(request, json=reset)
        assert missing.status_code == 204 and not captured
        assert a.post(request, json=verify).status_code == 204
        assert a.post(request, json=verify).status_code == 204
        assert len(captured) == 1
        assert a.post("/api/auth/login", json=first).status_code == 401
        body = {"purpose": "verify", "token": captured[0], "password": first["password"]}
        assert a.post(confirm, json={**body, "purpose": "reset"}).status_code == 400
        assert a.post(confirm, json={**body, "password": "short"}).status_code == 422
        assert a.post(confirm, json=body).status_code == 204
        assert a.post(confirm, json=body).status_code == 400
        for device in (a, b):
            assert device.post("/api/auth/login", json=first).status_code == 204
        user = a.get("/api/auth").json()["user"]
        assert user["emailVerified"] is True
        assert a.post(request, json=verify).status_code == 204
        assert len(captured) == 1
        found = b.post(request, json=reset)
        assert (found.status_code, found.content) == (missing.status_code, missing.content)
        assert len(captured) == 2
        change = {"purpose": "reset", "token": captured[-1], "password": "another-test-passphrase"}
        _db_execute(settings, "UPDATE email_links SET expires_at=NOW() WHERE email=$1", email)
        assert a.post(confirm, json=change).status_code == 400
        assert b.get("/api/auth").json()["user"] == user
        _db_execute(settings, "UPDATE email_links SET created_at=NOW()-INTERVAL '2 minutes' WHERE email=$1", email)
        assert b.post(request, json=reset).status_code == 204
        change["token"] = captured[-1]
        assert a.post(confirm, json=change).status_code == 204
        assert b.post(confirm, json=change).status_code == 400
        for device in (a, b):
            assert device.get("/api/auth").json()["user"] is None
        assert b.post("/api/auth/login", json=first).status_code == 401
        assert b.post("/api/auth/login", json={**first, "password": change["password"]}).status_code == 204
        assert b.get("/api/auth").json()["user"] == user
