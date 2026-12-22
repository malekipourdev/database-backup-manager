"""What a signed-in user may do: a level per area of the panel, and the servers they reach.

An area is the OpenAPI tag of the endpoints (the same areas the API keys' scopes use). A user
has `none`, `read` or `write` on each (write implies read). Users with the role "admin" may do
everything, and only they reach the two admin-only areas: users and API access.

Every route, in the dashboard's /api and in the external /api/v1, runs `enforce_permissions`:
a route whose tag is not known here is refused to everyone but admins, so a new route cannot
be left open by accident (tests/api/test_users.py checks it).

Limited servers (AdminAccount.server_ids) work like an API key's servers: see
mbp.apiaccess.servers, which also hides the panel-wide areas from such users.
"""

from fastapi import Depends, Request

from mbp.api.errors import ApiError
from mbp.apiaccess import scopes
from mbp.apiaccess.servers import HIDDEN_AREAS, PANEL_WIDE_AREAS
from mbp.models import AdminAccount
from mbp.security.sessions import require_session, user_servers

ADMIN = "admin"
CUSTOM = "custom"
LEVELS = ("none", "read", "write")
# Areas only admins reach: they decide who may do what.
ADMIN_ONLY_AREAS: tuple[str, ...] = ("api-access", "users")
# Assignable to other users, in the order the panel lists them.
AREAS: tuple[str, ...] = scopes.AREAS
# Routes of the signed-in user's own account (password, two-step verification, who am I).
SELF_TAGS = frozenset({"auth"})

# Presets for the role selector; what a preset grants is copied onto the user when chosen,
# so changing a preset later never changes anyone silently.
PRESETS: dict[str, dict[str, str]] = {
    "operator": {
        "servers": "read",
        "instances": "write",
        "backups": "write",
        "backup-settings": "read",
        "schedules": "write",
        "storage": "read",
        "containers": "write",
        "projects": "write",
        "webservers": "write",
        "s3": "write",
        "notifications": "read",
    },
    "viewer": {
        "servers": "read",
        "instances": "read",
        "backups": "read",
        "backup-settings": "read",
        "schedules": "read",
        "storage": "read",
        "containers": "read",
        "projects": "read",
        "webservers": "read",
        "s3": "read",
        "notifications": "read",
    },
}
ROLES: tuple[str, ...] = (ADMIN, *PRESETS, CUSTOM)


def is_admin(user: AdminAccount) -> bool:
    return user.role == ADMIN


def clean(permissions: dict[str, str] | None) -> dict[str, str]:
    """Known areas with read or write only, in the panel's order."""
    given = permissions or {}
    return {a: given[a] for a in AREAS if given.get(a) in ("read", "write")}


def unknown(permissions: dict[str, str]) -> list[str]:
    return [k for k, v in permissions.items() if k not in AREAS or v not in LEVELS]


def level(user: AdminAccount, area: str) -> str:
    """The level the user really has on an area: their grant, less what limits on servers
    take away (areas of the whole panel, and writing its settings)."""
    if is_admin(user):
        return "write"
    if area in ADMIN_ONLY_AREAS:
        return "none"
    granted = clean(user.permissions).get(area, "none")
    if user_servers(user) is not None:
        if area in HIDDEN_AREAS:
            return "none"
        if area in PANEL_WIDE_AREAS and granted == "write":
            return "read"
    return granted


def effective(user: AdminAccount) -> dict[str, str]:
    """The level on every area (also the admin-only ones), as the panel shows it."""
    return {area: level(user, area) for area in (*AREAS, *ADMIN_ONLY_AREAS)}


def needed_level(method: str, area: str, path: str) -> str:
    """ "read" or "write" for a request; downloading a backup counts as writing backups,
    as the dumps hold all the data of the databases."""
    if area == "backups" and path.endswith("/download"):
        return "write"
    return scopes.required_scope(method, area, path).rpartition(":")[2]


def may(user: AdminAccount, area: str, needed: str) -> bool:
    have = level(user, area)
    return have == "write" or (needed == "read" and have == "read")


def enforce_permissions(request: Request, user: AdminAccount = Depends(require_session)) -> None:
    """Refuses (403 `permission_denied`) what the signed-in user has no right to."""
    if is_admin(user):
        return
    route = request.scope.get("route")
    tags = getattr(route, "tags", None) or []
    area = tags[0] if tags else ""
    if area in SELF_TAGS:
        return
    path = getattr(route, "path", "")
    needed = needed_level(request.method, area, path)
    if area not in AREAS or not may(user, area, needed):
        # Not "insufficient_scope": that is the API key's own refusal.
        request.state.api_error = "permission_denied"
        raise ApiError(403, "permission_denied", detail=f"{area}:{needed}")
