"""Sample dataset endpoints (F-USR-06): load/remove the starter corpus.

Deliberately tiny and idempotent: loading refreshes the same ``sample://``
documents in place, removing deletes every ``source="sample"`` document.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from starlette.concurrency import run_in_threadpool

from app.api.deps import SessionDep
from app.core.logging import get_logger, log_data
from app.services import sample_data

router = APIRouter(tags=["sample"])
logger = get_logger(__name__)


@router.get("/sample", summary="Sample dataset status")
def sample_status(session: SessionDep) -> dict[str, Any]:
    return {"loaded": sample_data.sample_count(session), "available": len(sample_data.SAMPLE_DOCS)}


@router.post("/sample/load", summary="Load (or refresh) the sample dataset")
async def load_sample() -> dict[str, Any]:
    loaded = await run_in_threadpool(sample_data.load_sample_docs)
    job_ids = sample_data.schedule_sample_embeddings(loaded)
    logger.info("sample dataset loaded", extra=log_data(documents=len(loaded)))
    return {
        "loaded": len(loaded),
        "job_ids": [str(j) for j in job_ids],
        "documents": [
            {
                "slug": d["slug"],
                "title": d["title"],
                "chunks": d["chunk_count"],
                "document_id": d["document_id"],
                "job_id": d["job_id"],
            }
            for d in loaded
        ],
    }


@router.post("/sample/remove", summary="Remove every sample document")
def remove_sample(session: SessionDep) -> dict[str, Any]:
    removed = sample_data.remove_sample_docs(session)
    logger.info("sample dataset removed", extra=log_data(documents=removed))
    return {"removed": removed}
