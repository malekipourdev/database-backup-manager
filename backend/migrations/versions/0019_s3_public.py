"""Revocable S3 public links."""

import sqlalchemy as sa
from alembic import op

revision = "0019"
down_revision = "0018"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "s3_public",
        sa.Column("token", sa.String(48), primary_key=True),
        sa.Column(
            "space_id",
            sa.Integer,
            sa.ForeignKey("s3_spaces.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("bucket", sa.String(63), nullable=False),
        sa.Column("bucket_id", sa.String(128), nullable=False),
        sa.Column("key", sa.String(1024), nullable=False),
        sa.Column("key_hash", sa.String(64), nullable=False),
        sa.UniqueConstraint("space_id", "bucket_id", "bucket", "key_hash"),
    )


def downgrade() -> None:
    op.drop_table("s3_public")
