"""Creating and changing the panel's users; every change is written to the audit log.

An admin may do everything and is the only one to manage users. The last enabled admin can
never be removed, disabled or demoted, and nobody can disable or delete their own account.
Every change is confirmed with the password of the admin making it. Passwords are stored as
Argon2id hashes only and never logged or put in the audit log.
"""

import logging

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from mbp import permissions as perms
from mbp.api.errors import ApiError
from mbp.api.scope import known_server_ids
from mbp.models import AdminAccount, ApiKey, ApiRequestLog, AuditEvent, AuthSession
from mbp.repositories.admin_repository import AdminRepository
from mbp.repositories.login_attempt_repository import LoginAttemptRepository
from mbp.security.passwords import hash_password, verify_password
from mbp.services.two_factor_service import disable_two_factor

logger = logging.getLogger(__name__)


class UserService:
    def __init__(self, db: Session, actor: AdminAccount) -> None:
        self.db = db
        self.actor = actor
        self.users = AdminRepository(db)

    # --- reading ---

    def everyone(self) -> list[AdminAccount]:
        return list(self.db.scalars(select(AdminAccount).order_by(AdminAccount.id)))

    def get(self, user_id: int) -> AdminAccount:
        user = self.users.get(user_id)
        if user is None:
            raise ApiError(404, "user_not_found")
        return user

    def audit(self, limit: int, before: int | None = None) -> list[AuditEvent]:
        stmt = select(AuditEvent).order_by(AuditEvent.id.desc()).limit(limit)
        if before is not None:
            stmt = stmt.where(AuditEvent.id < before)
        return list(self.db.scalars(stmt))

    # --- helpers ---

    def _confirm(self, password: str) -> None:
        if not verify_password(self.actor.password_hash, password):
            raise ApiError(403, "wrong_password", fields={"password": "wrong_password"})

    def _record(self, action: str, target: str | None, detail: dict | None = None) -> None:
        self.db.add(
            AuditEvent(actor=self.actor.username[:100], action=action, target=target, detail=detail)
        )
        logger.info("User management: %s did %s on %r", self.actor.username, action, target)

    def _admins_left(self, without: AdminAccount) -> int:
        stmt = (
            select(func.count())
            .select_from(AdminAccount)
            .where(
                AdminAccount.role == perms.ADMIN,
                AdminAccount.enabled.is_(True),
                AdminAccount.id != without.id,
            )
        )
        return self.db.scalar(stmt) or 0

    def _end_sessions(self, user: AdminAccount) -> None:
        self.db.execute(delete(AuthSession).where(AuthSession.admin_id == user.id))

    @staticmethod
    def _check_permissions(given: dict[str, str]) -> dict[str, str]:
        bad = perms.unknown(given)
        if bad:
            raise ApiError(
                422, "validation_error", detail=", ".join(bad), fields={"permissions": "unknown"}
            )
        return perms.clean(given)

    def _grant(
        self, role: str, given: dict[str, str] | None, current: dict[str, str] | None
    ) -> tuple[str, dict[str, str]]:
        """(role, permissions) to store. A preset is copied; explicit permissions that differ
        from the named preset make the user "custom"."""
        if role == perms.ADMIN:
            return role, {}
        if given is not None:
            granted = self._check_permissions(given)
        elif role in perms.PRESETS:
            granted = dict(perms.PRESETS[role])
        else:
            granted = perms.clean(current)
        if role in perms.PRESETS and granted != perms.PRESETS[role]:
            role = perms.CUSTOM
        return role, granted

    # --- changes ---

    def create(
        self,
        *,
        username: str,
        password: str,
        role: str,
        permissions: dict[str, str] | None,
        server_ids: list[int] | None,
        admin_password: str,
    ) -> AdminAccount:
        self._confirm(admin_password)
        if self.users.get_by_username(username) is not None:
            raise ApiError(409, "username_taken", fields={"username": "username_taken"})
        role, granted = self._grant(role, permissions, None)
        servers = None if role == perms.ADMIN else known_server_ids(self.db, server_ids)
        user = self.users.create(username, hash_password(password))
        user.role = role
        user.enabled = True
        user.permissions = granted
        user.server_ids = servers
        self._record(
            "user.created",
            user.username,
            {"role": role, "permissions": granted, "server_ids": servers},
        )
        self.db.commit()
        return user

    def update(
        self,
        user: AdminAccount,
        *,
        fields: set[str],
        role: str | None,
        permissions: dict[str, str] | None,
        server_ids: list[int] | None,
        enabled: bool | None,
        admin_password: str,
    ) -> AdminAccount:
        self._confirm(admin_password)
        changes: dict[str, object] = {}
        new_role = role or user.role
        if (role is not None and role != user.role) or permissions is not None:
            if user.role == perms.ADMIN and new_role != perms.ADMIN and self._admins_left(user) < 1:
                raise ApiError(409, "last_admin")
            if user.id == self.actor.id and new_role != perms.ADMIN:
                raise ApiError(409, "cannot_modify_self")
        if enabled is False and user.enabled and user.role == perms.ADMIN:
            if user.id == self.actor.id:
                raise ApiError(409, "cannot_modify_self")
            if self._admins_left(user) < 1:
                raise ApiError(409, "last_admin")
        if enabled is False and user.id == self.actor.id:
            raise ApiError(409, "cannot_modify_self")

        new_role, granted = self._grant(new_role, permissions, user.permissions)
        if new_role != user.role:
            changes["role"] = [user.role, new_role]
        before = perms.clean(user.permissions) if user.role != perms.ADMIN else {}
        if granted != before:
            changes["permissions"] = {
                area: [before.get(area, "none"), granted.get(area, "none")]
                for area in perms.AREAS
                if before.get(area) != granted.get(area)
            }
        servers = user.server_ids
        if new_role == perms.ADMIN:
            servers = None
        elif "server_ids" in fields:
            servers = known_server_ids(self.db, server_ids)
        if servers != user.server_ids:
            changes["server_ids"] = [user.server_ids, servers]
        user.role, user.permissions, user.server_ids = new_role, granted, servers
        if enabled is not None and enabled != user.enabled:
            user.enabled = enabled
            changes["enabled"] = enabled
            if not enabled:
                self._end_sessions(user)
        if changes:
            action = "user.disabled" if changes.get("enabled") is False else "user.updated"
            if changes.get("enabled") is True and len(changes) == 1:
                action = "user.enabled"
            self._record(action, user.username, changes)
        self.db.commit()
        return user

    def delete(self, user: AdminAccount, admin_password: str) -> None:
        self._confirm(admin_password)
        if user.id == self.actor.id:
            raise ApiError(409, "cannot_modify_self")
        if user.role == perms.ADMIN and user.enabled and self._admins_left(user) < 1:
            raise ApiError(409, "last_admin")
        self._end_sessions(user)
        key_ids = list(self.db.scalars(select(ApiKey.id).where(ApiKey.admin_id == user.id)))
        if key_ids:
            self.db.execute(delete(ApiRequestLog).where(ApiRequestLog.key_id.in_(key_ids)))
            self.db.execute(delete(ApiKey).where(ApiKey.id.in_(key_ids)))
        LoginAttemptRepository(self.db).delete(user.username)
        self._record("user.deleted", user.username, {"api_keys_removed": len(key_ids)})
        self.db.delete(user)
        self.db.commit()

    def reset_password(self, user: AdminAccount, new_password: str, admin_password: str) -> None:
        self._confirm(admin_password)
        self.users.update_password_hash(user, hash_password(new_password))
        # Whoever is signed in with the old password is signed out; a lockout is lifted.
        self._end_sessions(user)
        LoginAttemptRepository(self.db).delete(user.username)
        self._record("user.password_reset", user.username)
        self.db.commit()

    def reset_two_factor(self, user: AdminAccount, admin_password: str) -> None:
        self._confirm(admin_password)
        if not user.totp_enabled:
            raise ApiError(409, "two_factor_not_enabled")
        disable_two_factor(user)
        self._end_sessions(user)
        self._record("user.two_factor_reset", user.username)
        self.db.commit()
