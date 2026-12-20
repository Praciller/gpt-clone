import base64
import json
from dataclasses import replace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app import voice, voice_files
from app.config import ModelTarget
from app.database import purge_expired_data
from app.main import create_app
from app.voice_files import retain_file
from test_api import settings  # noqa: F401
from test_voice import FakeLive, HEADERS, START, rejected

DOC = "data:application/pdf;base64," + base64.b64encode(b"%PDF-1.4\nInvoice-456\n%%EOF").decode()
PHOTO = "data:image/jpeg;base64,/9j/4AAQ/9k="


class FileLive(FakeLive):
    announce = False

    def __init__(self, *args, **kwargs):
        super().__init__()
        self.tool = False

    async def send(self, payload):
        msg = json.loads(payload)
        if "setup" in msg:
            self.tool = "tools" in msg["setup"]
            return
        if "clientContent" in msg:
            self.contexts.append(msg["clientContent"]["turns"][0]["parts"])
            return
        if "toolResponse" in msg:
            result = msg["toolResponse"]["functionResponses"][0]
            assert result == {"name": "read_pdf", "id": "1", "response": {"result": "456"}}
            if self.announce:
                await self.messages.put({"serverContent": {
                    "outputTranscription": {"text": "Checking."}, "turnComplete": True,
                }})
            await self.messages.put({"serverContent": {
                "outputTranscription": {"text": "456"}, "turnComplete": True,
            }})
            return
        assert self.tool
        await self.messages.put({"serverContent": {"inputTranscription": {"text": "invoice?"}}})
        await self.messages.put({"toolCall": {"functionCalls": [
            {"id": "1", "name": "read_pdf", "args": {"question": "invoice?"}},
        ]}})
        await self.messages.put({"serverContent": {"turnComplete": True}})


@pytest.fixture
def media(settings, monkeypatch):
    target = ModelTarget("test-reader", "google_ai_studio", None, "wss://test", "live", 180, False)
    monkeypatch.setattr(voice, "connect", FileLive)
    monkeypatch.setattr(FileLive, "contexts", [])
    config = replace(settings, targets=(target,), voice_target=target)
    with TestClient(create_app(config)) as client:
        client.get("/api/session")
        chat = client.post("/api/conversations", json={}).json()["id"]
        for i in range(2):
            response = client.post(f"/api/conversations/{chat}/turns", json={
                "content": "Keep this for later", "clientTurnId": str(uuid4()),
            })
            assert response.status_code == 200
        messages = client.get("/api/conversations/" + chat).json()["messages"]
        image, pdf = messages[0]["id"], messages[2]["id"]

        async def seed():
            async with client.app.state.pool.acquire() as db, db.transaction():
                session = await db.fetchval("SELECT session_id FROM conversations WHERE id=$1", chat)
                await retain_file(db, session, image, PHOTO, None)
                await retain_file(db, session, pdf, DOC, None)

        client.portal.call(seed)
        yield client, chat, image, pdf


@pytest.mark.parametrize("announce", [False, True])
def test_file_context_and_tool_turn_boundaries(media, monkeypatch, announce):
    client, chat, image, pdf = media
    monkeypatch.setattr(FileLive, "announce", announce)
    reads = []

    async def stream(target, history, limit, *, pdf):
        reads.append(pdf)
        yield "456"

    monkeypatch.setattr(client.app.state.provider, "stream", stream, raising=False)
    with client.websocket_connect("/api/voice", headers=HEADERS) as ws:
        ws.send_json({**START, "conversationId": chat, "imageMessageId": image, "pdfMessageId": pdf})
        assert ws.receive_json()["type"] == "ready"
        parts = FileLive.contexts[-1]
        assert parts[-1]["inlineData"]["data"] == PHOTO.split(",")[1]
        assert "application/pdf" not in str(parts)
        assert not reads
        ws.send_bytes(bytes(1280))
        assert [ws.receive_json()["type"] for _ in range(6)] == [
            "input", "readingPdf", "pdfDone", "output", "saved", "turn",
        ]
        if announce:
            assert [ws.receive_json()["type"] for _ in range(3)] == ["output", "saved", "turn"]
        ws.send_text("end")
        assert ws.receive_json()["type"] == "ended"
    assert reads == [DOC]
    result = client.get("/api/conversations/" + chat)
    assert "base64" not in result.text and DOC.split(",")[1] not in result.text
    expected = "Checking.\n456" if announce else "456"
    assert [m["content"] for m in result.json()["messages"]][4:] == ["invoice?", expected]


def test_wrong_type_cross_chat_cross_guest_and_expiry(media):
    client, chat, image, pdf = media
    other = client.post("/api/conversations", json={}).json()["id"]
    rejected(client, {**START, "conversationId": chat, "imageMessageId": pdf}, 4410)
    rejected(client, {**START, "conversationId": other, "pdfMessageId": pdf}, 4410)

    async def expire():
        await client.app.state.pool.execute(
            "UPDATE voice_files SET expires_at=NOW() WHERE message_id=$1", image,
        )
    client.portal.call(expire)
    rejected(client, {**START, "conversationId": chat, "imageMessageId": image}, 4410)
    assert "voiceFileUntil" not in client.get("/api/conversations/" + chat).json()["messages"][0]
    client.cookies.clear()
    client.get("/api/session")
    rejected(client, {**START, "conversationId": chat, "pdfMessageId": pdf}, 4404)
    assert not FileLive.contexts


def test_retention_storage_limit_and_chat_deletion(media, monkeypatch):
    client, chat, image, pdf = media
    monkeypatch.setattr(voice_files, "WORKSPACE_BYTES", 1)
    async def check():
        async with client.app.state.pool.acquire() as db, db.transaction():
            session = await db.fetchval("SELECT session_id FROM conversations WHERE id=$1", chat)
            with pytest.raises(HTTPException) as exc:
                await retain_file(db, session, image, PHOTO, None)
            assert exc.value.status_code == 413
            await db.execute("UPDATE voice_files SET expires_at=NOW() WHERE message_id=$1", image)
            await purge_expired_data(db)
            assert not await db.fetchval("SELECT 1 FROM voice_files WHERE message_id=$1", image)
    client.portal.call(check)
    assert client.delete("/api/conversations/" + chat).status_code == 204
    async def deleted():
        return await client.app.state.pool.fetchval("SELECT 1 FROM voice_files WHERE message_id=$1", pdf)
    assert not client.portal.call(deleted)
