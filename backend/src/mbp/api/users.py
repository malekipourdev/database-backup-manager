"""Users and what each may do (admins only; the external API does not carry this)."""

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy.orm import Session

from mbp import permissions as perms
from mbp.api.schemas import (
    PASSWORD_MIN,
    AuditEventOut,
    PasswordConfirm,
    UserCreate,
    UserMeta,
    UserOut,
    UserPasswordReset,
    UserUpdate,
)
from mbp.apiaccess.servers import HIDDEN_AREAS, PANEL_WIDE_AREAS
from mbp.db import get_db
from mbp.models import AdminAccount
from mbp.security.sessions import require_session
from mbp.services.user_service import UserService

router = APIRouter(tags=["users"])


def _out(user: AdminAccount, me: AdminAccount) -> UserOut:
    admin = perms.is_admin(user)
    return UserOut(
        id=user.id,
        username=user.username,
        role=user.role,
        enabled=user.enabled,
        permissions={a: "write" for a in perms.AREAS} if admin else perms.clean(user.permissions),
        server_ids=None if admin else user.server_ids,
        two_factor_enabled=user.totp_enabled,
        last_login_at=user.last_login_at,
        created_at=user.created_at,
        is_you=user.id == me.id,
    )


@router.get("/users/meta", response_model=UserMeta)
def meta() -> UserMeta:
    """The areas, roles and presets the user form is built from."""
    return UserMeta(
        areas=list(perms.AREAS),
        admin_only_areas=list(perms.ADMIN_ONLY_AREAS),
        roles=list(perms.ROLES),
        presets=perms.PRESETS,
        hidden_when_limited=sorted(HIDDEN_AREAS),
        read_only_when_limited=sorted(PANEL_WIDE_AREAS),
        password_min_length=PASSWORD_MIN,
    )


@router.get("/users/audit", response_model=list[AuditEventOut])
def audit(
    before: int | None = Query(default=None, ge=1),
    limit: int = Query(default=50, ge=1, le=200),
    me: AdminAccount = Depends(require_session),
    db: Session = Depends(get_db),
):
    """Changes to users and their access, newest first."""
    return UserService(db, me).audit(limit, before)


@router.get("/users", response_model=list[UserOut])
def list_users(
    me: AdminAccount = Depends(require_session), db: Session = Depends(get_db)
) -> list[UserOut]:
    return [_out(u, me) for u in UserService(db, me).everyone()]


@router.post("/users", response_model=UserOut, status_code=201)
def create_user(
    body: UserCreate, me: AdminAccount = Depends(require_session), db: Session = Depends(get_db)
) -> UserOut:
    user = UserService(db, me).create(
        username=body.username,
        password=body.password.get_secret_value(),
        role=body.role,
        permissions=body.permissions,
        server_ids=body.server_ids,
        admin_password=body.admin_password.get_secret_value(),
    )
    return _out(user, me)


@router.patch("/users/{user_id}", response_model=UserOut)
def update_user(
    user_id: int,
    body: UserUpdate,
    me: AdminAccount = Depends(require_session),
    db: Session = Depends(get_db),
) -> UserOut:
    service = UserService(db, me)
    user = service.update(
        service.get(user_id),
        fields=set(body.model_fields_set),
        role=body.role,
        permissions=body.permissions,
        server_ids=body.server_ids,
        enabled=body.enabled,
        admin_password=body.admin_password.get_secret_value(),
    )
    return _out(user, me)


@router.post("/users/{user_id}/delete", status_code=204)
def delete_user(
    user_id: int,
    body: PasswordConfirm,
    me: AdminAccount = Depends(require_session),
    db: Session = Depends(get_db),
) -> Response:
    """Removes the user, its sessions and its API keys (confirmed with your password)."""
    service = UserService(db, me)
    service.delete(service.get(user_id), body.password.get_secret_value())
    return Response(status_code=204)


@router.post("/users/{user_id}/password", status_code=204)
def reset_password(
    user_id: int,
    body: UserPasswordReset,
    me: AdminAccount = Depends(require_session),
    db: Session = Depends(get_db),
) -> Response:
    service = UserService(db, me)
    service.reset_password(
        service.get(user_id),
        body.new_password.get_secret_value(),
        body.admin_password.get_secret_value(),
    )
    return Response(status_code=204)


@router.post("/users/{user_id}/2fa/disable", status_code=204)
def reset_two_factor(
    user_id: int,
    body: PasswordConfirm,
    me: AdminAccount = Depends(require_session),
    db: Session = Depends(get_db),
) -> Response:
    """Turns off the user's two-step verification (lost phone); they set it up again."""
    service = UserService(db, me)
    service.reset_two_factor(service.get(user_id), body.password.get_secret_value())
    return Response(status_code=204)
