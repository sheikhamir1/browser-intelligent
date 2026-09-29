"""
Conversation persistence + history assembly.

Two responsibilities that must stay together:

* **CRUD** for threads and turns (the sidebar and settings panel use these).
* **Windowing** the history that goes into a prompt. Feeding the whole thread is
  both slow and harmful - old turns dilute the retrieved context and push the
  answer toward stale facts. So we keep a *token-budgeted* window of recent turns
  and (optionally) a rolling summary of everything older, produced by the cheap
  model. That is the same trade-off ChatGPT-style memory makes, done with two
  small chains instead of a framework.

Counter fields on ``conversations`` (``message_count``, ``last_message_at``,
``preview``) are maintained here in the same transaction as the message insert,
so the sidebar never needs a JOIN + GROUP BY per row.
"""

from __future__ import annotations

import re
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage

# ``delete`` is aliased because this module defines its own delete() below;
# without the alias the local function shadows SQLAlchemy's DELETE constructor
# and clear_messages() fails with a TypeError (found by the API tests).
from sqlalchemy import and_, func, literal, or_, select
from sqlalchemy import delete as sa_delete
from sqlalchemy import update as sa_update
from sqlalchemy.orm import Session

from app.core.logging import get_logger
from app.models import Conversation, Message, MessageRole, MessageStatus
from app.utils.text import estimate_tokens, truncate

logger = get_logger(__name__)

#: Per-turn character cap applied when rendering history into a prompt. Long pasted
#: dumps from an earlier turn should not crowd out the freshly retrieved context.
HISTORY_TURN_CHARS = 1400
#: Hard ceiling on turns handed to the model, regardless of budget.
HISTORY_MAX_TURNS = 12


@dataclass
class History:
    messages: list[BaseMessage]
    #: Rolling summary of turns that fell out of the window ("" when none).
    summary: str
    total_messages: int
    #: True when we dropped turns (the UI can say "using the last N messages").
    truncated: bool

    def as_list(self) -> list[BaseMessage]:
        return self.messages


# --------------------------------------------------------------------------- #
# CRUD
# --------------------------------------------------------------------------- #


def create(
    session: Session,
    *,
    title: str | None = None,
    system_prompt: str | None = None,
    model: str | None = None,
    temperature: float | None = None,
    max_tokens: int | None = None,
    top_p: float | None = None,
    retrieval_overrides: dict[str, Any] | None = None,
) -> Conversation:
    conversation = Conversation(
        title=(title or "New conversation")[:512],
        system_prompt=system_prompt,
        model=model,
        temperature=temperature,
        max_tokens=max_tokens,
        top_p=top_p,
        retrieval_overrides=retrieval_overrides or {},
        last_message_at=datetime.now(UTC),
    )
    session.add(conversation)
    session.flush()
    return conversation


def get(session: Session, conversation_id: uuid.UUID | str) -> Conversation | None:
    return session.scalar(select(Conversation).where(Conversation.id == _as_uuid(conversation_id)))


def list_conversations(
    session: Session,
    *,
    limit: int = 50,
    offset: int = 0,
    status: str = "active",
    query: str | None = None,
) -> tuple[list[Conversation], int]:
    conditions = []
    if status and status != "all":
        conditions.append(Conversation.status == status)
    if query:
        pattern = f"%{query.strip()}%"
        conditions.append(or_(Conversation.title.ilike(pattern), Conversation.preview.ilike(pattern)))
    where = and_(*conditions) if conditions else literal(True)

    total = session.scalar(select(func.count()).select_from(Conversation).where(where)) or 0
    rows = session.scalars(
        select(Conversation)
        .where(where)
        # Pinned threads first, then most recent activity.
        .order_by(
            Conversation.pinned.desc(),
            func.coalesce(Conversation.last_message_at, Conversation.updated_at).desc(),
        )
        .limit(max(1, limit))
        .offset(max(0, offset))
    ).all()
    return list(rows), int(total)


