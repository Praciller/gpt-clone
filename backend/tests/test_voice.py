import asyncio
import json
import time
from dataclasses import replace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app import voice
from app.config import ModelTarget
from app.main import create_app
from test_api import settings  # noqa: F401

HEADERS = {"origin": "http://testserver"}
START = {"workspace": "guest", "consent": True, "language": "th", "saveTranscript": True}


class FakeLive:
    contexts = []
    finish = {"turnComplete": True}
    def __init__(self, *args, **kwargs):
        self.messages = asyncio.Queue()
        self.messages.put_nowait({"setupComplete": {}})

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def send(self, payload):
        msg = json.loads(payload)
        if "setup" in msg:
            assert "Thai" in msg["setup"]["systemInstruction"]["parts"][0]["text"]
            return
        if "clientContent" in msg:
            assert msg["clientContent"]["turnComplete"] is False
            self.contexts.append(msg["clientContent"]["turns"][0]["parts"][0]["text"])
            return
        assert msg["realtimeInput"]["audio"]["mimeType"] == "audio/pcm;rate=16000"
        await self.messages.put({"serverContent": {
            "inputTranscription": {"text": "สวัสดี"},
            "outputTranscription": {"text": "สวัสดีครับ"},
            "modelTurn": {"parts": [{"inlineData": {
                "mimeType": "audio/pcm;rate=24000", "data": "AQI=",
            }}]},
        }})
        if self.finish:
            await self.messages.put({"serverContent": self.finish})

    async def recv(self):
        return json.dumps(await self.messages.get())


@pytest.fixture
def voice_client(settings, monkeypatch):
    target = ModelTarget("test-voice", "google_ai_studio", None, "wss://test", "live", 180, False)
    monkeypatch.setattr(voice, "connect", FakeLive)
    monkeypatch.setattr(FakeLive, "contexts", [])
    with TestClient(create_app(replace(settings, voice_target=target))) as client:
        yield client


def rejected(client, start, code):
    with client.websocket_connect("/api/voice", headers=HEADERS) as ws:
        ws.send_json(start)
        assert ws.receive()["code"] == code


def test_requires_origin_workspace_and_explicit_consent(voice_client):
    with pytest.raises(WebSocketDisconnect):
        with voice_client.websocket_connect("/api/voice", headers={"origin": "https://other.test"}):
            pytest.fail("cross-origin connection accepted")
    rejected(voice_client, START, 4401)
    assert voice_client.get("/api/session").json()["liveVoice"]
    rejected(voice_client, {**START, "consent": False}, 1008)
    rejected(voice_client, {**START, "saveTranscript": False}, 1008)
    rejected(voice_client, {**START, "workspace": "other"}, 4401)
    rejected(voice_client, {**START, "language": "unsupported"}, 1008)


def test_multiple_turns_busy_and_release(voice_client, monkeypatch):
    monkeypatch.setattr(FakeLive, "finish", {"interrupted": True, "turnComplete": True})
    voice_client.get("/api/session")
    with voice_client.websocket_connect("/api/voice", headers=HEADERS) as ws:
        ws.send_json(START)
        assert ws.receive_json()["type"] == "ready"
        rejected(voice_client, START, 4423)
        for _ in range(2):
            ws.send_bytes(bytes(1280))
            assert ws.receive_json() == {"type": "input", "text": "สวัสดี"}
            assert ws.receive_json() == {"type": "output", "text": "สวัสดีครับ"}
            assert ws.receive_bytes() == bytes([1, 2])
            assert ws.receive_json()["type"] == "interrupted"
            saved = ws.receive_json()
            assert saved["type"] == "saved"
            assert ws.receive_json()["type"] == "turn"
        ws.send_json({"setup": {"model": "other"}})
        assert ws.receive()["code"] == 1008
    assert not voice_client.app.state.voice_calls
    rows = voice_client.get("/api/conversations").json()["conversations"]
    assert len(rows) == 1 and rows[0]["id"] == saved["conversationId"]
    messages = voice_client.get("/api/conversations/" + rows[0]["id"]).json()["messages"]
    assert [m["status"] for m in messages] == ["completed", "interrupted"] * 2


