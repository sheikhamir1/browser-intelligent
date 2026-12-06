"""
Library organisation endpoints (F-UX-03 collections, F-UX-04 saved views).

Deliberately small: collections are rows here and a nullable FK on documents;
saved views are a name plus the exact filter dict the Library list endpoint
already understands, so applying a view is re-issuing that query.
"""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Response, status
from pydantic import Field
from sqlalchemy import func, select

from app.api.deps import SessionDep
from app.api.serializers import collection_payload, saved_view_payload
from app.core.exceptions import ConflictError, NotFoundError, ValidationError
from app.models import Collection, Document, DocumentCollection, NeverSaveRule, SavedView
from app.schemas.common import ApiModel
from app.services import never_save as never_save_service

router = APIRouter(tags=["organisation"])


class CollectionCreate(ApiModel):
    name: str = Field(min_length=1, max_length=255)
    color: str | None = Field(default=None, max_length=32)


class CollectionUpdate(ApiModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    color: str | None = Field(default=None, max_length=32)


class SavedViewCreate(ApiModel):
    name: str = Field(min_length=1, max_length=255)
    params: dict[str, Any] = Field(default_factory=dict)


def _clean_name(name: str) -> str:
    cleaned = " ".join(str(name or "").split())[:255]
    if not cleaned:
        raise ValidationError("name must not be blank")
    return cleaned


def _collection_counts(session: Any) -> dict[uuid.UUID, int]:
    # Membership-based (move/copy): a copied document counts in each collection.
    rows = session.execute(
        select(DocumentCollection.collection_id, func.count(DocumentCollection.document_id))
        .join(Document, Document.id == DocumentCollection.document_id)
        .where(Document.deleted_at.is_(None))
        .group_by(DocumentCollection.collection_id)
    ).all()
    return {row[0]: int(row[1]) for row in rows if row[0] is not None}


@router.get("/collections", summary="List collections (folders) with document counts")
def list_collections(session: SessionDep) -> dict[str, Any]:
    counts = _collection_counts(session)
    collections = list(session.scalars(select(Collection).order_by(Collection.name.asc())).all())
    return {
        "items": [collection_payload(c, document_count=counts.get(c.id, 0)) for c in collections],
        "count": len(collections),
    }


@router.post("/collections", status_code=status.HTTP_201_CREATED, summary="Create a collection")
def create_collection(payload: CollectionCreate, session: SessionDep) -> dict[str, Any]:
    name = _clean_name(payload.name)
    existing = session.scalar(select(Collection).where(func.lower(Collection.name) == name.lower()))
    if existing is not None:
        raise ConflictError(f"A collection named “{name}” already exists")
    collection = Collection(name=name, color=payload.color)
    session.add(collection)
    session.flush()
    session.commit()
    return collection_payload(collection, document_count=0)


@router.patch("/collections/{collection_id}", summary="Rename / recolour a collection")
def update_collection(collection_id: uuid.UUID, payload: CollectionUpdate, session: SessionDep) -> dict[str, Any]:
    collection = session.get(Collection, collection_id)
    if collection is None:
        raise NotFoundError(f"Collection {collection_id} not found")
    if payload.name is not None:
        name = _clean_name(payload.name)
        clash = session.scalar(
            select(Collection).where(
                func.lower(Collection.name) == name.lower(), Collection.id != collection_id
            )
        )
        if clash is not None:
            raise ConflictError(f"A collection named “{name}” already exists")
        collection.name = name
    if "color" in payload.model_fields_set:
        collection.color = payload.color
    session.commit()
    counts = _collection_counts(session)
    return collection_payload(collection, document_count=counts.get(collection.id, 0))


@router.delete(
    "/collections/{collection_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a collection (documents become unfiled, never deleted)",
)
def delete_collection(collection_id: uuid.UUID, session: SessionDep, response: Response) -> None:
    collection = session.get(Collection, collection_id)
    if collection is None:
        raise NotFoundError(f"Collection {collection_id} not found")
    # FK is ON DELETE SET NULL/CASCADE, but spell it out: deleting the folder
    # must never surprise-delete the pages inside it - they just lose this
    # membership (and the legacy primary pointer if it aimed here).
    session.execute(
        Document.__table__.update()
        .where(Document.collection_id == collection_id)
        .values(collection_id=None)
    )
    session.execute(
        DocumentCollection.__table__.delete().where(DocumentCollection.collection_id == collection_id)
    )
    session.delete(collection)
    session.commit()
    response.status_code = status.HTTP_204_NO_CONTENT


@router.get("/saved-views", summary="List saved Library views")
def list_saved_views(session: SessionDep) -> dict[str, Any]:
    views = list(session.scalars(select(SavedView).order_by(SavedView.created_at.asc())).all())
    return {"items": [saved_view_payload(v) for v in views], "count": len(views)}


@router.post("/saved-views", status_code=status.HTTP_201_CREATED, summary="Save the current Library filters as a view")
def create_saved_view(payload: SavedViewCreate, session: SessionDep) -> dict[str, Any]:
    view = SavedView(name=_clean_name(payload.name), params=dict(payload.params or {}))
    session.add(view)
    session.flush()
    session.commit()
    return saved_view_payload(view)


@router.delete(
    "/saved-views/{view_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a saved view",
)
def delete_saved_view(view_id: uuid.UUID, session: SessionDep, response: Response) -> None:
    view = session.get(SavedView, view_id)
    if view is None:
        raise NotFoundError(f"Saved view {view_id} not found")
    session.delete(view)
    session.commit()
    response.status_code = status.HTTP_204_NO_CONTENT


# --------------------------------------------------------------------------- #
# do-not-save list (F-SAFE-02)
# --------------------------------------------------------------------------- #


class NeverSaveCreate(ApiModel):
    pattern: str = Field(min_length=1, max_length=512)


class NeverSaveCheck(ApiModel):
    url: str = Field(min_length=1, max_length=2048)


def _never_save_payload(rule: NeverSaveRule) -> dict[str, Any]:
    return {"id": rule.id, "pattern": rule.pattern, "created_at": rule.created_at}


@router.get("/never-save", summary="List do-not-save host patterns")
def list_never_save(session: SessionDep) -> dict[str, Any]:
    rules = list(session.scalars(select(NeverSaveRule).order_by(NeverSaveRule.pattern.asc())).all())
    return {"items": [_never_save_payload(r) for r in rules], "count": len(rules)}


@router.post("/never-save", status_code=status.HTTP_201_CREATED, summary="Add a do-not-save pattern")
def create_never_save(payload: NeverSaveCreate, session: SessionDep) -> dict[str, Any]:
    pattern = never_save_service.normalize_pattern(payload.pattern)
    if not pattern:
        raise ValidationError("That does not look like a host pattern (try bank.example.com or *.internal.example.com)")
    existing = session.scalar(select(NeverSaveRule).where(NeverSaveRule.pattern == pattern))
    if existing is not None:
        raise ConflictError(f"“{pattern}” is already on your do-not-save list")
    rule = NeverSaveRule(pattern=pattern)
    session.add(rule)
    session.flush()
    session.commit()
    session.refresh(rule)
    return _never_save_payload(rule)


@router.delete(
    "/never-save/{rule_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove a do-not-save pattern",
)
def delete_never_save(rule_id: uuid.UUID, session: SessionDep, response: Response) -> None:
    rule = session.get(NeverSaveRule, rule_id)
    if rule is None:
        raise NotFoundError(f"Do-not-save rule {rule_id} not found")
    session.delete(rule)
    session.commit()
    response.status_code = status.HTTP_204_NO_CONTENT


@router.post("/never-save/check", summary="Test whether a URL would be blocked")
def check_never_save(payload: NeverSaveCheck, session: SessionDep) -> dict[str, Any]:
    patterns = never_save_service.load_patterns(session)
    pattern = never_save_service.matching_pattern(payload.url, patterns)
    return {
        "url": payload.url,
        "host": never_save_service.host_of_url(payload.url),
        "blocked": pattern is not None,
        "pattern": pattern,
        "reason": never_save_service.blocked_reason(payload.url, patterns),
    }
