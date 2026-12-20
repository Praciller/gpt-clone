from __future__ import annotations

from typing import Any


class ApiError(Exception):
    def __init__(
        self,
        status_code: int,
        detail: str,
        *,
        scope: str | None = None,
        retry_after_seconds: int | None = None,
        model: str | None = None,
    ) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail
        self.scope = scope
        self.retry_after_seconds = retry_after_seconds
        self.model = model

    def payload(self) -> dict[str, Any]:
        result: dict[str, Any] = {"detail": self.detail}
        if self.scope is not None:
            result["scope"] = self.scope
        if self.retry_after_seconds is not None:
            result["retryAfterSeconds"] = self.retry_after_seconds
        if self.model is not None:
            result["model"] = self.model
        return result


class ProviderError(Exception):
    def __init__(self, model: str, retry_after_seconds: int = 30, *, limited: bool = False):
        self.limited = limited
        super().__init__("The selected model is temporarily unavailable.")
        self.model = model
        self.retry_after_seconds = retry_after_seconds
