"""FastAPI dependency aliases (keeps router signatures short and uniform)."""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends
from sqlalchemy.orm import Session

from app.db.database import get_db

#: Injected session for **sync** endpoints. Commit/rollback is handled by ``get_db``.
SessionDep = Annotated[Session, Depends(get_db)]
