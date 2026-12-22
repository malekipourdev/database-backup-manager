from sqlalchemy import select
from sqlalchemy.orm import Session

from mbp.models import S3Action, S3Space


class S3Repository:
    def __init__(self, db: Session) -> None:
        self.db = db

    def get(self, server_id: int) -> S3Space | None:
        return self.db.scalar(select(S3Space).where(S3Space.server_id == server_id))

    def add(self, space: S3Space) -> None:
        self.db.add(space)

    def delete(self, space: S3Space) -> None:
        self.db.delete(space)

    def add_action(self, entry: S3Action) -> None:
        self.db.add(entry)
