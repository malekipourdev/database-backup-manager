"""Several users with their own permissions and servers: managing them, and the guarantee that
every route of the dashboard and of the external API is held to them."""

import re
import subprocess
import sys

import pytest

from mbp import permissions as perms
from mbp.apiaccess.keys import limiter
from mbp.models import ApiKey, AuditEvent, AuthSession
from mbp.repositories.admin_repository import AdminRepository
from mbp.repositories.session_repository import SessionRepository
from mbp.security.passwords import hash_password
from mbp.security.sessions import COOKIE_NAME
from tests.api.test_api_servers import world  # noqa: F401  (fixture)
from tests.api.test_external_api import bearer, make_key
from tests.api.test_route_coverage import PUBLIC, all_routes
from tests.conftest import ADMIN_PASSWORD, ADMIN_USERNAME, BACKEND_DIR

PASSWORD = "User-pass-1234"


def make_user(db, name="ann", role="viewer", permissions=None, server_ids=None, enabled=True):
    user = AdminRepository(db).create(name, hash_password(PASSWORD))
    user.role = role
    user.enabled = enabled
    user.permissions = permissions if permissions is not None else dict(perms.PRESETS.get(role, {}))
    user.server_ids = server_ids
    db.commit()
    return user


def sign_in_as(client, db, user) -> None:
    token = SessionRepository(db).create(user.id)
    db.commit()
    client.cookies.clear()
    client.cookies.set(COOKIE_NAME, token)


@pytest.fixture(autouse=True)
def _limits():
    limiter.clear()


def denied(response) -> bool:
    return response.status_code == 403 and response.json().get("code") == "permission_denied"


def dashboard_routes(app):
    return sorted(
        r
        for r in all_routes(app)
        if r not in PUBLIC and r[1].startswith("/api/") and not r[1].startswith("/api/v1/")
    )


def request(client, method, path, **kw):
    return client.request(method, re.sub(r"\{[^}]+\}", "1", path), json={}, **kw)


# --- every route is covered ---


def operations(app):
    """(method, path) -> its area (the first OpenAPI tag)."""
    return {
        (method.upper(), path): (op.get("tags") or [""])[0]
        for path, ops in app.openapi()["paths"].items()
        for method, op in ops.items()
    }


def test_every_route_belongs_to_an_area_the_check_knows(app):
    """A route is checked by its area (OpenAPI tag). One tagged with something the check does
    not know is refused to everyone but admins, so this fails when someone adds a new area:
    it must be added to the scopes (and so to the users' permissions) on purpose."""
    known = {*perms.AREAS, *perms.ADMIN_ONLY_AREAS, *perms.SELF_TAGS}
    unchecked = {"/api/health", "/api/auth/login", "/api/auth/login/2fa"}
    unchecked |= {"/api/v1/health", "/api/v1/openapi.json", "/api/v1/docs", "/api/v1/redoc"}
    unchecked |= {"/api/v1/me", "/api/v1/catalog"}
    checked = 0
    for (method, path), area in operations(app).items():
        if path in unchecked:
            continue
        assert area in known, (method, path, area)
        checked += 1
    assert checked > 100


def test_a_user_without_any_access_is_refused_everywhere(app, client, db):
    user = make_user(db, "none", "custom", {})
    sign_in_as(client, db, user)
    refused = 0
    for method, path in dashboard_routes(app):
        if path.startswith("/api/auth/"):
            continue
        response = request(client, method, path)
        assert response.status_code == 403, (method, path, response.text)
        assert response.json()["code"] == "permission_denied", (method, path)
        refused += 1
    assert refused > 100


def test_the_external_api_holds_a_keys_user_to_the_users_rights(app, client, db):
    user = make_user(db, "none", "custom", {})
    _, secret = make_key(db, user, ("*",))
    for method, path in sorted(all_routes(app)):
        if not path.startswith("/api/v1/") or (method, path) in PUBLIC:
            continue
        if path in ("/api/v1/me", "/api/v1/catalog", "/api/v1/docs", "/api/v1/redoc"):
            continue
        if path == "/api/v1/openapi.json":
            continue
        response = request(client, method, path, headers=bearer(secret))
        assert response.status_code == 403, (method, path, response.text)
        assert response.json()["code"] == "permission_denied", (method, path)


