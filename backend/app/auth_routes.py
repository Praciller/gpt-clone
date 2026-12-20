from __future__ import annotations

import asyncio
import hashlib
import secrets
import time
from datetime import timedelta
from typing import Any
from uuid import uuid4

import asyncpg
from argon2 import PasswordHasher, Type
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError
from fastapi import BackgroundTasks, FastAPI, HTTPException, Request, Response
from google.auth.transport.requests import Request as GoogleRequest
from google.oauth2 import id_token

from app.auth import (
    normalized_email,
    require_account_context,
    resolve_account_context,
    token_hash,
)
from app.config import Settings
from app.mail import issue_link
from app.errors import ApiError
from app.models import (
    AuthCredentialsBody,
    AuthLogoutBody,
    GoogleCredentialBody,
    MailConfirmation,
    MailRequest,
    PreferencesPatchBody,
)
from app.utils import client_ip_key

AUTH_ATTEMPT_LIMIT = 8
AUTH_WINDOW_SECONDS = 3_600
GOOGLE_NONCE_SECONDS = 300
PASSWORD_HASHER = PasswordHasher(
    time_cost=3,
    memory_cost=65_536,
    parallelism=1,
    hash_len=32,
    salt_len=16,
    type=Type.ID,
)
INVALID_CREDENTIALS = "Invalid email or password."
INVALID_GOOGLE_CREDENTIAL = "Google sign-in could not be verified."


class _ShortTimeoutGoogleRequest:
    def __call__(
        self,
        url: str,
        method: str = "GET",
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ):
        return GoogleRequest()(
            url,
            method=method,
            body=body,
            headers=headers,
            timeout=5,
        )


def verify_google_credential(credential: str, client_id: str) -> dict[str, Any]:
    return id_token.verify_oauth2_token(
        credential,
        _ShortTimeoutGoogleRequest(),
        audience=client_id,
    )


def _auth_scope_hash(kind: str, value: str) -> str:
    return hashlib.sha256(f"{kind}:{value}".encode("utf-8")).hexdigest()


async def _record_attempts(
    request: Request,
    config: Settings,
    email: str | None,
    *,
    category: str,
    include_ip: bool = True,
) -> int | None:
    scopes = []
    if include_ip:
        scopes.append(
            _auth_scope_hash(f"{category}-ip", client_ip_key(request, config))
        )
    if email is not None:
        scopes.append(_auth_scope_hash(f"{category}-email", email))

    retry_after = 1
    blocked = False
    async with request.app.state.pool.acquire() as connection:
        async with connection.transaction():
            for scope_hash in scopes:
                row = await connection.fetchrow(
                    """
                    INSERT INTO auth_attempts(scope_hash, window_started_at, attempts)
                    VALUES ($1, NOW(), 1)
                    ON CONFLICT (scope_hash) DO UPDATE
                    SET attempts = CASE
                            WHEN auth_attempts.window_started_at
                                 <= NOW() - ($2 * INTERVAL '1 second')
                                THEN 1
                            ELSE auth_attempts.attempts + 1
                        END,
                        window_started_at = CASE
                            WHEN auth_attempts.window_started_at
                                 <= NOW() - ($2 * INTERVAL '1 second')
                                THEN NOW()
                            ELSE auth_attempts.window_started_at
                        END
                    RETURNING attempts, window_started_at
                    """,
                    scope_hash,
                    AUTH_WINDOW_SECONDS,
                )
                if row["attempts"] > AUTH_ATTEMPT_LIMIT:
                    blocked = True
                    remaining = row["window_started_at"] + timedelta(
                        seconds=AUTH_WINDOW_SECONDS
                    ) - await connection.fetchval("SELECT NOW()")
                    retry_after = max(1, int(remaining.total_seconds()))
    return retry_after if blocked else None


async def _clear_attempts(
    connection: asyncpg.Connection,
    request: Request,
    config: Settings,
    email: str | None,
    *,
    category: str,
    include_ip: bool = True,
) -> None:
    scopes = []
    if include_ip:
        scopes.append(
            _auth_scope_hash(f"{category}-ip", client_ip_key(request, config))
        )
    if email is not None:
        scopes.append(_auth_scope_hash(f"{category}-email", email))
    if not scopes:
        return
    await connection.execute(
        "DELETE FROM auth_attempts WHERE scope_hash = ANY($1::text[])", scopes
    )


def _too_many_attempts(retry_after: int) -> ApiError:
    return ApiError(
        429,
        "Too many sign-in attempts. Try again later.",
        retry_after_seconds=retry_after,
    )