def update(session: Session, conversation_id: uuid.UUID | str, **fields: Any) -> Conversation | None:
    conversation = get(session, conversation_id)
    if conversation is None:
        return None
    allowed = {
        "title",
        "system_prompt",
        "model",
        "temperature",
        "max_tokens",
        "top_p",
        "status",
        "pinned",
        "retrieval_overrides",
    }
    # ``retrieval_overrides`` merges instead of replacing: the UI PATCHes one knob
    # at a time and must not clobber the others.
    if "retrieval_overrides" in fields and isinstance(fields["retrieval_overrides"], dict):
        merged = dict(conversation.retrieval_overrides or {})
        merged.update(fields.pop("retrieval_overrides"))
        conversation.retrieval_overrides = merged
    for key, value in fields.items():
        if key in allowed and value is not None:
            setattr(conversation, key, value)
    conversation.updated_at = datetime.now(UTC)
    session.flush()
    return conversation


def delete(session: Session, conversation_id: uuid.UUID | str) -> bool:
    conversation = get(session, conversation_id)
    if conversation is None:
        return False
    session.delete(conversation)
    session.flush()
    return True


def clear_messages(session: Session, conversation_id: uuid.UUID | str) -> bool:
    conversation = get(session, conversation_id)
    if conversation is None:
        return False
    session.execute(sa_delete(Message).where(Message.conversation_id == conversation.id))
    session.execute(
        sa_update(Conversation)
        .where(Conversation.id == conversation.id)
        .values(message_count=0, preview=None, updated_at=datetime.now(UTC))
    )
    session.flush()
    return True


# --------------------------------------------------------------------------- #
# messages
# --------------------------------------------------------------------------- #


def add_message(
    session: Session,
    conversation_id: uuid.UUID | str,
    *,
    role: str,
    content: str,
    sources: Sequence[dict[str, Any]] | None = None,
    model: str | None = None,
    status: str = MessageStatus.COMPLETE.value,
    latency_ms: int | None = None,
    retrieval_meta: dict[str, Any] | None = None,
    error_message: str | None = None,
) -> Message | None:
    conversation = get(session, conversation_id)
    if conversation is None:
        return None
    now = datetime.now(UTC)
    message = Message(
        conversation_id=conversation.id,
        role=role,
        content=content,
        sources=list(sources or []),
        model=model,
        status=status,
        latency_ms=latency_ms,
        token_count=estimate_tokens(content),
        retrieval_meta=retrieval_meta or {},
        error_message=error_message,
        created_at=now,
    )
    session.add(message)

    conversation.message_count = (conversation.message_count or 0) + 1
    conversation.last_message_at = now
    conversation.updated_at = now
    if role == MessageRole.USER.value and not conversation.preview:
        conversation.preview = truncate(re.sub(r"\s+", " ", content).strip(), 480)
    if role == MessageRole.USER.value and _needs_auto_title(conversation):
        conversation.title = auto_title(content)
    session.flush()
    return message


def _needs_auto_title(conversation: Conversation) -> bool:
    return (conversation.title or "").strip().lower() in {"", "new conversation", "untitled"}


def auto_title(question: str) -> str:
    """
    Deterministic first-pass title (a model call is used to refine it later).

    Keeping this local means the sidebar is never blank and costs no tokens;
    ``refine_title`` upgrades it when a provider is available.
    """
    text = re.sub(
        r"[?!.]+$",
        "",
        re.sub(
            r"^\s*(?:how|what|why|when|where|can|do|does|is|are|should)\s+",
            "",
            (question or "").strip(),
            flags=re.I,
        ),
        flags=re.I,
    )
    text = re.sub(r"^(?:do i|should i|can i)\s+", "", text, flags=re.I)
    text = re.sub(r"\s+", " ", text).strip(" .,;:-")
    if not text:
        return "New conversation"
    words = text.split()
    return (
        truncate(" ".join(words[:8]), 60, suffix="…").capitalize()
        if len(words) <= 8
        else truncate(text, 60, suffix="…")
    )


def set_message(session: Session, message_id: uuid.UUID | str, **fields: Any) -> None:
    """Patch a turn (used to promote a ``streaming`` message to ``complete``)."""
    values = {
        k: v
        for k, v in fields.items()
        if k
        in {"content", "status", "sources", "latency_ms", "token_count", "retrieval_meta", "error_message"}
    }
    if values:
        session.execute(sa_update(Message).where(Message.id == _as_uuid(message_id)).values(**values))
        session.flush()


