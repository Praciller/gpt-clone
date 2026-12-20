from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit


def _env_bool(name: str, default: bool) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int, *, minimum: int, maximum: int) -> int:
    value = os.getenv(name)
    if value is None:
        return default
    try:
        parsed = int(value)
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer") from exc
    if not minimum <= parsed <= maximum:
        raise ValueError(f"{name} must be between {minimum} and {maximum}")
    return parsed


def _read_secret(name: str) -> str | None:
    direct = os.getenv(name)
    if direct and direct.strip():
        return direct.strip()
    file_path = os.getenv(f"{name}_FILE")
    if file_path:
        value = Path(file_path).read_text(encoding="utf-8").strip()
        return value or None
    return None


@dataclass(frozen=True, slots=True)
class ModelTarget:
    id: str
    provider: str
    api_key: str | None = field(repr=False)
    base_url: str
    api_style: str
    timeout_seconds: int
    disable_thinking: bool
    accepts_images: bool = False

    def output_limit(self, default: int) -> int:
        return 768 if self.provider in {"openrouter", "google_ai_studio"} else default


# Only explicit, free variants. Pin the endpoint so a custom base URL cannot receive this key.
FREE_ROUTER_MODELS = {
    "nvidia/nemotron-3.5-lightning:free": False,
    "liquid/lfm-3-1.7b:free": False,
    "google/gemma-4-26b-a4b-it:free": True,
    "google/gemma-4-31b-it:free": True,
    "nvidia/nemotron-3.5-super-vl:free": True,
}


def free_router_targets() -> tuple[ModelTarget, ...]:
    names = [s.strip() for s in os.getenv("OPENROUTER_FREE_MODELS", "").split(",") if s.strip()]
    if not names:
        return ()
    if len(set(names)) != len(names) or any(name not in FREE_ROUTER_MODELS for name in names):
        raise ValueError("Choose unique free models from FREE_ROUTER_MODELS")
    key = _read_secret("OPENROUTER_API_KEY")
    if not key:
        raise ValueError("OPENROUTER_API_KEY is required for OpenRouter models")
    return tuple(
        ModelTarget(
            id=name, provider="openrouter", api_key=key, base_url="https://openrouter.ai/api/v1",
            api_style="chat_completions", timeout_seconds=60, disable_thinking=False,
            accepts_images=FREE_ROUTER_MODELS[name],
        )
        for name in names
    )