def test_a_viewer_reads_what_it_is_granted_and_changes_nothing(app, client, db):
    sign_in_as(client, db, make_user(db, "vera", "viewer"))
    areas = operations(app)
    for method, path in dashboard_routes(app):
        if path.startswith("/api/auth/"):
            continue
        area = areas[(method, path)]
        response = request(client, method, path)
        reads = perms.needed_level(method, area, path.removeprefix("/api")) == "read"
        if reads and area in perms.PRESETS["viewer"]:
            assert not denied(response), (method, path)
        else:
            assert response.status_code == 403, (method, path, response.text)
            assert response.json()["code"] == "permission_denied"


def test_an_operator_works_but_does_not_touch_alert_routing(auth_client, client, db):
    sign_in_as(client, db, make_user(db, "olga", "operator"))
    assert client.get("/api/schedules").status_code == 200
    assert client.get("/api/bots").status_code == 403
    assert client.put("/api/notifications/settings", json={}).status_code == 403
    assert client.get("/api/users").status_code == 403
    assert client.get("/api/api-access/keys").status_code == 403
    assert client.get("/api/servers").status_code == 200


def test_downloading_a_backup_needs_write_on_backups(client, db):
    viewer = make_user(db, "vera", "viewer")
    sign_in_as(client, db, viewer)
    response = client.get("/api/backups/runs/1/download")
    assert response.status_code == 403 and response.json()["code"] == "permission_denied"


# --- servers ---


def test_a_user_sees_only_their_servers(auth_client, client, db, world):  # noqa: F811
    a, b = world.servers["a"], world.servers["b"]
    user = make_user(db, "sam", "operator", server_ids=[a])
    sign_in_as(client, db, user)
    assert [s["id"] for s in client.get("/api/servers").json()] == [a]
    assert client.get(f"/api/servers/{b}").status_code == 404
    assert client.get(f"/api/servers/{a}").status_code == 200
    assert client.get(f"/api/instances/{world.instances['b']}").status_code == 404
    names = [i["name"] for i in client.get("/api/instances").json()]
    assert names == ["db-a"]
    # the panel-wide areas stay closed to someone limited to some servers
    assert client.get("/api/bots").status_code == 403
    assert client.get("/api/webhooks").status_code == 403
    me = client.get("/api/auth/me").json()
    assert me["server_ids"] == [a]
    assert me["permissions"]["bots"] == "none" and me["permissions"]["storage"] == "read"


def test_a_key_is_held_to_its_users_servers(client, db, world):  # noqa: F811
    a = world.servers["a"]
    user = make_user(db, "sam", "operator", server_ids=[a])
    _, secret = make_key(db, user, ("*",))
    response = client.get("/api/v1/servers", headers=bearer(secret))
    assert [s["id"] for s in response.json()] == [a]
    assert (
        client.get(f"/api/v1/servers/{world.servers['b']}", headers=bearer(secret)).status_code
        == 404
    )


def test_a_server_added_by_a_limited_user_joins_their_servers(client, db, world):  # noqa: F811
    user = make_user(db, "sam", "operator", {"servers": "write"}, server_ids=[world.servers["a"]])
    sign_in_as(client, db, user)
    response = client.post("/api/servers", json={"name": "c", "host": "10.0.0.9"})
    assert response.status_code == 201, response.text
    db.refresh(user)
    assert response.json()["server"]["id"] in user.server_ids


# --- managing users ---


def body(**kw):
    return {
        "username": "Dana",
        "password": PASSWORD,
        "role": "operator",
        "admin_password": ADMIN_PASSWORD,
        **kw,
    }


def test_admin_creates_a_user_who_can_sign_in(auth_client, db, app):
    assert auth_client.post("/api/users", json=body(admin_password="nope")).status_code == 403
    response = auth_client.post("/api/users", json=body())
    assert response.status_code == 201, response.text
    created = response.json()
    assert created["username"] == "dana" and created["role"] == "operator"
    assert created["permissions"] == perms.PRESETS["operator"]
    assert "password" not in response.text
    stored = AdminRepository(db).get_by_username("dana")
    assert stored.password_hash.startswith("$argon2") and PASSWORD not in stored.password_hash

    auth_client.cookies.clear()
    login = auth_client.post("/api/auth/login", json={"username": "Dana", "password": PASSWORD})
    assert login.status_code == 200
    assert auth_client.get("/api/auth/me").json()["role"] == "operator"
    assert auth_client.get("/api/users").status_code == 403


