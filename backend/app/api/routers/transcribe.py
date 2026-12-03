"""Speech-to-text endpoint for the chat mic (``POST /api/chat/transcribe``)."""
from __future__ import annotations

from fastapi import APIRouter, File, Form, UploadFile

from app.core.config import settings
from app.core.exceptions import ValidationError
from app.schemas.chat import TranscribeResponse
from app.services.providers import transcribe as transcribe_service

router = APIRouter(prefix="/chat", tags=["chat"])

#: Extensions/type prefixes the browser media recorder can realistically emit.
_AUDIO_OK_SUFFIX = (".webm", ".ogg", ".mp4", ".m4a", ".mp3", ".wav", ".flac", ".mpeg")


@router.post("/transcribe", response_model=TranscribeResponse, summary="Transcribe recorded audio to text")
async def transcribe(file: UploadFile = File(...), language: str | None = Form(None)) -> TranscribeResponse:
    """
    Turn one recorded clip into text for the composer.

    The browser posts ``multipart/form-data`` with the audio under ``file`` and an
    optional ``language`` (ISO-639-1) hint. Returns the transcript, the detected
    language and the model used. No document is touched and no chat model runs -
    this is transcription only.
    """
    audio = await file.read()
    max_bytes = settings.transcribe_max_bytes
    if not audio:
        raise ValidationError("No audio was received.")
    if len(audio) > max_bytes:
        raise ValidationError(f"Audio is too large ({len(audio)} bytes > {max_bytes}). Record a shorter clip.")

    content_type = (file.content_type or "").lower()
    filename = (file.filename or "").lower()
    if not content_type.startswith("audio/") and not filename.endswith(_AUDIO_OK_SUFFIX):
        raise ValidationError(f"Expected an audio file, got {file.content_type or 'unknown'}.")

    result = await transcribe_service.transcribe_audio(
        audio, filename=file.filename or "audio.webm", content_type=file.content_type, language=language
    )
    return TranscribeResponse(
        text=result.get("text", ""), language=result.get("language"), model=settings.groq_transcribe_model
    )