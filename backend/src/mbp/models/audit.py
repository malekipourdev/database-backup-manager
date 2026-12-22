from datetime import datetime

from sqlalchemy import JSON, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from mbp.db import Base, UTCDateTime, utcnow


class AuditEvent(Base):
    """Who changed users and their access, and what: kept as a log, never edited."""

    __tablename__ = "audit_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), default=utcnow, nullable=False, index=True
    )
    # The signed-in user (or "name (API: key)") that did it.
    actor: Mapped[str] = mapped_column(String(100), nullable=False)
    # "user.created", "user.updated", "user.deleted", "user.disabled", "user.password_reset", ...
    action: Mapped[str] = mapped_column(String(48), nullable=False)
    # The username the action was about (kept after the user is deleted).
    target: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # What changed; never a password or a secret.
    detail: Mapped[dict | None] = mapped_column(JSON, nullable=True)