def test_creating_validates_the_input(auth_client):
    assert auth_client.post("/api/users", json=body(password="short")).status_code == 422
    assert auth_client.post("/api/users", json=body(username="a b")).status_code == 422
    unknown = auth_client.post("/api/users", json=body(permissions={"nothing": "write"}))
    assert unknown.status_code == 422 and unknown.json()["fields"] == {"permissions": "unknown"}
    servers = auth_client.post("/api/users", json=body(server_ids=[9999]))
    assert servers.status_code == 422
    assert auth_client.post("/api/users", json=body()).status_code == 201
    taken = auth_client.post("/api/users", json=body(username="DANA"))
    assert taken.status_code == 409 and taken.json()["code"] == "username_taken"
    taken = auth_client.post("/api/users", json=body(username=ADMIN_USERNAME))
    assert taken.status_code == 409


def test_permissions_that_differ_from_the_preset_make_a_custom_role(auth_client):
    created = auth_client.post(
        "/api/users", json=body(role="viewer", permissions={"containers": "write"})
    ).json()
    assert created["role"] == "custom" and created["permissions"] == {"containers": "write"}
    preset = auth_client.post(
        "/api/users", json=body(username="eve", role="viewer", permissions=perms.PRESETS["viewer"])
    ).json()
    assert preset["role"] == "viewer"


