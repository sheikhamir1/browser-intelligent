"""
The reported "fast model" must be the model the cheap calls really use.

Found live: with the chat arm switched to NVIDIA, ``GET /api/config`` still
reported ``llm.fast_model = gemini-3.5-flash-lite``. The nvidia and
openai-compatible arms have no separate fast entry point - ``get_chat_model``
ignores ``fast`` for them and uses the arm's own model - so the old
``else settings.gemini_fast_model`` named a model that was never called. The
Settings page then showed a Gemini model for an NVIDIA deployment, which is the
same class of "the UI names an engine that is not answering" bug as the chat bar.

``fast_model_name`` is the single source (mirroring ``active_model_name``), and
these tests pin both the helper and the two endpoints that report it, per arm.
"""

from __future__ import annotations

import pytest

from app.core.config import settings
from app.services.providers import llm as llm_module
from app.services.providers import ollama as ollama_support


@pytest.fixture(autouse=True)
def restore_settings():
    """Same discipline as the other provider files: never leak a mutation."""
    keys = [name for name in type(settings).model_fields if name.startswith(("llm_", "gemini_", "nvidia_", "openai_", "ollama_"))]
    snapshot = {key: getattr(settings, key) for key in keys}
    yield
    for key, value in snapshot.items():
        setattr(settings, key, value)


HOSTED_ARMS = [
    ("nvidia", "nvidia_model", "minimaxai/minimax-m3.1-flash"),
    ("openai", "openai_model", "gpt-4o-mini"),
    ("gemini", None, None),  # gemini has a real fast slot: gemini_fast_model
]


@pytest.mark.parametrize(
    "provider,model_field,expected",
    [
        ("nvidia", "nvidia_model", "minimaxai/minimax-m3.1-flash"),
        ("openai", "openai_model", "gpt-4o-mini"),
        ("gemini", None, None),
    ],
)
def test_fast_model_name_reports_the_arm_in_use(provider, model_field, expected):
    settings.llm_provider = provider
    if model_field:
        setattr(settings, model_field, expected)

    if provider == "gemini":
        # The only arm with a separate cheap slot: it stays honoured.
        settings.gemini_fast_model = "gemini-3.5-flash-lite"
        assert llm_module.fast_model_name() == "gemini-3.5-flash-lite"
        # ...and falls back to the chat model when unset.
        settings.gemini_fast_model = ""
        assert llm_module.fast_model_name() == settings.gemini_llm_model
        return

    # The bug: these arms used to report a Gemini name they never call.
    assert llm_module.fast_model_name() == expected
    assert llm_module.fast_model_name() == llm_module.active_model_name()


def test_fast_model_name_for_ollama_and_offline():
    settings.llm_provider = "ollama"
    settings.ollama_llm_model = "llama3.1:8b"
    assert llm_module.fast_model_name() == "llama3.1:8b"

    settings.ollama_fast_model = "llama3.2:1b"
    assert llm_module.fast_model_name() == "llama3.2:1b"
    assert llm_module.fast_model_name() == ollama_support.chat_model(fast=True)

    settings.llm_provider = "offline"
    assert llm_module.fast_model_name() == "extractive-offline"


def test_config_reports_the_fast_model_of_the_active_arm(client):
    """`/api/config` is what Settings renders, so it must not name a dead model."""
    settings.llm_provider = "nvidia"
    settings.nvidia_model = "minimaxai/minimax-m3.1-flash"

    config = client.get("/api/config").json()

    assert config["llm"]["provider"] == "nvidia"
    assert config["llm"]["model"] == "minimaxai/minimax-m3.1-flash"
    assert config["llm"]["fast_model"] == "minimaxai/minimax-m3.1-flash"
    assert "gemini" not in config["llm"]["fast_model"]


def test_providers_and_config_agree_about_the_fast_model(client):
    """One source of truth, two views - the property the old code broke."""
    settings.llm_provider = "openai"
    settings.openai_model = "gpt-4o-mini"

    providers = client.get("/api/providers").json()
    config = client.get("/api/config").json()

    assert providers["chat"]["fast_model"] == "gpt-4o-mini"
    assert config["llm"]["fast_model"] == "gpt-4o-mini"
    assert config["llm"]["fast_model"] == llm_module.fast_model_name()


def test_fast_model_follows_a_per_request_provider_override():
    """A per-request override names that arm's model, not the default's."""
    settings.llm_provider = "gemini"
    settings.gemini_fast_model = "gemini-3.5-flash-lite"
    settings.nvidia_model = "minimaxai/minimax-m3.1-flash"

    assert llm_module.fast_model_name("nvidia") == "minimaxai/minimax-m3.1-flash"
    assert llm_module.fast_model_name("gemini") == "gemini-3.5-flash-lite"