from __future__ import annotations

import hashlib
from dataclasses import dataclass

from email_validator import EmailNotValidError, validate_email
from fastapi import HTTPException, Request
from starlette.requests import HTTPConnection

from app.config import Settings


@dataclass(frozen=True, slots=True)
class AccountContext:
    account_id: str
    email: str
    provider: str
    workspace_id: str
    email_verified: bool


def normalized_email(value: str) -> str:
    try:
        info = validate_email(
            value.strip(),
            check_deliverability=False,
            allow_smtputf8=False,
        )
    except EmailNotValidError as exc:
        raise HTTPException(status_code=422, detail="Email address is invalid.") from exc
    normalized = info.normalized.casefold()
    if len(normalized) > 254:
        raise HTTPException(status_code=422, detail="Email address is invalid.")
    return normalized


def token_hash(token: str) -> bytes:
    return hashlib.sha256(token.encode("utf-8")).digest()


async def resolve_account_context(request: HTTPConnection, config: Settings) -> AccountContext | None:
    if getattr(request.state, "account_context_loaded", False):
        return request.state.account_context

    request.state.account_context_loaded = True
    request.state.account_context = None
    token = request.cookies.get(config.auth_cookie_name)
    if not token or not 20 <= len(token) <= 128:
        return None

    async with request.app.state.pool.acquire() as connection:
        row = await connection.fetchrow(
            """
            SELECT a.id AS account_id, a.email, a.provider, s.id AS workspace_id,
                   a.email_verified_at IS NOT NULL AS email_verified
            FROM account_auth_credentials c
            JOIN accounts a ON a.id = c.account_id
            JOIN sessions s ON s.account_id = a.id
            WHERE c.token_hash = $1 AND c.revoked_at IS NULL AND c.expires_at > NOW()
            """,
            token_hash(token),
        )
    if row is None:
        return None
    context = AccountContext(
        account_id=row["account_id"],
        email=row["email"],
        provider=row["provider"],
        workspace_id=row["workspace_id"],
        email_verified=row["email_verified"],
    )
    request.state.account_context = context
    return context


def verify_workspace_header(request: Request, expected: str) -> None:
    supplied = request.headers.get("x-workspace")
    if supplied is not None and supplied != expected:
        raise HTTPException(status_code=409, detail="Workspace changed. Reload to continue.")


async def require_account_context(request: Request, config: Settings) -> AccountContext:
    account = await resolve_account_context(request, config)
    verify_workspace_header(
        request,
        account.account_id if account is not None else "guest",
    )
    if account is None:
        raise HTTPException(status_code=401, detail="Sign-in required.")
    return account
