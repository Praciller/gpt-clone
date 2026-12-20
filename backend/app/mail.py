"""Transactional mail. Raw links live only in memory and in the recipient's email."""
from __future__ import annotations

import asyncio
import logging
import secrets
import smtplib
from email.message import EmailMessage
from uuid import uuid4

import asyncpg
import httpx

from app.auth import token_hash
from app.config import Settings

logger = logging.getLogger(__name__)


def _capture_locally(sender: str, address: str, subject: str, text: str) -> None:
    message = EmailMessage()
    message["From"] = sender
    message["To"] = address
    message["Subject"] = subject
    message.set_content(text)
    with smtplib.SMTP("mailpit", 1025, timeout=8) as smtp:
        smtp.send_message(message)


async def deliver(config: Settings, address: str, subject: str, text: str) -> None:
    if config.mail_transport == "mailpit":
        await asyncio.to_thread(_capture_locally, config.mail_from, address, subject, text)
        return
    if config.mail_transport != "resend":
        raise RuntimeError("Mail delivery is disabled")
    headers = {
        "Authorization": f"Bearer {config.resend_key}",
        "Idempotency-Key": str(uuid4()),
    }
    body = {"from": config.mail_from, "to": [address], "subject": subject, "text": text}
    async with httpx.AsyncClient(timeout=10) as client:
        for attempt in range(3):
            try:
                response = await client.post("https://api.resend.com/emails", headers=headers, json=body)
                if response.status_code < 500 and response.status_code != 429:
                    response.raise_for_status()
                    return
            except httpx.TransportError:
                if attempt == 2:
                    raise
            if attempt == 2:
                raise RuntimeError("Mail delivery failed")
            await asyncio.sleep(2 ** attempt)


async def issue_link(pool: asyncpg.Pool, config: Settings, email: str, purpose: str) -> None:
    # Run after returning the same response for existing and unknown addresses.
    signup = purpose == "verify"
    raw = secrets.token_urlsafe(32)
    digest = token_hash(raw)
    try:
        async with pool.acquire() as db, db.transaction():
            account_id = await db.fetchval(
                "SELECT id FROM accounts WHERE email=$1 AND provider='email'", email
            )
            if (account_id is not None) == signup:
                return
            reserved = await db.fetchval(
                """
                INSERT INTO email_links(token_hash,email,purpose,account_id,expires_at)
                VALUES ($1,$2,$3,$4,NOW()+INTERVAL '15 minutes')
                ON CONFLICT (email,purpose) DO UPDATE
                SET token_hash=EXCLUDED.token_hash, account_id=EXCLUDED.account_id,
                    created_at=NOW(), expires_at=EXCLUDED.expires_at
                WHERE email_links.created_at <= NOW()-INTERVAL '60 seconds'
                RETURNING TRUE
                """, digest, email, purpose, account_id,
            )
            if not reserved:
                return
            available = await db.fetchval(
                """
                INSERT INTO mail_usage(day,reserved) VALUES ((NOW() AT TIME ZONE 'UTC')::date,1)
                ON CONFLICT (day) DO UPDATE SET reserved=mail_usage.reserved+1
                WHERE mail_usage.reserved < $1 RETURNING TRUE
                """, config.mail_daily_limit,
            )
            if not available:
                raise RuntimeError("Mail quota reached")

        action = "Verify your email" if signup else "Reset your password"
        link = f"{config.mail_origin}/account/email#{purpose}={raw}"
        message = (
            f"{action} for GPT Dream Chat\n\n"
            f"Open this link to choose your password. It works once and expires in 15 minutes.\n\n"
            f"{link}\n\n"
            "If you did not request this email, ignore it. Never share this link."
        )
        await deliver(config, email, f"{action} · GPT Dream Chat", message)
    except Exception as exc:
        # Provider exceptions can contain the address or message body.
        logger.error("Account mail failed (%s, %s)", purpose, type(exc).__name__)