async def _hash_password(request: Request, password: str) -> str:
    semaphore: asyncio.Semaphore = request.app.state.argon2_semaphore
    async with semaphore:
        return await asyncio.to_thread(PASSWORD_HASHER.hash, password)


async def _verify_password(request: Request, encoded: str, password: str) -> bool:
    def verify() -> bool:
        try:
            return PASSWORD_HASHER.verify(encoded, password)
        except (VerifyMismatchError, VerificationError, InvalidHashError):
            return False

    semaphore: asyncio.Semaphore = request.app.state.argon2_semaphore
    async with semaphore:
        return await asyncio.to_thread(verify)


async def _make_workspace(connection: asyncpg.Connection, account_id: str) -> str:
    existing = await connection.fetchval(
        "SELECT id FROM sessions WHERE account_id = $1 FOR UPDATE", account_id
    )
    if existing is not None:
        await connection.execute(
            "UPDATE sessions SET expires_at = 'infinity'::timestamptz WHERE id = $1",
            existing,
        )
        return existing

    workspace_id = str(uuid4())
    unreachable_hash = hashlib.sha256(secrets.token_bytes(32)).digest()
    await connection.execute(
        """
        INSERT INTO sessions(id, token_hash, expires_at, account_id)
        VALUES ($1, $2, 'infinity'::timestamptz, $3)
        """,
        workspace_id,
        unreachable_hash,
        account_id,
    )
    return workspace_id


async def _revoke_present_credential(
    connection: asyncpg.Connection,
    request: Request,
    config: Settings,
) -> None:
    present = request.cookies.get(config.auth_cookie_name)
    if present and 20 <= len(present) <= 128:
        await connection.execute(
            "UPDATE account_auth_credentials SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL",
            token_hash(present),
        )


async def _issue_credential(
    connection: asyncpg.Connection,
    request: Request,
    config: Settings,
    account_id: str,
) -> str:
    await _revoke_present_credential(connection, request, config)
    raw_token = secrets.token_urlsafe(32)
    await connection.execute(
        """
        INSERT INTO account_auth_credentials(id, account_id, token_hash, expires_at)
        VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 second'))
        """,
        str(uuid4()),
        account_id,
        token_hash(raw_token),
        config.auth_cookie_max_age_seconds,
    )
    return raw_token


def _set_auth_cookie(response: Response, config: Settings, raw_token: str) -> None:
    response.set_cookie(
        key=config.auth_cookie_name,
        value=raw_token,
        max_age=config.auth_cookie_max_age_seconds,
        path="/",
        httponly=True,
        secure=config.cookie_secure,
        samesite="lax",
    )


def _clear_auth_cookie(response: Response, config: Settings) -> None:
    response.delete_cookie(
        key=config.auth_cookie_name,
        path="/",
        secure=config.cookie_secure,
        httponly=True,
        samesite="lax",
    )


async def _finish_account_login(
    request: Request,
    config: Settings,
    account_id: str,
    email: str,
    *,
    category: str,
    checked_hash: str,
) -> Response:
    async with request.app.state.pool.acquire() as connection:
        async with connection.transaction():
            # A concurrent password reset must also invalidate an in-flight login.
            current_hash = await connection.fetchval(
                "SELECT password_hash FROM accounts WHERE id = $1 FOR UPDATE", account_id
            )
            if current_hash != checked_hash:
                raise HTTPException(status_code=401, detail=INVALID_CREDENTIALS)
            await _make_workspace(connection, account_id)
            raw_token = await _issue_credential(connection, request, config, account_id)
            await _clear_attempts(
                connection, request, config, email, category=category
            )

    response = Response(status_code=204)
    _set_auth_cookie(response, config, raw_token)
    return response


def _google_nonce_hash(nonce: str) -> bytes:
    return hashlib.sha256(nonce.encode("utf-8")).digest()


def _validated_google_claims(
    claims: object,
    nonce: str,
    client_id: str,
) -> tuple[str, str]:
    if not isinstance(claims, dict):
        raise HTTPException(status_code=401, detail=INVALID_GOOGLE_CREDENTIAL)
    subject = claims.get("sub")
    email = claims.get("email")
    audience = claims.get("aud")
    expires_at = claims.get("exp")
    audience_matches = (
        audience == client_id
        if isinstance(audience, str)
        else isinstance(audience, list) and client_id in audience
    )
    if (
        not isinstance(subject, str)
        or not subject
        or len(subject) > 255
        or claims.get("email_verified") is not True
        or claims.get("nonce") != nonce
        or claims.get("iss") not in {"accounts.google.com", "https://accounts.google.com"}
        or not audience_matches
        or isinstance(expires_at, bool)
        or not isinstance(expires_at, (int, float))
        or expires_at <= time.time()
    ):
        raise HTTPException(status_code=401, detail=INVALID_GOOGLE_CREDENTIAL)
    if not isinstance(email, str):
        raise HTTPException(status_code=401, detail=INVALID_GOOGLE_CREDENTIAL)
    try:
        safe_email = normalized_email(email)
    except HTTPException as exc:
        raise HTTPException(status_code=401, detail=INVALID_GOOGLE_CREDENTIAL) from exc
    return subject, safe_email


