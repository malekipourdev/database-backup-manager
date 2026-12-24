from datetime import datetime

from sqlalchemy import ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from mbp.db import Base, UTCDateTime, utcnow


class S3Space(Base):
    """The managed S3 space of a server (at most one), run by that server's agent."""

    __tablename__ = "s3_spaces"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    # Unique: one space per server. A server with a space cannot be deleted.
    server_id: Mapped[int] = mapped_column(
        ForeignKey("servers.id", ondelete="CASCADE"), nullable=False, unique=True
    )
    # installing | running | stopped | unhealthy | failed | removed (data kept, no service)
    state: Mapped[str] = mapped_column(String(16), nullable=False)
    version: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # Fernet token of the S3 service's admin token; never returned by the API or logged.
    admin_token_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    # The reason of the last failure, as an error code (and a short detail).
    last_error: Mapped[str | None] = mapped_column(String(300), nullable=True)
    # The domain the host's web server serves the space on (nginx or Apache, set up from the
    # panel), the web server's kind and the site file it created; all NULL without a domain.
    domain: Mapped[str | None] = mapped_column(String(255), nullable=True)
    share_origin: Mapped[str | None] = mapped_column(String(270))
    public_origin: Mapped[str | None] = mapped_column(String(270))
    web_kind: Mapped[str | None] = mapped_column(String(16), nullable=True)
    web_site_path: Mapped[str | None] = mapped_column(String(500), nullable=True)
    # The panel's own access key, to show and manage the files in the space; the secret is
    # stored encrypted and never leaves the panel (the keys page does not list this key).
    panel_key_id: Mapped[str | None] = mapped_column(String(40), nullable=True)
    panel_key_secret_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    installed_at: Mapped[datetime | None] = mapped_column(UTCDateTime(), nullable=True)
    last_seen_at: Mapped[datetime | None] = mapped_column(UTCDateTime(), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime(), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), default=utcnow, onupdate=utcnow, nullable=False
    )


class S3Action(Base):
    """Audit log: every change asked of an S3 space, by whom, from where, and the outcome."""

    __tablename__ = "s3_actions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), default=utcnow, nullable=False, index=True
    )
    actor: Mapped[str] = mapped_column(String(100), nullable=False)
    # panel | api
    source: Mapped[str] = mapped_column(String(16), nullable=False)
    server_id: Mapped[int | None] = mapped_column(
        ForeignKey("servers.id", ondelete="SET NULL"), nullable=True, index=True
    )
    server_name: Mapped[str] = mapped_column(String(60), nullable=False, default="")
    # install | start | stop | remove | delete_data
    action: Mapped[str] = mapped_column(String(16), nullable=False)
    # "ok" or an error code
    result: Mapped[str] = mapped_column(String(64), nullable=False)
    detail: Mapped[str | None] = mapped_column(String(300), nullable=True)


class S3Public(Base):
    """An empty key publishes every object at this bucket alias."""

    __tablename__ = "s3_public"
    __table_args__ = (UniqueConstraint("space_id", "bucket_id", "bucket", "key_hash"),)

    token: Mapped[str] = mapped_column(String(48), primary_key=True)
    space_id: Mapped[int] = mapped_column(ForeignKey("s3_spaces.id", ondelete="CASCADE"))
    bucket: Mapped[str] = mapped_column(String(63))
    bucket_id: Mapped[str] = mapped_column(String(128))
    key: Mapped[str] = mapped_column(String(1024))
    key_hash: Mapped[str] = mapped_column(String(64))
