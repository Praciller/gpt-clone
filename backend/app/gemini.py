"""Streaming Google AI Studio adapter. Send attachments inline for this turn only."""
import json
from collections.abc import AsyncIterator

import httpx

from app.config import ModelTarget
from app.errors import ProviderError


async def stream_gemini(
    client: httpx.AsyncClient, target: ModelTarget, instructions: str,
    history: list[tuple[str, str]], max_tokens: int, image: str | None, pdf: str | None,
) -> AsyncIterator[str]:
    contents = [
        {"role": "model" if role == "assistant" else "user", "parts": [{"text": text}]}
        for role, text in history
    ]
    attachment = image or pdf
    if attachment:
        contents[-1]["parts"].insert(0, {"inlineData": {
            "mimeType": "image/jpeg" if image else "application/pdf",
            "data": attachment.split(",", 1)[1],
        }})
    payload = {
        "systemInstruction": {"parts": [{"text": instructions}]},
        "contents": contents,
        "generationConfig": {"maxOutputTokens": max_tokens},
    }
    url = f"{target.base_url}/models/{target.id}:streamGenerateContent?alt=sse"
    finished = False
    try:
        async with client.stream(
            "POST", url, headers={"x-goog-api-key": target.api_key}, json=payload
        ) as response:
            if response.status_code == 429:
                raise ProviderError(target.id, 60, limited=True)
            response.raise_for_status()
            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    continue
                event = json.loads(line[5:])
                if "error" in event or event.get("promptFeedback", {}).get("blockReason"):
                    raise ProviderError(target.id)
                for candidate in event.get("candidates", []):
                    reason = candidate.get("finishReason")
                    if reason:
                        if reason not in {"STOP", "MAX_TOKENS"}:
                            raise ProviderError(target.id)
                        finished = True
                    for part in candidate.get("content", {}).get("parts", []):
                        if not part.get("thought") and part.get("text"):
                            yield part["text"]
            if not finished:
                raise ProviderError(target.id)
    except (httpx.HTTPError, ValueError, TimeoutError) as exc:
        raise ProviderError(target.id) from exc
