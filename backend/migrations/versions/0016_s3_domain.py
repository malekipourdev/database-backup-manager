"""managed S3 spaces: the domain they are served on

Revision ID: 0016
Revises: 0015
Create Date: 2026-12-22
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0016"
down_revision: str | None = "0015"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("s3_spaces", schema=None) as batch_op:
        batch_op.add_column(sa.Column("domain", sa.String(length=255), nullable=True))
        batch_op.add_column(sa.Column("web_kind", sa.String(length=16), nullable=True))
        batch_op.add_column(sa.Column("web_site_path", sa.String(length=500), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("s3_spaces", schema=None) as batch_op:
        batch_op.drop_column("web_site_path")
        batch_op.drop_column("web_kind")
        batch_op.drop_column("domain")