def get_messages(
    session: Session,
    conversation_id: uuid.UUID | str,
    *,
    limit: int | None = 200,
    before: datetime | None = None,
    order: str = "asc",
) -> list[Message]:
    stmt = select(Message).where(Message.conversation_id == _as_uuid(conversation_id))
    if before is not None:
        stmt = stmt.where(Message.created_at < before)
    direction = Message.created_at.asc() if order == "asc" else Message.created_at.desc()
    stmt = stmt.order_by(direction)
    if limit:
        stmt = stmt.limit(limit)
    return list(session.scalars(stmt).all())


def delete_message(session: Session, message_id: uuid.UUID | str) -> bool:
    message = session.scalar(select(Message).where(Message.id == _as_uuid(message_id)))
    if message is None:
        return False
    conversation = get(session, message.conversation_id)
    session.delete(message)
    if conversation is not None:
        conversation.message_count = max(0, (conversation.message_count or 1) - 1)
    session.flush()
    return True


# --------------------------------------------------------------------------- #
# history windowing
# --------------------------------------------------------------------------- #


def build_history(
    session: Session,
    conversation_id: uuid.UUID | str,
    *,
    token_budget: int = 2000,
    skip_last: int = 0,
    summary: str | None = None,
) -> History:
    """
    Return the most recent turns that fit ``token_budget``, oldest first.

    ``skip_last`` drops the newest N turns (used to exclude the question we are
    about to answer, which the caller passes separately).
    """
    # Newest-first from the DB, then flipped to chronological order: taking
    # ``limit`` ascending would keep the *oldest* turns and silently lose context.
    messages = list(
        reversed(
            get_messages(session, conversation_id, limit=HISTORY_MAX_TURNS * 3 + skip_last, order="desc")
        )
    )
    if skip_last:
        messages = messages[:-skip_last] if skip_last < len(messages) else []

    chosen: list[Message] = []
    used = 0
    for message in reversed(messages):
        if message.status == MessageStatus.ERROR.value and not message.content:
            continue
        cost = estimate_tokens(message.content)
        if chosen and used + cost > token_budget:
            break
        chosen.append(message)
        used += cost
        if len(chosen) >= HISTORY_MAX_TURNS:
            break
    chosen.reverse()

    lc_messages: list[BaseMessage] = []
    for message in chosen:
        text = truncate(message.content, HISTORY_TURN_CHARS)
        if not text:
            continue
        if message.role == MessageRole.USER.value:
            lc_messages.append(HumanMessage(content=text))
        elif message.role == MessageRole.ASSISTANT.value:
            lc_messages.append(AIMessage(content=text))
    return History(
        messages=lc_messages,
        summary=summary or "",
        total_messages=len(messages),
        truncated=len(messages) - len(chosen) > 0,
    )


def export_markdown(
    session: Session, conversation_id: uuid.UUID | str, *, include_sources: bool = True
) -> str | None:
    """Markdown transcript for the "Export" button (also handy for archiving)."""
    conversation = get(session, conversation_id)
    if conversation is None:
        return None
    lines = [f"# {conversation.title}", ""]
    if conversation.model or conversation.temperature is not None:
        settings_bits = [f"model: `{conversation.model}`"] if conversation.model else []
        if conversation.temperature is not None:
            settings_bits.append(f"temperature: {conversation.temperature}")
        lines.append("<!-- " + " · ".join(settings_bits) + " -->")
        lines.append("")
    for message in get_messages(session, conversation.id, limit=1000):
        stamp = message.created_at.strftime("%Y-%m-%d %H:%M") if message.created_at else ""
        lines.append(f"## {message.role.title()} _({stamp})_" if stamp else f"## {message.role.title()}")
        lines.append("")
        lines.append(message.content or "_(empty)_")
        lines.append("")
        if include_sources and message.sources:
            lines.append("Sources:")
            for source in message.sources:
                index = source.get("citation")
                title = source.get("title") or "untitled"
                url = source.get("url") or ""
                heading = source.get("heading_path")
                suffix = f" › {heading}" if heading else ""
                lines.append(f"{index}. [{title}{suffix}]({url})" if url else f"{index}. {title}{suffix}")
            lines.append("")
        lines.append("---")
        lines.append("")
    return "\n".join(lines).strip() + "\n"


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #


def _as_uuid(value: uuid.UUID | str) -> uuid.UUID:
    return value if isinstance(value, uuid.UUID) else uuid.UUID(str(value))
