"""managed S3 spaces: the panel's own access key for browsing files

Revision ID: 0017
Revises: 0016
Create Date: 2026-12-22
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0017"
down_revision: str | None = "0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("s3_spaces", schema=None) as batch_op:
        batch_op.add_column(sa.Column("panel_key_id", sa.String(length=40), nullable=True))
        batch_op.add_column(sa.Column("panel_key_secret_encrypted", sa.Text(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("s3_spaces", schema=None) as batch_op:
        batch_op.drop_column("panel_key_secret_encrypted")
        batch_op.drop_column("panel_key_id")
