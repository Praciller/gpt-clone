from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field, UUID4, model_validator


class RenameConversationBody(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    title: str = Field(min_length=1, max_length=120)

    @model_validator(mode="after")
    def title_has_content(self) -> "RenameConversationBody":
        if not self.title.strip():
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
        if self.regenerate:
            if self.content is not None and self.content.strip():
                raise ValueError("regenerate requests must not include content")
        elif self.content is None or not self.content.strip():
            raise ValueError("content is required for a new turn")
        return self


class StopBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

