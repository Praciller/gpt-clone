from __future__ import annotations

import json
from collections.abc import AsyncIterator

import httpx
from openai import APIError, AsyncOpenAI, RateLimitError

from app.config import ModelTarget, Settings
from app.demo import DemoProvider
from app.errors import ProviderError
from app.gemini import stream_gemini

SYSTEM_INSTRUCTIONS = (
    "You are GPT, a helpful assistant. Answer clearly and directly in the user's language. "
    "Use Markdown when it helps. Return only the final answer; do not reveal private reasoning."
)


class LiveProvider:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._openai_clients: dict[str, AsyncOpenAI] = {}
        self._http_clients: dict[str, httpx.AsyncClient] = {}

        for target in settings.targets:
            if target.provider in {"local", "google_ai_studio"}:
                self._http_clients[target.id] = httpx.AsyncClient(
                    timeout=httpx.Timeout(target.timeout_seconds, connect=10),
                    trust_env=False,
                )
            else:
                self._openai_clients[target.id] = AsyncOpenAI(
                    api_key=target.api_key,
                    base_url=f"{target.base_url.rstrip('/')}/",
                    max_retries=0,
                    timeout=target.timeout_seconds,
                )

    async def close(self) -> None:
        for client in self._openai_clients.values():
            await client.close()
        for client in self._http_clients.values():
            await client.aclose()

    async def stream(
        self,
        target: ModelTarget,
        history: list[tuple[str, str]],
        max_output_tokens: int,
        *, image: str | None = None, pdf: str | None = None,
    ) -> AsyncIterator[str]:
        if target.provider == "google_ai_studio":
            async for text in stream_gemini(
                self._http_clients[target.id], target, SYSTEM_INSTRUCTIONS,
                history, max_output_tokens, image, pdf,
            ):
                yield text
            return
        if pdf or (image and not target.accepts_images):
            raise ProviderError(target.id)
        if target.provider == "local":
            async for delta in self._stream_local(target, history, max_output_tokens):
                yield delta
            return

        if target.api_style == "responses":
            async for delta in self._stream_responses(target, history, max_output_tokens):
                yield delta
            return

        async for delta in self._stream_chat_completions(target, history, max_output_tokens, image):
            yield delta

    async def _stream_responses(
        self,
        target: ModelTarget,
        history: list[tuple[str, str]],
        max_output_tokens: int,
    ) -> AsyncIterator[str]:
        client = self._openai_clients[target.id]
        try:
            stream = await client.responses.create(
                model=target.id,
                instructions=SYSTEM_INSTRUCTIONS,
                input=[{"role": role, "content": content} for role, content in history],
                max_output_tokens=max_output_tokens,
                store=False,
                stream=True,
            )
            async for event in stream:
                if event.type == "response.output_text.delta":
                    if event.delta:
                        yield event.delta
                elif event.type in {"response.failed", "response.incomplete", "error"}:
                    raise ProviderError(target.id)
                elif event.type == "response.completed":
                    return
            raise ProviderError(target.id)
        except ProviderError:
            raise
        except (APIError, httpx.HTTPError, TimeoutError) as exc:
            raise ProviderError(target.id) from exc

    async def _stream_chat_completions(
        self,
        target: ModelTarget,
        history: list[tuple[str, str]],
        max_output_tokens: int,
        image: str | None,
    ) -> AsyncIterator[str]:
        client = self._openai_clients[target.id]
        messages = [{"role": "system", "content": SYSTEM_INSTRUCTIONS}]
        messages.extend({"role": role, "content": content} for role, content in history)
        router = target.provider == "openrouter"
        if image:
            messages[-1] = {"role": "user", "content": [
                {"type": "text", "text": history[-1][1]},
                {"type": "image_url", "image_url": {"url": image}},
            ]}
        options = {
            "provider": {"max_price": {"prompt": 0, "completion": 0, "image": 0, "request": 0}},
            "reasoning": {"exclude": True},
        } if router else None
        finished = False
        try:
            stream = await client.chat.completions.create(
                model=target.id,
                messages=messages,
                extra_body=options,
                max_tokens=max_output_tokens,
                stream=True,
            )
            async for chunk in stream:
                if getattr(chunk, "error", None):
                    raise ProviderError(target.id)
                if not chunk.choices:
                    continue
                choice = chunk.choices[0]
                if choice.finish_reason in {"error", "content_filter"}:
                    raise ProviderError(target.id)
                finished |= choice.finish_reason in {"stop", "length"}
                content = choice.delta.content
                if isinstance(content, str) and content:
                    yield content
            if router and not finished:
                raise ProviderError(target.id)
        except RateLimitError as exc:
            raise ProviderError(target.id, 60, limited=True) from exc
        except (APIError, httpx.HTTPError, TimeoutError) as exc:
            raise ProviderError(target.id) from exc

    async def _stream_local(
        self,
        target: ModelTarget,
        history: list[tuple[str, str]],
        max_output_tokens: int,
    ) -> AsyncIterator[str]:
        messages = [{"role": "system", "content": SYSTEM_INSTRUCTIONS}]
        messages.extend({"role": role, "content": content} for role, content in history)
        payload: dict[str, object] = {
            "model": target.id,
            "messages": messages,
            "max_tokens": max_output_tokens,
            "stream": True,
        }
        if target.disable_thinking:
            payload["chat_template_kwargs"] = {"enable_thinking": False}

        client = self._http_clients[target.id]
        url = f"{target.base_url.rstrip('/')}/chat/completions"
        try:
            async with client.stream("POST", url, json=payload) as response:
                if response.status_code >= 400:
                    raise ProviderError(target.id)
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        return
                    if not data:
                        continue
                    try:
                        event = json.loads(data)
                        choices = event.get("choices") or []
                        delta = choices[0].get("delta") or {} if choices else {}
                        content = delta.get("content")
                    except (json.JSONDecodeError, TypeError, IndexError):
                        continue
                    if isinstance(content, str) and content:
                        yield content
                raise ProviderError(target.id)
        except ProviderError:
            raise
        except (httpx.HTTPError, TimeoutError) as exc:
            raise ProviderError(target.id) from exc


def create_provider(settings: Settings) -> DemoProvider | LiveProvider:
    if settings.chat_mode == "demo":
        return DemoProvider()
    return LiveProvider(settings)
