"""
Speech-to-text for the chat mic.

The mic in the composer records a short clip in the browser and POSTs it here;
this turns it into text the user can edit before sending. Only the transcription
provider is involved - the chat/embedding arms are untouched - and the API key is
read from ``.env`` and never returned by any response.

``groq`` hosts Whisper ``whisper-large-v3`` behind an OpenAI-compatible
``/audio/transcriptions`` endpoint. We call it directly (rather than through
LangChain) because it is a multipart file upload, not a chat/embeddings call, and
we want the request shape we control: response_format=json, temperature=0, an
optional language hint, and an error message that never carries the key.
"""
from __future__ import annotations

import httpx

from app.core.config import settings
from app.core.exceptions import ValidationError
from app.core.logging import get_logger, log_data
from app.services.providers.llm import LLMUnavailable

logger = get_logger(__name__)


def _first_line(exc: BaseException) -> str:
    text = str(exc).strip()
    return text.splitlines()[0][:200] if text else type(exc).__name__


async def transcribe_audio(
    audio: bytes,
    *,
    filename: str,
    content_type: str | None,
    language: str | None = None,
) -> dict:
    """Transcribe one audio clip; returns ``{"text": ..., "language": ...}``."""
    if settings.transcribe_provider not in ("groq", "groq_cloud"):
        raise LLMUnavailable("Voice input is disabled (TRANSCRIBE_PROVIDER is not 'groq').")
    if not settings.groq_api_key:
        raise LLMUnavailable("GROQ_API_KEY is not set on the backend, so voice input is unavailable.")
    if not audio:
        raise ValidationError("No audio was received.")

    lang = (language or settings.transcribe_language or "").strip()
    url = f"{settings.groq_base_url.rstrip('/')}/audio/transcriptions"
    data: dict[str, str] = {
        "model": settings.groq_transcribe_model,
        "response_format": "json",
        "temperature": "0",
    }
    if lang:
        data["language"] = lang
    files = {"file": (filename or "audio.webm", audio, content_type or "application/octet-stream")}
    headers = {"Authorization": f"Bearer {settings.groq_api_key}"}

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=10.0)) as client:
            response = await client.post(url, data=data, files=files, headers=headers)
    except httpx.HTTPError as exc:
        raise LLMUnavailable(
            f"Could not reach the transcription service ({settings.groq_base_url}): {_first_line(exc)}"
        ) from exc

    if response.status_code >= 400:
        # Groq's own message is the useful part; the request headers (the key)
        # are never included in the body we surface.
        logger.warning("transcription failed", extra=log_data(status=response.status_code))
        raise LLMUnavailable(f"Transcription failed ({response.status_code}): {response.text[:200]}")

    try:
        payload = response.json()
    except ValueError as exc:  # noqa: TRY400 - a non-JSON body is a real failure to explain
        raise LLMUnavailable("Transcription returned a non-JSON response.") from exc

    text = (payload.get("text") or "").strip() if isinstance(payload, dict) else ""
    detected = (payload.get("language") if isinstance(payload, dict) else None) or None
    return {"text": text, "language": detected and str(detected)}


def describe() -> dict:
    """Static (no-network, no-secret) description of the transcribe arm, for /api/config."""
    if settings.transcribe_provider not in ("groq", "groq_cloud"):
        return {"provider": "none", "available": False, "model": None}
    return {
        "provider": "groq",
        "available": bool(settings.groq_api_key),
        "model": settings.groq_transcribe_model,
        "max_bytes": settings.transcribe_max_bytes,
    }