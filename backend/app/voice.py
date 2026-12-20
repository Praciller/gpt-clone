"""Temporary, audio-only Gemini Live calls. No transcript or audio persistence."""
import asyncio
import base64
import json
import logging
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed, InvalidStatus, WebSocketException

from app.auth import resolve_account_context, token_hash
from app.config import ModelTarget, Settings
from app.errors import ApiError
from app.quotas import reserve_live_usage
from app.utils import client_ip_key, normalize_origin

logger = logging.getLogger("luma.voice")
FRAME_BYTES = 1280  # 40 ms of 16 kHz mono PCM16
CALL_BUDGET = 12_000  # a conservative reservation for three minutes of two-way audio
LANGUAGES = {"th": "Thai", "en": "English"}


async def _workspace(ws: WebSocket, config: Settings, workspace: str) -> str | None:
    account = await resolve_account_context(ws, config)
    if account:
        return account.workspace_id if workspace == account.account_id else None
    token = ws.cookies.get(config.cookie_name)
    if workspace != "guest" or not token or not 20 <= len(token) <= 128:
        return None
    return await ws.app.state.pool.fetchval(
        "SELECT id FROM sessions WHERE token_hash=$1 AND account_id IS NULL AND expires_at>NOW()",
        token_hash(token),
    )


def _setup(target: ModelTarget, language: str) -> str:
    return json.dumps({"setup": {
        "model": "models/" + target.id,
        "generationConfig": {"responseModalities": ["AUDIO"]},
        "inputAudioTranscription": {},
        "outputAudioTranscription": {},
        "systemInstruction": {"parts": [{"text": (
            f"Speak naturally in {LANGUAGES[language]} unless asked for another language. "
            "Listen before answering. Give concise spoken answers. Ask if speech is unclear."
        )}]},
    }})


async def _microphone(ws: WebSocket, upstream: ClientConnection) -> int:
    loop = asyncio.get_running_loop()
    # Allow a short network burst but never let a client upload arbitrary files at line speed.
    next_frame = loop.time()
    while True:
        message = await ws.receive()
        if message["type"] == "websocket.disconnect":
            return 1000
        data = message.get("bytes")
        now = loop.time()
        if not data or len(data) != FRAME_BYTES or next_frame > now + 1:
            return 1008
        next_frame = max(now, next_frame) + 0.04
        await upstream.send(json.dumps({"realtimeInput": {"audio": {
            "mimeType": "audio/pcm;rate=16000", "data": base64.b64encode(data).decode("ascii"),
        }}}))


async def _speaker(ws: WebSocket, upstream: ClientConnection) -> int:
    while True:
        event = json.loads(await upstream.recv())
        if "error" in event:
            return 4429 if event["error"].get("code") == 429 else 1011
        content = event.get("serverContent", {})
        if content.get("interrupted"):
            await ws.send_json({"type": "interrupted"})
        for key, kind in (("inputTranscription", "input"), ("outputTranscription", "output")):
            if text := content.get(key, {}).get("text"):
                await ws.send_json({"type": kind, "text": text})
        if not content.get("interrupted"):
            for part in content.get("modelTurn", {}).get("parts", []):
                audio = part.get("inlineData", {})
                if audio.get("mimeType", "").startswith("audio/pcm") and audio.get("data"):
                    await ws.send_bytes(base64.b64decode(audio["data"], validate=True))
        if content.get("turnComplete"):
            await ws.send_json({"type": "turn"})


async def _relay(ws: WebSocket, target: ModelTarget, language: str) -> int:
    async with connect(
        target.base_url, additional_headers={"x-goog-api-key": target.api_key},
        open_timeout=8, close_timeout=1, compression=None,
    ) as upstream:
        await upstream.send(_setup(target, language))
        hello = json.loads(await asyncio.wait_for(upstream.recv(), 8))
        if "setupComplete" not in hello:
            return 4429 if hello.get("error", {}).get("code") == 429 else 1011
        await ws.send_json({"type": "ready", "seconds": target.timeout_seconds})
        tasks = [asyncio.create_task(f(ws, upstream)) for f in (_microphone, _speaker)]
        try:
            done, _ = await asyncio.wait(
                tasks, timeout=target.timeout_seconds, return_when=asyncio.FIRST_COMPLETED,
            )
            return next(iter(done)).result() if done else 4408
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


async def _call(ws: WebSocket, config: Settings, target: ModelTarget) -> int:
    start: Any = await asyncio.wait_for(ws.receive_json(), 8)
    if (not isinstance(start, dict) or start.get("consent") is not True
            or start.get("language") not in ("th", "en")):
        return 1008
    session = await _workspace(ws, config, start.get("workspace"))
    if not session:
        return 4401
    calls = ws.app.state.voice_calls
    if session in calls or len(calls) >= 3:
        return 4423
    calls.add(session)
    try:
        async with ws.app.state.pool.acquire() as connection, connection.transaction():
            await reserve_live_usage(
                connection, config, session, client_ip_key(ws, config), target, CALL_BUDGET,
            )
        return await _relay(ws, target, start["language"])
    finally:
        calls.discard(session)


async def voice_call(ws: WebSocket) -> None:
    config: Settings = ws.app.state.settings
    scheme = ws.headers.get("x-forwarded-proto") if config.trust_proxy_headers else None
    scheme = scheme or ("https" if ws.url.scheme == "wss" else "http")
    expected = normalize_origin(config.app_origin or f"{scheme}://{ws.headers.get('host', '')}")
    if not config.voice_target or not expected or normalize_origin(ws.headers.get("origin")) != expected:
        await ws.close()
        return

    await ws.accept()
    try:
        code = await _call(ws, config, config.voice_target)
    except WebSocketDisconnect:
        return
    except (ValueError, KeyError):
        code = 1008
    except ApiError:
        code = 4429
    except InvalidStatus as exc:
        code = 4429 if exc.response.status_code == 429 else 1011
    except ConnectionClosed as exc:
        reason = exc.rcvd.reason.lower() if exc.rcvd else ""
        code = 4429 if any(x in reason for x in ("quota", "exhausted", "rate limit")) else 1011
    except (WebSocketException, OSError, TimeoutError):
        code = 1011
    except Exception as exc:
        logger.error("Voice call failed: %s", type(exc).__name__)
        code = 1011
    if code != 1000:
        await ws.close(code)