def test_editing_permissions_takes_effect_at_once_and_is_audited(auth_client, client, db):
    user = make_user(db, "vera", "viewer")
    sign_in_as(client, db, user)
    assert client.get("/api/schedules").status_code == 200
    assert client.put("/api/schedules/1", json={}).status_code == 403
    admin_token = SessionRepository(db).create(AdminRepository(db).get_by_username("admin").id)
    db.commit()
    # back to the admin
    client.cookies.set(COOKIE_NAME, admin_token)
    response = client.patch(
        f"/api/users/{user.id}",
        json={
            "role": "custom",
            "permissions": {"schedules": "write"},
            "admin_password": ADMIN_PASSWORD,
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["permissions"] == {"schedules": "write"}
    event = db.query(AuditEvent).filter_by(action="user.updated").one()
    assert event.actor == "admin" and event.target == "vera"
    assert event.detail["permissions"]["schedules"] == ["read", "write"]
    listed = client.get("/api/users/audit").json()
    assert listed[0]["action"] == "user.updated"
    assert PASSWORD not in str(listed)


def test_disabling_ends_sessions_and_blocks_sign_in_and_keys(auth_client, client, db):
    user = make_user(db, "vera", "viewer")
    _, secret = make_key(db, user, ("*",))
    token = SessionRepository(db).create(user.id)
    db.commit()
    response = auth_client.patch(
        f"/api/users/{user.id}", json={"enabled": False, "admin_password": ADMIN_PASSWORD}
    )
    assert response.status_code == 200 and response.json()["enabled"] is False
    assert db.query(AuthSession).filter_by(admin_id=user.id).count() == 0
    auth_client.cookies.clear()
    auth_client.cookies.set(COOKIE_NAME, token)
    assert auth_client.get("/api/auth/me").status_code == 401
    auth_client.cookies.clear()
    login = auth_client.post("/api/auth/login", json={"username": "vera", "password": PASSWORD})
    assert login.status_code == 401 and login.json()["code"] == "invalid_credentials"
    key_use = auth_client.get("/api/v1/servers", headers=bearer(secret))
    assert key_use.status_code == 403 and key_use.json()["code"] == "user_disabled"


def test_the_last_admin_stays_and_nobody_removes_themselves(auth_client, db, admin):
    me = admin.id
    for patch in ({"enabled": False}, {"role": "viewer"}):
        response = auth_client.patch(
            f"/api/users/{me}", json={**patch, "admin_password": ADMIN_PASSWORD}
        )
        assert response.status_code == 409, response.text
    delete = auth_client.post(f"/api/users/{me}/delete", json={"password": ADMIN_PASSWORD})
    assert delete.status_code == 409 and delete.json()["code"] == "cannot_modify_self"

    second = make_user(db, "boss", "admin")
    # a second admin can be demoted again, but not the last one
    ok = auth_client.patch(
        f"/api/users/{second.id}", json={"role": "viewer", "admin_password": ADMIN_PASSWORD}
    )
    assert ok.status_code == 200
    again = auth_client.patch(
        f"/api/users/{me}", json={"role": "viewer", "admin_password": ADMIN_PASSWORD}
    )
    assert again.status_code == 409


def test_an_admin_other_than_the_last_can_be_removed_with_its_keys(auth_client, db):
    second = make_user(db, "boss", "admin")
    make_key(db, second, ("*",))
    token = SessionRepository(db).create(second.id)
    db.commit()
    assert (
        auth_client.post(f"/api/users/{second.id}/delete", json={"password": "wrong"}).status_code
        == 403
    )
    assert (
        auth_client.post(
            f"/api/users/{second.id}/delete", json={"password": ADMIN_PASSWORD}
        ).status_code
        == 204
    )
    assert db.query(ApiKey).count() == 0
    assert (
        db.query(AuthSession).filter_by(token_hash=SessionRepository(db).get_valid.__name__).count()
        == 0
    )
    assert token
    event = db.query(AuditEvent).filter_by(action="user.deleted").one()
    assert event.target == "boss"


def test_resetting_a_password_ends_sessions_and_lifts_the_lockout(auth_client, client, db):
    user = make_user(db, "vera", "viewer")
    SessionRepository(db).create(user.id)
    db.commit()
    for _ in range(5):
        client.post("/api/auth/login", json={"username": "vera", "password": "x"})
    path = f"/api/users/{user.id}/password"
    short = auth_client.post(path, json={"new_password": "short", "admin_password": ADMIN_PASSWORD})
    assert short.status_code == 422
    new = "Brand-new-pass-77"
    done = auth_client.post(path, json={"new_password": new, "admin_password": ADMIN_PASSWORD})
    assert done.status_code == 204
    assert db.query(AuthSession).filter_by(admin_id=user.id).count() == 0
    auth_client.cookies.clear()
    login = auth_client.post("/api/auth/login", json={"username": "vera", "password": new})
    assert login.status_code == 200
    audit = db.query(AuditEvent).filter_by(action="user.password_reset").one()
    assert audit.detail is None and new not in str(audit.__dict__)


def test_two_step_verification_can_be_reset_for_a_user(auth_client, db):
    user = make_user(db, "vera", "viewer")
    user.totp_enabled = True
    user.totp_secret_encrypted = "x"
    db.commit()
    path = f"/api/users/{user.id}/2fa/disable"
    assert auth_client.post(path, json={"password": "wrong"}).status_code == 403
    assert auth_client.post(path, json={"password": ADMIN_PASSWORD}).status_code == 204
    db.refresh(user)
    assert user.totp_enabled is False and user.totp_secret_encrypted is None
    assert auth_client.post(path, json={"password": ADMIN_PASSWORD}).status_code == 409


def test_users_change_their_own_password(client, db):
    user = make_user(db, "vera", "viewer")
    sign_in_as(client, db, user)
    other = SessionRepository(db).create(user.id)
    db.commit()
    bad = client.post(
        "/api/auth/password", json={"current_password": "no", "new_password": "Another-pass-99"}
    )
    assert bad.status_code == 403
    ok = client.post(
        "/api/auth/password", json={"current_password": PASSWORD, "new_password": "Another-pass-99"}
    )
    assert ok.status_code == 204
    assert client.get("/api/auth/me").status_code == 200  # this sign-in stays
    assert SessionRepository(db).get_valid(other, 60) is None


def test_meta_lists_areas_and_presets(auth_client):
    meta = auth_client.get("/api/users/meta").json()
    assert "instances" in meta["areas"] and "users" in meta["admin_only_areas"]
    assert set(meta["roles"]) == {"admin", "operator", "viewer", "custom"}
    assert "bots" in meta["hidden_when_limited"]


# --- the migration ---


def test_the_migration_upgrades_and_downgrades(tmp_path):
    import os

    env = {**os.environ, "MBP_DATABASE_URL": f"sqlite:///{tmp_path / 'm.db'}"}

    def alembic(*args):
        result = subprocess.run(
            [sys.executable, "-m", "alembic", *args],
            cwd=BACKEND_DIR,
            env=env,
            capture_output=True,
            text=True,
        )
        assert result.returncode == 0, result.stderr
        return result

    import sqlite3

    alembic("upgrade", "0017")
    con = sqlite3.connect(tmp_path / "m.db")
    con.execute(
        "insert into admin_accounts (username, password_hash, totp_enabled, created_at, updated_at)"
        " values ('old', 'h', 0, '2026-01-01', '2026-01-01')"
    )
    con.commit()
    alembic("upgrade", "head")
    role, enabled = con.execute("select role, enabled from admin_accounts").fetchone()
    assert role == "admin" and enabled == 1
    assert con.execute("select count(*) from audit_events").fetchone()[0] == 0
    alembic("downgrade", "0017")
    columns = [r[1] for r in con.execute("pragma table_info(admin_accounts)")]
    assert "role" not in columns and "permissions" not in columns
    assert not con.execute("select name from sqlite_master where name = 'audit_events'").fetchall()
    alembic("upgrade", "head")
    con.close()
