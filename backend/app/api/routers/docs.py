"""
Docs dock endpoints (``/api/docs``).

The product ships its own specification: the repository's root Markdown files
(README, STARTUP, tracker, future, SECURITY). The Docs dock renders them inside
the app so a developer can read the whole spec without leaving the UI.

Two endpoints, no data model:

``GET /api/docs``          - list the Markdown files (name + title + blurb)
``GET /api/docs/{name}``   - one file's raw Markdown text

Security: only top-level ``*.md`` files are listed, and ``{name}`` is matched
against that exact list before it is read - so ``../`` traversal and non-Markdown
files can never be served. A missing docs directory simply yields an empty list
(e.g. a slim container image that does not copy the Markdown), which the UI shows
as a friendly empty state instead of an error.
"""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, HTTPException, status

from app.core.config import settings
from app.core.logging import get_logger, log_data

logger = get_logger(__name__)
router = APIRouter(prefix="/docs", tags=["docs"])

#: Preferred display order; anything else is appended alphabetically.
_ORDER = ["README.md", "API-RECIPES.md", "MODELS.md", "STARTUP.md", "future.md", "tracker.md", "SECURITY.md"]


def _docs_dir() -> Path:
    return Path(settings.docs_path)


def _title_for(path: Path) -> str:
    """Human title: first ``# heading`` if present, else the file stem."""
    try:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                stripped = line.strip()
                if stripped.startswith("# "):
                    return stripped[2:].strip()
                # Stop early: a title is at the top, not halfway down.
                if stripped and not stripped.startswith("#"):
                    break
    except OSError:
        pass
    return path.stem


def _blurb_for(path: Path, *, limit: int = 180) -> str:
    """First non-empty, non-heading paragraph line - a one-line preview."""
    try:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                stripped = line.strip()
                if not stripped or stripped.startswith(("#", ">", "-", "*", "|", "`", "```")):
                    continue
                return stripped[:limit].rstrip() + ("…" if len(stripped) > limit else "")
    except OSError:
        pass
    return ""


def _list_files() -> list[Path]:
    directory = _docs_dir()
    if not directory.is_dir():
        return []
    files = [entry for entry in directory.iterdir() if entry.is_file() and entry.suffix.lower() == ".md"]
    rank = {name: index for index, name in enumerate(_ORDER)}
    files.sort(key=lambda p: (rank.get(p.name, len(_ORDER)), p.name.lower()))
    return files


@router.get("", summary="List the repository's Markdown documents")
def list_docs() -> dict:
    """Names, titles and one-line blurbs for the Docs dock's file list."""
    directory = _docs_dir()
    items = [
        {
            "name": path.name,
            "title": _title_for(path),
            "blurb": _blurb_for(path),
        }
        for path in _list_files()
    ]
    return {"items": items, "count": len(items), "source": str(directory)}


@router.get("/{name}", summary="Read one Markdown document")
def get_doc(name: str) -> dict:
    """
    Return one file's raw Markdown.

    ``name`` must exactly match a listed ``*.md`` file (basename only), which is
    what makes path traversal impossible: an unknown or non-Markdown name is a
    404 before anything touches the filesystem.
    """
    # Reject anything that is not a bare filename up front.
    if name != Path(name).name or not name.lower().endswith(".md"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Document {name!r} not found")

    match = next((path for path in _list_files() if path.name == name), None)
    if match is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Document {name!r} not found")

    try:
        content = match.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:  # noqa: BLE001 - a read race / permission issue is a 404 to the client
        logger.warning("docs read failed", extra=log_data(name=name, error=str(exc)[:160]))
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Document {name!r} could not be read") from exc

    return {"name": match.name, "title": _title_for(match), "content": content}