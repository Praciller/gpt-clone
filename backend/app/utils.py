from __future__ import annotations

import hashlib
import ipaddress
import json
import re
from datetime import UTC, datetime
from urllib.parse import urlsplit

from starlette.requests import HTTPConnection

from app.config import Settings
from app.models import TurnBody


def utc_iso(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def client_ip_key(request: HTTPConnection, settings: Settings) -> str:
    candidate: str | None = None
    if settings.trust_proxy_headers:
        forwarded = request.headers.get("x-forwarded-for", "")
        if forwarded:
            candidate = forwarded.split(",", 1)[0].strip()
    if not candidate and request.client is not None:
        candidate = request.client.host
    if candidate:
        try:
            candidate = ipaddress.ip_address(candidate).compressed
        except ValueError:
            candidate = "unknown"
    else:
        candidate = "unknown"
    return hashlib.sha256(candidate.encode("utf-8")).hexdigest()


def request_hash(body: TurnBody, requested_model: str) -> str:
    value = {
        "content": body.content,
        "model": requested_model,
        "regenerate": body.regenerate,
        **({"keepForVoice": True} if body.keep_for_voice else {}),
        **({"image": body.image} if body.image else {}),
        **({"pdf": body.pdf} if body.pdf else {}),
    }
    canonical = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def request_title(content: str) -> str:
    normalized = re.sub(r"\s+", " ", content).strip()
    if len(normalized) > 60:
        return normalized[:59].rstrip() + "…"
    return normalized or "New chat"


def normalize_origin(raw: str | None) -> str | None:
    if not raw:
        return None
    try:
        parsed = urlsplit(raw.strip())
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            return None
        if parsed.username or parsed.password or parsed.path not in {"", "/"}:
            return None
        if parsed.query or parsed.fragment:
            return None
        host = parsed.hostname.lower()
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        port = parsed.port
        if port and not (parsed.scheme == "http" and port == 80) and not (
            parsed.scheme == "https" and port == 443
        ):
            host = f"{host}:{port}"
        return f"{parsed.scheme.lower()}://{host}"
    except ValueError:
        return None


def uses_local_context(settings: Settings) -> bool:
    return any(target.provider == "local" for target in settings.targets)


def text_budget_size(text: str, settings: Settings) -> int:
    return len(text.encode("utf-8")) if uses_local_context(settings) else len(text)


def tail_within_budget(text: str, budget: int, settings: Settings) -> str:
    if not uses_local_context(settings):
        return text[-budget:]
    result: list[str] = []
    used = 0
    for character in reversed(text):
        size = len(character.encode("utf-8"))
        if used + size > budget:
            break
        result.append(character)
        used += size
    return "".join(reversed(result))