def register_auth_routes(app: FastAPI, config: Settings) -> None:
    @app.get("/api/auth")
    async def get_auth(request: Request, response: Response) -> dict[str, Any]:
        account = await resolve_account_context(request, config)
        user = (
            {
                "id": account.account_id,
                "email": account.email,
                "provider": account.provider,
                "emailVerified": account.email_verified,
            }
            if account is not None
            else None
        )
        nonce: str | None = None
        if config.google_client_id:
            nonce = secrets.token_urlsafe(32)
            async with request.app.state.pool.acquire() as connection:
                await connection.execute(
                    """
                    INSERT INTO google_nonces(nonce_hash, expires_at)
                    VALUES ($1, NOW() + ($2 * INTERVAL '1 second'))
                    """,
                    _google_nonce_hash(nonce),
                    GOOGLE_NONCE_SECONDS,
                )
            response.set_cookie(
                key=config.google_nonce_cookie_name,
                value=nonce,
                max_age=GOOGLE_NONCE_SECONDS,
                path="/",
                httponly=True,
                secure=config.cookie_secure,
                samesite="lax",
            )
        else:
            response.delete_cookie(
                key=config.google_nonce_cookie_name,
                path="/",
                secure=config.cookie_secure,
                httponly=True,
                samesite="lax",
            )
        return {
            "user": user,
            "emailLinks": config.mail_transport != "off",
            "googleClientId": config.google_client_id,
            "googleNonce": nonce,
        }

    @app.post("/api/auth/email/request", status_code=204)
    async def request_link(
        body: MailRequest, request: Request, background: BackgroundTasks
    ) -> Response:
        if config.mail_transport == "off":
            raise HTTPException(status_code=503, detail="Email delivery is disabled.")
        email = normalized_email(body.email)
        retry = await _record_attempts(request, config, email, category="email-link")
        if retry is not None:
            raise _too_many_attempts(retry)
        background.add_task(issue_link, request.app.state.pool, config, email, body.purpose)
        return Response(status_code=204, background=background)

    @app.post("/api/auth/email/confirm", status_code=204)
    async def confirm_link(body: MailConfirmation, request: Request) -> Response:
        invalid = HTTPException(status_code=400, detail="This link is invalid or expired.")
        if config.mail_transport == "off":
            raise invalid
        retry = await _record_attempts(request, config, None, category="email-confirm")
        if retry is not None:
            raise _too_many_attempts(retry)
        digest = token_hash(body.token)
        pool = request.app.state.pool
        condition = "token_hash=$1 AND purpose=$2 AND expires_at > clock_timestamp()"
        # Do not reserve an Argon2 slot or hold a database lock for arbitrary links.
        if not await pool.fetchval(
            f"SELECT TRUE FROM email_links WHERE {condition}", digest, body.purpose
        ):
            raise invalid
        encoded = await _hash_password(request, body.password)
        async with pool.acquire() as db, db.transaction():
            link = await db.fetchrow(
                f"DELETE FROM email_links WHERE {condition} RETURNING email,account_id",
                digest, body.purpose,
            )
            if link is None:
                raise invalid
            if body.purpose == "verify":
                account_id = str(uuid4())
                created = await db.fetchval(
                    """
                    INSERT INTO accounts(id,email,provider,password_hash,email_verified_at)
                    VALUES ($1,$2,'email',$3,NOW()) ON CONFLICT DO NOTHING RETURNING id
                    """, account_id, link["email"], encoded,
                )
                if not created:
                    raise invalid
                await _make_workspace(db, account_id)
                await db.execute(
                    "INSERT INTO account_preferences(account_id) VALUES ($1)", account_id
                )
            else:
                account_id = await db.fetchval(
                    """
                    UPDATE accounts SET password_hash=$3, email_verified_at=NOW()
                    WHERE id=$1 AND email=$2 AND provider='email' RETURNING id
                    """, link["account_id"], link["email"], encoded,
                )
                if not account_id:
                    raise invalid
                await db.execute(
                    """UPDATE account_auth_credentials SET revoked_at=NOW()
                       WHERE account_id=$1 AND revoked_at IS NULL""", account_id,
                )
        return Response(status_code=204)

    @app.post("/api/auth/register", status_code=204)
    async def register(body: AuthCredentialsBody, request: Request) -> Response:
        if config.mail_transport != "off":
            raise HTTPException(status_code=403, detail="Verify your email before signing up.")
        email = normalized_email(body.email)
        retry_after = await _record_attempts(
            request, config, email, category="email-register"
        )
        if retry_after is not None:
            raise _too_many_attempts(retry_after)

        encoded_password = await _hash_password(request, body.password)
        account_id = str(uuid4())
        async with request.app.state.pool.acquire() as connection:
            async with connection.transaction():
                account = await connection.fetchrow(
                    """
                    INSERT INTO accounts(id, email, provider, password_hash)
                    VALUES ($1, $2, 'email', $3)
                    ON CONFLICT DO NOTHING
                    RETURNING id
                    """,
                    account_id,
                    email,
                    encoded_password,
                )
                if account is None:
                    duplicate = True
                    raw_token = None
                else:
                    duplicate = False
                    await _make_workspace(connection, account_id)
                    await connection.execute(
                        "INSERT INTO account_preferences(account_id) VALUES ($1)", account_id
                    )
                    raw_token = await _issue_credential(
                        connection, request, config, account_id
                    )
        if duplicate or raw_token is None:
            raise HTTPException(
                status_code=409,
                detail="Unable to create an account with these credentials.",
            )
        response = Response(status_code=204)
        _set_auth_cookie(response, config, raw_token)
        return response

    @app.post("/api/auth/login", status_code=204)
    async def login(body: AuthCredentialsBody, request: Request) -> Response:
        email = normalized_email(body.email)
        retry_after = await _record_attempts(
            request, config, email, category="email-login"
        )
        if retry_after is not None:
            raise _too_many_attempts(retry_after)

        async with request.app.state.pool.acquire() as connection:
            account = await connection.fetchrow(
                """
                SELECT id, email, password_hash
                FROM accounts
                WHERE email = $1 AND provider = 'email'
                """,
                email,
            )
        if account is None:
            # Keep the missing-user path close to the same Argon2id cost as verification.
            await _hash_password(request, body.password)
            raise HTTPException(status_code=401, detail=INVALID_CREDENTIALS)
        if not await _verify_password(request, account["password_hash"], body.password):
            raise HTTPException(status_code=401, detail=INVALID_CREDENTIALS)
        return await _finish_account_login(
            request,
            config,
            account["id"],
            account["email"],
            category="email-login",
            checked_hash=account["password_hash"],
        )

    @app.post("/api/auth/google", status_code=204)
    async def google_login(body: GoogleCredentialBody, request: Request) -> Response:
        if not config.google_client_id:
            raise HTTPException(status_code=503, detail="Google sign-in is not configured.")
        retry_after = await _record_attempts(
            request, config, None, category="google", include_ip=True
        )
        if retry_after is not None:
            raise _too_many_attempts(retry_after)

        nonce = request.cookies.get(config.google_nonce_cookie_name)
        if not nonce or not 20 <= len(nonce) <= 128:
            raise HTTPException(status_code=401, detail=INVALID_GOOGLE_CREDENTIAL)
        verifier = getattr(request.app.state, "google_token_verifier", verify_google_credential)
        try:
            claims = await asyncio.to_thread(verifier, body.credential, config.google_client_id)
        except Exception as exc:
            raise HTTPException(status_code=401, detail=INVALID_GOOGLE_CREDENTIAL) from exc
        subject, email = _validated_google_claims(
            claims, nonce, config.google_client_id
        )

        retry_after = await _record_attempts(
            request, config, email, category="google", include_ip=False
        )
        if retry_after is not None:
            raise _too_many_attempts(retry_after)

        async with request.app.state.pool.acquire() as connection:
            async with connection.transaction():
                used_nonce = await connection.fetchval(
                    """
                    UPDATE google_nonces
                    SET consumed_at = NOW()
                    WHERE nonce_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
                    RETURNING nonce_hash
                    """,
                    _google_nonce_hash(nonce),
                )
                if used_nonce is None:
                    raise HTTPException(status_code=401, detail=INVALID_GOOGLE_CREDENTIAL)

                account = await connection.fetchrow(
                    "SELECT id FROM accounts WHERE google_sub = $1 FOR UPDATE", subject
                )
                if account is None:
                    account_id = str(uuid4())
                    account = await connection.fetchrow(
                        """
                        INSERT INTO accounts(id, email, provider, google_sub, email_verified_at)
                        VALUES ($1, $2, 'google', $3, NOW())
                        ON CONFLICT DO NOTHING
                        RETURNING id
                        """,
                        account_id,
                        email,
                        subject,
                    )
                    if account is None:
                        account = await connection.fetchrow(
                            "SELECT id FROM accounts WHERE google_sub = $1 FOR UPDATE", subject
                        )
                        if account is None:
                            raise HTTPException(
                                status_code=401, detail=INVALID_GOOGLE_CREDENTIAL
                            )
                        account_id = account["id"]
                    else:
                        await _make_workspace(connection, account_id)
                        await connection.execute(
                            "INSERT INTO account_preferences(account_id) VALUES ($1)", account_id
                        )
                else:
                    account_id = account["id"]
                    await connection.execute(
                        "UPDATE accounts SET email = $2 WHERE id = $1", account_id, email
                    )
                    await _make_workspace(connection, account_id)
                    await connection.execute(
                        "INSERT INTO account_preferences(account_id) VALUES ($1) ON CONFLICT DO NOTHING",
                        account_id,
                    )

                raw_token = await _issue_credential(
                    connection, request, config, account_id
                )
                await _clear_attempts(
                    connection, request, config, email, category="google"
                )

        response = Response(status_code=204)
        _set_auth_cookie(response, config, raw_token)
        response.delete_cookie(
            key=config.google_nonce_cookie_name,
            path="/",
            secure=config.cookie_secure,
            httponly=True,
            samesite="lax",
        )
        return response

    @app.post("/api/auth/logout", status_code=204)
    async def logout(body: AuthLogoutBody, request: Request) -> Response:
        del body
        present = request.cookies.get(config.auth_cookie_name)
        if present and 20 <= len(present) <= 128:
            async with request.app.state.pool.acquire() as connection:
                await connection.execute(
                    """
                    UPDATE account_auth_credentials
                    SET revoked_at = NOW()
                    WHERE token_hash = $1 AND revoked_at IS NULL
                    """,
                    token_hash(present),
                )
        response = Response(status_code=204)
        _clear_auth_cookie(response, config)
        return response

    @app.get("/api/preferences")
    async def get_preferences(request: Request) -> dict[str, Any]:
        account = await require_account_context(request, config)
        async with request.app.state.pool.acquire() as connection:
            row = await connection.fetchrow(
                """
                SELECT theme, model, voice_input_enabled, read_aloud_enabled, voice_name, voice_rate
                FROM account_preferences WHERE account_id = $1
                """,
                account.account_id,
            )
        if row is None:
            raise HTTPException(status_code=404, detail="Preferences not found.")
        return {
            "theme": row["theme"],
            "model": row["model"],
            "voiceInputEnabled": row["voice_input_enabled"],
            "readAloudEnabled": row["read_aloud_enabled"],
            "voiceName": row["voice_name"],
            "voiceRate": row["voice_rate"],
        }

    @app.patch("/api/preferences")
    async def update_preferences(
        body: PreferencesPatchBody,
        request: Request,
    ) -> dict[str, Any]:
        account = await require_account_context(request, config)
        fields = body.model_fields_set
        async with request.app.state.pool.acquire() as connection:
            row = await connection.fetchrow(
                """
                UPDATE account_preferences
                SET theme = CASE WHEN $2 THEN $3 ELSE theme END,
                    model = CASE WHEN $4 THEN $5 ELSE model END,
                    voice_input_enabled = CASE WHEN $6 THEN $7 ELSE voice_input_enabled END,
                    read_aloud_enabled = CASE WHEN $8 THEN $9 ELSE read_aloud_enabled END,
                    voice_name = CASE WHEN $10 THEN $11 ELSE voice_name END,
                    voice_rate = CASE WHEN $12 THEN $13 ELSE voice_rate END,
                    updated_at = NOW()
                WHERE account_id = $1
                RETURNING theme, model, voice_input_enabled, read_aloud_enabled, voice_name, voice_rate
                """,
                account.account_id,
                "theme" in fields,
                body.theme,
                "model" in fields,
                body.model,
                "voice_input_enabled" in fields,
                body.voice_input_enabled,
                "read_aloud_enabled" in fields,
                body.read_aloud_enabled,
                "voice_name" in fields,
                body.voice_name,
                "voice_rate" in fields,
                body.voice_rate,
            )
        if row is None:
            raise HTTPException(status_code=404, detail="Preferences not found.")
        return {
            "theme": row["theme"],
            "model": row["model"],
            "voiceInputEnabled": row["voice_input_enabled"],
            "readAloudEnabled": row["read_aloud_enabled"],
            "voiceName": row["voice_name"],
            "voiceRate": row["voice_rate"],
        }
