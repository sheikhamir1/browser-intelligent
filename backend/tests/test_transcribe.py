"""Speech-to-text arm: Groq call shape, the no-key guard, and describe()."""
from __future__ import annotations

import httpx
import pytest

from app.core.config import settings
from app.services.providers import transcribe as transcribe_service
from app.services.providers.llm import LLMUnavailable


class _Resp:
    status_code = 200

    def json(self):
        return {"text": "  hello world ", "language": "en"}


class _Client:
    last: dict = {}

    def __init__(self, *args, **kwargs):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def post(self, url, data=None, files=None, headers=None):
        _Client.last = {"url": url, "auth": headers.get("Authorization"), "filename": files["file"][0]}
        return _Resp()


async def test_transcribe_calls_groq_and_returns_text(monkeypatch):
    monkeypatch.setattr(httpx, "AsyncClient", _Client)
    monkeypatch.setattr(settings, "transcribe_provider", "groq")
    monkeypatch.setattr(settings, "groq_api_key", "k")
    monkeypatch.setattr(settings, "groq_transcribe_model", "whisper-large-v3")
    monkeypatch.setattr(settings, "groq_base_url", "https://api.groq.com/openai/v1")

    out = await transcribe_service.transcribe_audio(
        b"RIFFfake", filename="voice.webm", content_type="audio/webm", language="en"
    )

    assert out["text"] == "hello world"  # trimmed
    assert out["language"] == "en"
    assert _Client.last["url"] == "https://api.groq.com/openai/v1/audio/transcriptions"
    assert _Client.last["auth"] == "Bearer k"  # key goes in a header, never the body/log
    assert _Client.last["filename"] == "voice.webm"


async def test_transcribe_is_unavailable_when_disabled_or_keyless(monkeypatch):
    monkeypatch.setattr(settings, "transcribe_provider", "none")
    with pytest.raises(LLMUnavailable):
        await transcribe_service.transcribe_audio(b"x", filename="a.webm", content_type="audio/webm")

    monkeypatch.setattr(settings, "transcribe_provider", "groq")
    monkeypatch.setattr(settings, "groq_api_key", "")
    with pytest.raises(LLMUnavailable):
        await transcribe_service.transcribe_audio(b"x", filename="a.webm", content_type="audio/webm")


def test_describe_reflects_configuration(monkeypatch):
    monkeypatch.setattr(settings, "transcribe_provider", "none")
    assert transcribe_service.describe() == {"provider": "none", "available": False, "model": None}

    monkeypatch.setattr(settings, "transcribe_provider", "groq")
    monkeypatch.setattr(settings, "groq_api_key", "k")
    described = transcribe_service.describe()
    assert described["provider"] == "groq"
    assert described["available"] is True
    assert described["model"] == settings.groq_transcribe_model