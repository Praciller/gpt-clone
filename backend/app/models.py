from __future__ import annotations

import base64
import binascii
from typing import Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictStr,
    UUID4,
    field_validator,
    model_validator,
)


def _trimmed_text(value: object, field: str, maximum: int) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field} must be a string")
    result = value.strip()
    if "\x00" in result:
        raise ValueError(f"{field} contains an invalid character")
    if len(result) > maximum:
        raise ValueError(f"{field} must be at most {maximum} characters")
    return result


class ProfilePatchBody(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    display_name: str | None = Field(default=None, alias="displayName")
    nickname: str | None = None
    custom_instructions: str | None = Field(default=None, alias="customInstructions")

    @field_validator("display_name", mode="before")
    @classmethod
    def normalize_display_name(cls, value: object) -> str:
        return _trimmed_text(value, "displayName", 48)

    @field_validator("nickname", mode="before")
    @classmethod
    def normalize_nickname(cls, value: object) -> str:
        return _trimmed_text(value, "nickname", 32)

    @field_validator("custom_instructions", mode="before")
    @classmethod
    def normalize_custom_instructions(cls, value: object) -> str:
        return _trimmed_text(value, "customInstructions", 300)

    @model_validator(mode="after")
    def reject_null_fields(self) -> "ProfilePatchBody":
        if not self.model_fields_set:
            raise ValueError("at least one field is required")
        for field in self.model_fields_set:
            if getattr(self, field) is None:
                raise ValueError(f"{field} must be a string")
        return self


class ProjectBody(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    name: str

    @field_validator("name", mode="before")
    @classmethod
    def normalize_name(cls, value: object) -> str:
        return _trimmed_text(value, "name", 60)

    @model_validator(mode="after")
    def name_has_content(self) -> "ProjectBody":
        if not self.name:
            raise ValueError("name must not be empty")
        return self


class CreateConversationBody(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    project_id: str | None = Field(default=None, alias="projectId")
    temporary: StrictBool = False

    @field_validator("project_id", mode="before")
    @classmethod
    def validate_project_id(cls, value: object) -> str | None:
        if value is None:
            return None
        if not isinstance(value, str) or len(value) > 64 or "\x00" in value:
            raise ValueError("projectId is invalid")
        return value

    @model_validator(mode="after")
    def temporary_is_unfiled(self) -> "CreateConversationBody":
        if self.temporary and self.project_id is not None:
            raise ValueError("temporary conversations cannot belong to a project")
        return self


class UpdateConversationBody(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    title: str | None = None
    pinned: StrictBool | None = None
    archived: StrictBool | None = None
    project_id: str | None = Field(default=None, alias="projectId")

    @field_validator("title", mode="before")
    @classmethod
    def normalize_title(cls, value: object) -> str | None:
        if value is None:
            return None
        return _trimmed_text(value, "title", 120)

    @field_validator("project_id", mode="before")
    @classmethod
    def validate_project_id(cls, value: object) -> str | None:
        if value is None:
            return None
        if not isinstance(value, str) or len(value) > 64 or "\x00" in value:
            raise ValueError("projectId is invalid")
        return value

    @model_validator(mode="after")
    def validate_partial_update(self) -> "UpdateConversationBody":
        if not self.model_fields_set:
            raise ValueError("at least one field is required")
        for field in self.model_fields_set:
            value = getattr(self, field)
            if field in {"title", "pinned", "archived"} and value is None:
                raise ValueError(f"{field} cannot be null")
        if self.title is not None:
            if not self.title:
                raise ValueError("title must not be empty")
        return self


class TurnBody(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    client_turn_id: UUID4 = Field(alias="clientTurnId")
    content: str | None = Field(default=None, max_length=8_000)
    regenerate: bool = False
    model: str | None = Field(default=None, min_length=1, max_length=120)
    image: StrictStr | None = Field(default=None, max_length=600_000, repr=False)
    pdf: StrictStr | None = Field(default=None, max_length=5_333_364, repr=False)
    gemini_consent: StrictBool = Field(default=False, alias="geminiConsent")
    keep_for_voice: StrictBool = Field(default=False, alias="keepForVoice")

    @field_validator("pdf")
    @classmethod
    def check_inline_pdf(cls, value: str | None) -> str | None:
        if value is None:
            return None
        prefix = "data:application/pdf;base64,"
        if not value.startswith(prefix):
            raise ValueError("Only inline PDF documents are accepted")
        try:
            data = base64.b64decode(value[len(prefix):], validate=True)
        except (ValueError, binascii.Error) as exc:
            raise ValueError("Invalid PDF encoding") from exc
        if (len(data) > 4_000_000 or not data.startswith(b"%PDF-")
                or b"%%EOF" not in data[-1024:] or b"/Encrypt" in data):
            raise ValueError("Choose an unencrypted PDF up to 4 MB")
        return value

    @field_validator("image")
    @classmethod
    def check_inline_image(cls, value: str | None) -> str | None:
        if value is None:
            return None
        prefix = "data:image/jpeg;base64,"
        if not value.startswith(prefix):
            raise ValueError("Only inline JPEG images are accepted")
        try:
            data = base64.b64decode(value[len(prefix):], validate=True)
        except (ValueError, binascii.Error) as exc:
            raise ValueError("Invalid image encoding") from exc
        if not data.startswith(bytes.fromhex("ffd8ff")) or not data.endswith(bytes.fromhex("ffd9")):
            raise ValueError("Invalid JPEG")
        return value

    @model_validator(mode="after")
    def validate_turn_shape(self) -> "TurnBody":
        if self.content is not None and "\x00" in self.content:
            raise ValueError("content contains an invalid character")
        if self.image and self.pdf:
            raise ValueError("One attachment per message")
        if self.regenerate:
            if self.image or self.pdf:
                raise ValueError("Send attachments in a new turn")
            if self.content is not None and self.content.strip():
                raise ValueError("regenerate requests must not include content")
        elif self.content is None or not self.content.strip():
            raise ValueError("content is required for a new turn")
        return self


class StopBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AuthCredentialsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: StrictStr = Field(min_length=3, max_length=320)
    password: StrictStr = Field(min_length=12, max_length=128)

    @field_validator("email", mode="before")
    @classmethod
    def email_is_bounded_text(cls, value: object) -> str:
        if not isinstance(value, str) or "\x00" in value:
            raise ValueError("email is invalid")
        return value


class MailRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: StrictStr = Field(min_length=3, max_length=320)
    purpose: Literal["verify", "reset"]


class MailConfirmation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: StrictStr = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    purpose: Literal["verify", "reset"]
    password: StrictStr = Field(min_length=12, max_length=128)


class GoogleCredentialBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    credential: StrictStr = Field(min_length=20, max_length=8192)


class AuthLogoutBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


class PreferencesPatchBody(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    theme: Literal["dark", "light", "system"] | None = None
    model: str | None = Field(default=None, max_length=120)
    voice_input_enabled: StrictBool | None = Field(default=None, alias="voiceInputEnabled")
    read_aloud_enabled: StrictBool | None = Field(default=None, alias="readAloudEnabled")
    voice_name: str | None = Field(default=None, alias="voiceName", max_length=120)
    voice_rate: float | None = Field(default=None, alias="voiceRate", ge=0.75, le=1.25)

    @field_validator("model", "voice_name", mode="before")
    @classmethod
    def preference_text_is_bounded(cls, value: object, info) -> str | None:
        if value is None:
            return None
        maximum = 120
        return _trimmed_text(value, info.field_name, maximum)

    @field_validator("voice_rate", mode="before")
    @classmethod
    def voice_rate_is_numeric(cls, value: object) -> float | None:
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("voiceRate must be a number")
        return float(value)

    @model_validator(mode="after")
    def validate_partial_update(self) -> "PreferencesPatchBody":
        if not self.model_fields_set:
            raise ValueError("at least one field is required")
        if any(getattr(self, field) is None for field in self.model_fields_set):
            raise ValueError("preference fields cannot be null")
        return self
