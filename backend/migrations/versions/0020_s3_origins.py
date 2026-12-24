"""Per-space HTTPS origins for externally managed proxies."""

import sqlalchemy as sa
from alembic import op

revision = "0020"
down_revision = "0019"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for name in ("share_origin", "public_origin"):
        op.add_column("s3_spaces", sa.Column(name, sa.String(270), nullable=True))


def downgrade() -> None:
    for name in ("public_origin", "share_origin"):
        op.drop_column("s3_spaces", name)