def test_continue_chat_and_persist_transcript(voice_client):
    client = voice_client
    client.get("/api/session")
    chat = client.post("/api/conversations", json={}).json()["id"]
    path = "/api/conversations/" + chat
    assert client.post(path + "/turns", json={
        "content": "The city is Bangkok", "clientTurnId": str(uuid4()),
    }).status_code == 200
    with client.websocket_connect("/api/voice", headers=HEADERS) as ws:
        ws.send_json({**START, "conversationId": chat})
        assert ws.receive_json()["type"] == "ready"
        assert len(FakeLive.contexts) == 1 and "Bangkok" in FakeLive.contexts[0]
        ws.send_bytes(bytes(1280))
        for _ in range(2):
            ws.receive_json()
        ws.receive_bytes()
        assert ws.receive_json() == {"type": "saved", "conversationId": chat}
        assert ws.receive_json()["type"] == "turn"
        ws.send_text("end")
        assert ws.receive_json()["type"] == "ended"
    messages = client.get(path).json()["messages"]
    assert len(messages) == 4
    assert [m["content"] for m in messages[-2:]] == ["สวัสดี", "สวัสดีครับ"]
    assert messages[-1]["model"] == "test-voice"
    client.cookies.clear()
    client.get("/api/session")
    rejected(client, {**START, "conversationId": chat}, 4404)
    assert len(FakeLive.contexts) == 1


def test_silence_creates_no_chat_and_partial_turn_is_temporary(voice_client, monkeypatch):
    voice_client.get("/api/session")
    with voice_client.websocket_connect("/api/voice", headers=HEADERS) as ws:
        ws.send_json(START)
        ws.receive_json()
        ws.send_text("end")
        assert ws.receive_json() == {"type": "ended"}
    monkeypatch.setattr(FakeLive, "finish", None)
    with voice_client.websocket_connect("/api/voice", headers=HEADERS) as ws:
        ws.send_json({**START, "temporary": True})
        ws.receive_json()
        ws.send_bytes(bytes(1280))
        ws.receive_json()
        ws.receive_json()
        ws.receive_bytes()
        ws.send_text("end")
        chat = ws.receive_json()["conversationId"]
        assert ws.receive_json()["type"] == "ended"
    row = voice_client.get("/api/conversations/" + chat).json()
    assert row["temporary"] and row["messages"][-1]["status"] == "interrupted"
    assert voice_client.get("/api/conversations").json() == {"conversations": []}


def test_budget_exhaustion_releases_call(voice_client, monkeypatch):
    voice_client.get("/api/session")
    monkeypatch.setattr(voice, "CALL_BUDGET", 10**10)
    rejected(voice_client, START, 4429)
    assert not voice_client.app.state.voice_calls


def test_disconnect_flushes_partial_reply_once(voice_client, monkeypatch):
    voice_client.get("/api/session")
    monkeypatch.setattr(FakeLive, "finish", None)
    with voice_client.websocket_connect("/api/voice", headers=HEADERS) as ws:
        ws.send_json(START)
        ws.receive_json()
        ws.send_bytes(bytes(1280))
        ws.receive_json()
        ws.receive_json()
        ws.receive_bytes()
        ws.close()
        for _ in range(100):
            if not voice_client.app.state.voice_calls:
                break
            time.sleep(0.02)
    chats = voice_client.get("/api/conversations").json()["conversations"]
    assert len(chats) == 1
    messages = voice_client.get("/api/conversations/" + chats[0]["id"]).json()["messages"]
    assert [m["status"] for m in messages] == ["completed", "interrupted"]


def test_deleting_chat_while_on_call_never_recreates_it(voice_client):
    voice_client.get("/api/session")
    chat = voice_client.post("/api/conversations", json={}).json()["id"]
    with voice_client.websocket_connect("/api/voice", headers=HEADERS) as ws:
        ws.send_json({**START, "conversationId": chat})
        assert ws.receive_json()["type"] == "ready"
        assert voice_client.delete("/api/conversations/" + chat).status_code == 204
        ws.send_bytes(bytes(1280))
        ws.receive_json()
        ws.receive_json()
        ws.receive_bytes()
        assert ws.receive()["code"] == 4404
    assert voice_client.get("/api/conversations").json()["conversations"] == []


def test_signed_in_voice_syncs_and_logout_revokes_writes(voice_client):
    client = voice_client
    credentials = {"email": f"{uuid4().hex}@example.com", "password": uuid4().hex}
    assert client.post("/api/auth/register", json=credentials).status_code == 204
    workspace = client.get("/api/auth").json()["user"]["id"]
    with client.websocket_connect("/api/voice", headers=HEADERS) as ws:
        ws.send_json({**START, "workspace": workspace})
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(bytes(1280))
        ws.receive_json()
        ws.receive_json()
        ws.receive_bytes()
        chat = ws.receive_json()["conversationId"]
        assert ws.receive_json()["type"] == "turn"
        assert client.post("/api/auth/logout", json={}).status_code == 204
        ws.send_bytes(bytes(1280))
        ws.receive_json()
        ws.receive_json()
        ws.receive_bytes()
        assert ws.receive()["code"] == 4401
    client.cookies.clear()
    assert client.post("/api/auth/login", json=credentials).status_code == 204
    messages = client.get("/api/conversations/" + chat).json()["messages"]
    assert len(messages) == 2