@dataclass(frozen=True, slots=True)
class Settings:
    database_url: str
    chat_mode: str
    targets: tuple[ModelTarget, ...]
    cookie_name: str
    cookie_secure: bool
    cookie_max_age_seconds: int
    auth_cookie_name: str
    auth_cookie_max_age_seconds: int
    google_nonce_cookie_name: str
    google_client_id: str | None
    app_origin: str | None
    trust_proxy_headers: bool
    pool_min_size: int
    pool_max_size: int
    max_input_chars: int
    max_context_budget: int
    max_output_tokens: int
    session_requests_per_minute: int
    session_requests_per_day: int
    global_live_requests_per_day: int
    model_live_requests_per_day: int
    session_live_requests_per_model_per_day: int
    ip_live_requests_per_day: int
    global_live_tokens_per_day: int
    model_live_tokens_per_day: int
    session_live_tokens_per_model_per_day: int
    ip_live_tokens_per_day: int
    local_max_active_total: int
    local_max_active_per_model: int
    mail_transport: str = "off"
    mail_origin: str = ""
    mail_from: str = ""
    resend_key: str | None = field(default=None, repr=False)
    mail_daily_limit: int = 90
    voice_target: ModelTarget | None = None

    @classmethod
    def from_env(cls) -> "Settings":
        mode = os.getenv("CHAT_MODE", "demo").strip().lower()
        if mode not in {"demo", "live"}:
            raise ValueError("CHAT_MODE must be 'demo' or 'live'")

        defaults = {
            "openai": ("OPENAI_API_KEY", "https://api.openai.com/v1", "gpt-6-luna", "responses"),
            "groq": (
                "GROQ_API_KEY",
                "https://api.groq.com/openai/v1",
                "llama-3.3-70b-versatile",
                "chat_completions",
            ),
            "gemini": (
                "GEMINI_API_KEY",
                "https://generativelanguage.googleapis.com/v1beta/openai/",
                "gemini-3.5-flash-lite",
                "chat_completions",
            ),
            "local": ("", "http://llm:8080/v1", "Qwen3-1.7B", "chat_completions"),
            "custom": ("AI_API_KEY", "", "", "chat_completions"),
        }

        def make_target(
            *,
            prefix: str,
            provider: str,
            model_override: str | None = None,
            base_override: str | None = None,
            key_override: str | None = None,
            style_override: str | None = None,
        ) -> ModelTarget:
            if provider not in defaults:
                raise ValueError("AI_PROVIDER must be openai, groq, gemini, local, or custom")
            key_name, default_base, default_model, default_style = defaults[provider]
            model_env = os.getenv(f"{prefix}MODEL")
            if prefix == "AI_" and provider == "openai":
                model_env = model_env or os.getenv("OPENAI_MODEL")
            model = (model_override or model_env or default_model).strip()
            base_url = (base_override or os.getenv(f"{prefix}BASE_URL", default_base)).strip().rstrip("/")
            style = (style_override or os.getenv(f"{prefix}API_STYLE", default_style)).strip().lower()
            if style not in {"responses", "chat_completions"}:
                raise ValueError(f"{prefix}API_STYLE must be 'responses' or 'chat_completions'")

            if key_override is not None:
                api_key = key_override
            elif provider == "local":
                api_key = None
            else:
                api_key = _read_secret(key_name)

            if mode == "live":
                if not model:
                    raise ValueError(f"{prefix}MODEL is required for this provider")
                if not base_url:
                    raise ValueError(f"{prefix}BASE_URL is required for this provider")
                if provider != "local" and not api_key:
                    raise ValueError(f"A key for AI_PROVIDER={provider} is required in live mode")

            default_timeout = 180 if provider == "local" else 90
            default_disable_thinking = provider == "local"
            return ModelTarget(
                id=model,
                provider=provider,
                api_key=api_key,
                base_url=base_url,
                api_style=style,
                timeout_seconds=_env_int(
                    f"{prefix}UPSTREAM_TIMEOUT_SECONDS",
                    default_timeout,
                    minimum=5,
                    maximum=300,
                ),
                disable_thinking=_env_bool(
                    f"{prefix}DISABLE_THINKING", default_disable_thinking
                ),
            )

        provider = os.getenv("AI_PROVIDER", "openai").strip().lower()
        primary = make_target(prefix="AI_", provider=provider)
        fallback_model = os.getenv("AI_FALLBACK_MODEL", "").strip()
        fallback: ModelTarget | None = None
        if fallback_model:
            fallback_provider = os.getenv("AI_FALLBACK_PROVIDER", provider).strip().lower()
            fallback_key = _read_secret("AI_FALLBACK_API_KEY")
            if fallback_provider == provider and fallback_key is None:
                fallback_key = primary.api_key
            fallback = make_target(
                prefix="AI_FALLBACK_",
                provider=fallback_provider,
                model_override=fallback_model,
                base_override=os.getenv("AI_FALLBACK_BASE_URL") or None,
                key_override=fallback_key,
                style_override=os.getenv("AI_FALLBACK_API_STYLE") or None,
            )
            if fallback.id == primary.id:
                raise ValueError("AI_FALLBACK_MODEL must differ from AI_MODEL")

        targets = (primary, fallback) if fallback else (primary,)
        if mode == "live":
            targets += free_router_targets()
            if _env_bool("GEMINI_VISION_ENABLED", False):
                key = _read_secret("GEMINI_API_KEY")
                if not key:
                    raise ValueError("GEMINI_API_KEY is required for Gemini vision")
                targets += (ModelTarget(
                    id="gemini-3.5-flash-lite", provider="google_ai_studio", api_key=key,
                    base_url="https://generativelanguage.googleapis.com/v1beta",
                    api_style="generate_content", timeout_seconds=75, disable_thinking=False,
                    accepts_images=True,
                ),)
            if len({target.id for target in targets}) != len(targets):
                raise ValueError("Configured model IDs must be unique")
        local_targets = any(target.provider == "local" for target in targets)
        default_context_budget = 3_500 if local_targets else 24_000
        default_output = 256 if local_targets else 512
        max_output_tokens = _env_int(
            "MAX_OUTPUT_TOKENS", default_output, minimum=64, maximum=256 if local_targets else 2_048
        )
        max_input_chars = _env_int("MAX_INPUT_CHARS", 8_000, minimum=100, maximum=50_000)
        context_env = "MAX_CONTEXT_BYTES" if local_targets else "MAX_CONTEXT_CHARS"
        max_context_budget = _env_int(
            context_env, default_context_budget, minimum=1_000, maximum=100_000
        )
        if local_targets:
            max_context_budget = min(max_context_budget, 3_500)
            max_output_tokens = min(max_output_tokens, 256)

        mail_transport = os.getenv("EMAIL_TRANSPORT", "off").strip()
        mail_origin = os.getenv("EMAIL_PUBLIC_ORIGIN", "").strip().rstrip("/")
        mail_from = os.getenv("EMAIL_FROM", "").strip()
        resend_key = _read_secret("RESEND_API_KEY")
        if mail_transport not in {"off", "mailpit", "resend"}:
            raise ValueError("Unknown EMAIL_TRANSPORT")
        if mail_transport != "off":
            origin = urlsplit(mail_origin)
            if (not origin.hostname or origin.username or origin.password or origin.path
                    or origin.query or origin.fragment or not mail_from):
                raise ValueError("Set EMAIL_PUBLIC_ORIGIN and EMAIL_FROM")
            if mail_transport == "resend" and (not resend_key or origin.scheme != "https"):
                raise ValueError("Resend requires an API key and HTTPS origin")
            if mail_transport == "mailpit" and (
                mode != "demo" or origin.hostname not in {"localhost", "127.0.0.1"}
                or origin.scheme != "http"
            ):
                raise ValueError("Mailpit is restricted to the local demo")
        voice_target = None
        if mode == "live" and _env_bool("GEMINI_LIVE_ENABLED", False):
            key = _read_secret("GEMINI_API_KEY")
            if not key:
                raise ValueError("GEMINI_API_KEY is required for Gemini Live")
            voice_target = ModelTarget(
                id="gemini-live-1", provider="google_ai_studio", api_key=key,
                base_url="wss://generativelanguage.googleapis.com/ws/"
                         "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
                api_style="live", timeout_seconds=180, disable_thinking=False,
            )
        return cls(
            voice_target=voice_target,
            mail_transport=mail_transport,
            mail_origin=mail_origin,
            mail_from=mail_from,
            resend_key=resend_key,
            mail_daily_limit=_env_int("EMAIL_DAILY_LIMIT", 90, minimum=1, maximum=10000),
            database_url=os.getenv(
                "DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/luma_chat"
            ),
            chat_mode=mode,
            targets=targets,
            cookie_name=os.getenv("SESSION_COOKIE_NAME", "luma_session"),
            cookie_secure=_env_bool("COOKIE_SECURE", False),
            cookie_max_age_seconds=_env_int(
                "SESSION_MAX_AGE_SECONDS", 2_592_000, minimum=60, maximum=31_536_000
            ),
            auth_cookie_name=os.getenv("AUTH_COOKIE_NAME", "luma_auth").strip() or "luma_auth",
            auth_cookie_max_age_seconds=_env_int(
                "AUTH_COOKIE_MAX_AGE_SECONDS", 2_592_000, minimum=60, maximum=31_536_000
            ),
            google_nonce_cookie_name=os.getenv(
                "GOOGLE_NONCE_COOKIE_NAME", "luma_google_nonce"
            ).strip() or "luma_google_nonce",
            google_client_id=os.getenv("GOOGLE_CLIENT_ID", "").strip() or None,
            app_origin=os.getenv("APP_ORIGIN") or None,
            trust_proxy_headers=_env_bool("TRUST_PROXY_HEADERS", False),
            pool_min_size=_env_int("DB_POOL_MIN_SIZE", 1, minimum=1, maximum=20),
            pool_max_size=_env_int("DB_POOL_MAX_SIZE", 10, minimum=1, maximum=50),
            max_input_chars=max_input_chars,
            max_context_budget=max_context_budget,
            max_output_tokens=max_output_tokens,
            session_requests_per_minute=_env_int(
                "SESSION_REQUESTS_PER_MINUTE", 8, minimum=1, maximum=120
            ),
            session_requests_per_day=_env_int(
                "SESSION_REQUESTS_PER_DAY", 300 if mode == "live" else 120, minimum=1, maximum=10_000
            ),
            global_live_requests_per_day=_env_int(
                "GLOBAL_LIVE_REQUESTS_PER_DAY", 1_500, minimum=1, maximum=100_000
            ),
            model_live_requests_per_day=_env_int(
                "MODEL_LIVE_REQUESTS_PER_DAY", 750, minimum=1, maximum=100_000
            ),
            session_live_requests_per_model_per_day=_env_int(
                "SESSION_LIVE_REQUESTS_PER_MODEL_PER_DAY", 100, minimum=1, maximum=1_000
            ),
            ip_live_requests_per_day=_env_int(
                "IP_LIVE_REQUESTS_PER_DAY", 300, minimum=1, maximum=10_000
            ),
            global_live_tokens_per_day=_env_int(
                "GLOBAL_LIVE_TOKENS_PER_DAY", 6_000_000, minimum=512, maximum=100_000_000
            ),
            model_live_tokens_per_day=_env_int(
                "MODEL_LIVE_TOKENS_PER_DAY", 3_000_000, minimum=512, maximum=50_000_000
            ),
            session_live_tokens_per_model_per_day=_env_int(
                "SESSION_LIVE_TOKENS_PER_MODEL_PER_DAY", 400_000, minimum=512, maximum=5_000_000
            ),
            ip_live_tokens_per_day=_env_int(
                "IP_LIVE_TOKENS_PER_DAY", 1_200_000, minimum=512, maximum=10_000_000
            ),
            local_max_active_total=_env_int(
                "LOCAL_MAX_ACTIVE_TOTAL", 2, minimum=1, maximum=2
            ),
            local_max_active_per_model=_env_int(
                "LOCAL_MAX_ACTIVE_PER_MODEL", 1, minimum=1, maximum=2
            ),
        )

    @property
    def model_ids(self) -> list[str]:
        if self.chat_mode == "demo":
            return ["GPT Demo"]
        return [target.id for target in self.targets]

    @property
    def primary_model(self) -> str:
        return self.model_ids[0]

    def target_for(self, model: str) -> ModelTarget | None:
        return next((target for target in self.targets if target.id == model), None)
