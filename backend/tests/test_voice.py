import asyncio
import json
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app import voice
from app.config import ModelTarget
from app.main import create_app
from test_api import settings  # noqa: F401

HEADERS = {"origin": "http://testserver"}
START = {"workspace": "guest", "consent": True, "language": "th"}


class FakeLive:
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
        assert msg["realtimeInput"]["audio"]["mimeType"] == "audio/pcm;rate=16000"
        await self.messages.put({"serverContent": {
            "inputTranscription": {"text": "สวัสดี"},
            "outputTranscription": {"text": "สวัสดีครับ"},
            "modelTurn": {"parts": [{"inlineData": {
                "mimeType": "audio/pcm;rate=24000", "data": "AQI=",
            }}]},
        }})
        await self.messages.put({"serverContent": {"interrupted": True}})

    async def recv(self):
        return json.dumps(await self.messages.get())


@pytest.fixture
def voice_client(settings, monkeypatch):
    target = ModelTarget("test-voice", "google_ai_studio", None, "wss://test", "live", 180, False)
    monkeypatch.setattr(voice, "connect", FakeLive)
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
    rejected(voice_client, {**START, "workspace": "other"}, 4401)
    rejected(voice_client, {**START, "language": "unsupported"}, 1008)


def test_audio_only_multiple_turns_busy_and_release(voice_client):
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
        ws.send_json({"setup": {"model": "other"}})
        assert ws.receive()["code"] == 1008
    assert not voice_client.app.state.voice_calls
    assert voice_client.get("/api/conversations").json() == {"conversations": []}


def test_budget_exhaustion_releases_call(voice_client, monkeypatch):
    voice_client.get("/api/session")
    monkeypatch.setattr(voice, "CALL_BUDGET", 10**10)
    rejected(voice_client, START, 4429)
    assert not voice_client.app.state.voice_calls
