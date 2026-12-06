"""Multi-provider chat arms (F-DEV multi-provider): NVIDIA + OpenAI-compatible
build on the existing LangChain factory — same arms/checks pattern as Gemini.
"""

from __future__ import annotations

import asyncio
import sys
import types

import pytest

from app.core.config import settings
from app.services.providers import llm as llm_module
from app.services.providers.llm import LLMUnavailable


@pytest.fixture()
def fake_openai(monkeypatch):
    captured: dict = {}

    class _FakeChatOpenAI:
        def __init__(self, **kwargs):
            captured.update(kwargs)
            self.kwargs = kwargs

    module = types.ModuleType("langchain_openai")
    module.ChatOpenAI = _FakeChatOpenAI  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "langchain_openai", module)
    return captured


def test_nvidia_arm_builds_openai_compatible_client(fake_openai, monkeypatch):
    monkeypatch.setattr(settings, "nvidia_api_key", "nv-key-1")
    model = llm_module.get_chat_model(provider="nvidia")
    assert model is not None
    assert fake_openai["model"] == settings.nvidia_model
    assert fake_openai["base_url"] == "https://integrate.api.nvidia.com/v1"
    assert fake_openai["api_key"] == "nv-key-1"
    assert fake_openai["max_retries"] == 0


def test_openai_arm_uses_configured_base_url_and_model(fake_openai, monkeypatch):
    monkeypatch.setattr(settings, "openai_api_key", "sk-test")
    llm_module.get_chat_model(provider="openai-compatible", model="gpt-4o-mini")
    assert fake_openai["model"] == "gpt-4o-mini"
    assert fake_openai["api_key"] == "sk-test"
    assert fake_openai["base_url"] == settings.openai_base_url.rstrip("/")


def test_missing_key_fails_clearly(fake_openai, monkeypatch):
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    with pytest.raises(LLMUnavailable, match="NVIDIA_API_KEY"):
        llm_module.get_chat_model(provider="nvidia")


def test_cross_provider_model_names_are_sanitised(fake_openai, monkeypatch):
    monkeypatch.setattr(settings, "nvidia_api_key", "nv-key-1")
    # An Ollama tag name must never reach the NVIDIA client.
    llm_module.get_chat_model(provider="nvidia", model="llama3.1:8b")
    assert fake_openai["model"] == settings.nvidia_model
    # A Gemini name must not leak into the OpenAI arm either.
    monkeypatch.setattr(settings, "openai_api_key", "sk-test")
    llm_module.get_chat_model(provider="openai", model="gemini-2.5-flash")
    assert fake_openai["model"] == settings.openai_model


def test_auto_resolution_order(monkeypatch):
    monkeypatch.setattr(settings, "llm_provider", "")
    monkeypatch.setattr(settings, "google_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "nv")
    monkeypatch.setattr(settings, "openai_api_key", "sk")
    assert settings.resolved_llm_provider() == "nvidia"
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    assert settings.resolved_llm_provider() == "openai"
    monkeypatch.setattr(settings, "google_api_key", "g")
    assert settings.resolved_llm_provider() == "gemini"


def test_catalog_includes_nvidia_and_openai_arms(client, clean_tables, monkeypatch):
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(settings, "openai_api_key", "")
    catalog = client.get("/api/providers/models").json()
    arms = {a["provider"]: a for a in catalog["chat"]["arms"]}
    assert arms["nvidia"]["available"] is False
    assert "NVIDIA_API_KEY" in arms["nvidia"]["unavailable_reason"]
    assert arms["nvidia"]["current"] == settings.nvidia_model
    assert arms["openai"]["available"] is False
    assert arms["openai"]["current"] == settings.openai_model


def test_openai_arm_healthcheck_uses_quota_free_probe(monkeypatch):
    monkeypatch.setattr(llm_module, "resolve_provider", lambda: "openai")
    monkeypatch.setattr(settings, "openai_api_key", "sk-test")

    async def _probe(_base, _key):
        return True, "models endpoint reachable (quota-free probe)"

    monkeypatch.setattr(llm_module, "_openai_models_probe", _probe)
    result = asyncio.run(llm_module.llm_healthcheck())
    assert result["ok"] is True and result["provider"] == "openai"


def test_nvidia_chat_model_filter_keeps_only_chat_models():
    from app.api.routers.providers import nvidia_chat_model_ids

    payload = {
        "data": [
            {"id": "google/gemma-3-4b-it"},
            {"id": "nvidia/embed-qa-4"},
            {"id": "nvidia/llama-3.1-nemotron-safety-guard-8b-v3"},
            {"id": "minimaxai/minimax-m3.1-flash"},
            {"id": "nvidia/ai-synthetic-video-detector"},
            {"id": "snowflake/arctic-embed-l"},
            {"id": "z-ai/glm-5.3-flash"},
        ]
    }
    assert nvidia_chat_model_ids(payload) == [
        "google/gemma-3-4b-it",
        "minimaxai/minimax-m3.1-flash",
        "z-ai/glm-5.3-flash",
    ]


def test_catalog_uses_live_nvidia_list(client, clean_tables, monkeypatch):
    from app.api.routers import providers as providers_router

    async def _fake_fetch():
        return ["google/gemma-3-4b-it", "minimaxai/minimax-m3.1-flash"]

    monkeypatch.setattr(providers_router, "_fetch_nvidia_chat_models", _fake_fetch)
    monkeypatch.setattr(settings, "nvidia_api_key", "nv-test")
    catalog = client.get("/api/providers/models").json()
    arm = next(a for a in catalog["chat"]["arms"] if a["provider"] == "nvidia")
    assert [o["id"] for o in arm["options"]] == [
        "google/gemma-3-4b-it",
        "minimaxai/minimax-m3.1-flash",
    ]
    assert arm["available"] is True


def test_nvidia_default_model_is_minimax_m31():
    from app.core.config import Settings

    fresh = Settings(_env_file=None)
    assert fresh.nvidia_model == "minimaxai/minimax-m3.1-flash"
