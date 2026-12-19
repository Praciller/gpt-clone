from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field, StrictBool, UUID4, field_validator, model_validator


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

    @model_validator(mode="after")
    def validate_turn_shape(self) -> "TurnBody":
        if self.content is not None and "\x00" in self.content:
            raise ValueError("content contains an invalid character")
        if self.regenerate:
            if self.content is not None and self.content.strip():
                raise ValueError("regenerate requests must not include content")
        elif self.content is None or not self.content.strip():
            raise ValueError("content is required for a new turn")
        return self


class StopBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
