"""The managed S3 space: the panel's rules over a (faked) agent, and the audit log."""

import json

import pytest

from mbp.api.errors import ApiError
from mbp.db import get_sessionmaker, utcnow
from mbp.models import ContainerSettings, S3Action, S3Space, Server


class FakeS3Agent:
    """The parts of AgentClient the S3 page uses, with the S3 service kept in memory."""

    def __init__(self) -> None:
        self.capable = True
        self.down: str | None = None
        self.install_error: ApiError | None = None
        self.container: str | None = None  # None | running | stopped
        self.data = False
        self.tokens: list[str] = []
        self.calls: list[str] = []
        self.buckets_capable = True
        self.bucket_data: dict[str, dict] = {}
        self.key_data: dict[str, dict] = {}
        self.objects: set[str] = set()
        self.files: dict[str, dict[str, bytes]] = {}
        self.object_calls: list[tuple[str, dict]] = []
        self.objects_capable = True
        self.loopback = True
        self.sites: list[dict] = []
        self.certs: dict[str, dict] = {}
        self.web_result: dict = {"ok": True}
        self.web_calls: list[tuple] = []

    def capabilities(self) -> dict:
        if self.down:
            raise ApiError(503, self.down)
        return {
            "s3": self.capable,
            "s3_buckets": self.capable and self.buckets_capable,
            "s3_objects": self.capable and self.objects_capable,
        }

    def _status(self) -> dict:
        if self.container is None:
            return {"installed": False, "state": "absent", "data_exists": self.data}
        return {
            "installed": True,
            "state": self.container,
            "data_exists": self.data,
            "version": "v2.6.0",
            "uptime_seconds": 42 if self.container == "running" else None,
            "loopback": self.loopback,
        }

    def s3_status(self) -> dict:
        return self._status()

    def s3_logs(self, tail: int) -> dict:
        return {"lines": [{"stream": "stdout", "time": None, "text": "ready"}], "truncated": False}

    def s3_install(self, admin_token: str, rpc_secret: str) -> dict:
        self.calls.append("install")
        self.tokens += [admin_token, rpc_secret]
        if self.install_error:
            raise self.install_error
        if self.container:
            raise ApiError(409, "s3_exists")
        self.container, self.data = "running", True
        return self._status()

    def s3_admin(self, path: str, payload: dict) -> dict:
        assert payload["admin_token"] == self.tokens[0], "the stored admin token is sent"
        self.calls.append(path)
        name = payload.get("name")
        if path == "buckets/list":
            return {"buckets": [self._bucket(n) for n in sorted(self.bucket_data)]}
        if path == "buckets/create":
            if name in self.bucket_data:
                raise ApiError(409, "s3_conflict", "bucket exists")
            self.bucket_data[name] = {
                "max_size": payload["max_size"],
                "max_objects": payload["max_objects"],
                "grants": {},
            }
            return self._bucket(name)
        if path in ("buckets/quota", "buckets/delete", "grants") and (
            (name or payload.get("bucket")) not in self.bucket_data
        ):
            raise ApiError(404, "s3_not_found")
        if path == "buckets/quota":
            self.bucket_data[name].update(
                max_size=payload["max_size"], max_objects=payload["max_objects"]
            )
            return self._bucket(name)
        if path == "buckets/delete":
            if name in self.objects or self.files.get(name):
                raise ApiError(409, "s3_conflict", "bucket not empty")
            del self.bucket_data[name]
            return {}
        if path == "keys/list":
            return {"keys": [self._key(k) for k in self.key_data]}
        if path == "keys/create":
            key_id = f"GK{len(self.key_data):024x}"
            self.key_data[key_id] = {"name": name}
            return {**self._key(key_id), "secret_key": "S" * 64}
        if path == "keys/delete":
            del self.key_data[payload["key_id"]]
            return {}
        if path == "grants":
            grants = self.bucket_data[payload["bucket"]]["grants"]
            flags = (payload["read"], payload["write"], payload["owner"])
            if any(flags):
                grants[payload["key_id"]] = flags
            else:
                grants.pop(payload["key_id"], None)
            return self._bucket(payload["bucket"])
        raise AssertionError(path)

    # --- the files: the fake S3 only serves keys that were granted to the bucket ---

    def _allowed(self, payload: dict) -> dict[str, bytes]:
        bucket = payload["bucket"]
        grants = self.bucket_data.get(bucket, {}).get("grants", {})
        flags = grants.get(payload["key_id"])
        if flags is None or not (flags[0] and flags[1]):
            raise ApiError(403, "s3_object_denied")
        return self.files.setdefault(bucket, {})

    def s3_objects(self, path: str, payload: dict) -> dict:
        self.object_calls.append((path, payload))
        files = self._allowed(payload)
        if path == "list":
            prefix = payload["prefix"]
            folders, found = set(), []
            for key in sorted(files):
                if not key.startswith(prefix) or key == prefix:
                    continue
                rest = key[len(prefix) :]
                if "/" in rest:
                    folders.add(prefix + rest.split("/")[0] + "/")
                else:
                    found.append(
                        {
                            "key": key,
                            "size": len(files[key]),
                            "modified": "2026-12-22T10:00:00+00:00",
                        }
                    )
            return {"folders": sorted(folders), "files": found, "next_token": None}
        if path == "folder":
            files[payload["key"]] = b""
            return {}
        if path == "head":
            if payload["key"] not in files:
                raise ApiError(404, "s3_object_not_found")
            return {"size": len(files[payload["key"]]), "type": "text/plain"}
        if path == "delete":
            files.pop(payload["key"], None)
            return {}
        if path == "delete-prefix":
            gone = [k for k in files if k.startswith(payload["prefix"])]
            for key in gone:
                del files[key]
            return {"deleted": len(gone)}
        if path == "share":
            return {"url": f"{payload['endpoint']}/{payload['bucket']}/{payload['key']}?sig=x"}
        raise AssertionError(path)

    def s3_download(self, payload: dict):
        self.object_calls.append(("download", payload))
        files = self._allowed(payload)
        if payload["key"] not in files:
            raise ApiError(404, "s3_object_not_found")
        data = files[payload["key"]]

        class Response:
            def iter_raw(self, size):
                yield data

            def close(self):
                pass

        return {"size": len(data), "type": "text/html"}, Response()

    def s3_upload(self, headers: dict, chunks) -> dict:
        bucket, key = headers["X-S3-Bucket"], headers["X-S3-Key"]
        from urllib.parse import unquote

        files = self._allowed({"bucket": bucket, "key_id": headers["X-S3-Key-Id"]})
        data = b"".join(chunks)
        files[unquote(key)] = data
        return {"size": len(data)}

    def _bucket(self, name: str) -> dict:
        data = self.bucket_data[name]
        return {
            "id": f"id-{name}",
            "name": name,
            "created": "2026-12-22T09:00:00Z",
            "objects": 0,
            "bytes": 0,
            "max_size": data["max_size"],
            "max_objects": data["max_objects"],
            "keys": [
                {
                    "id": k,
                    "name": self.key_data[k]["name"],
                    "read": f[0],
                    "write": f[1],
                    "owner": f[2],
                }
                for k, f in data["grants"].items()
            ],
        }

    def _key(self, key_id: str) -> dict:
        return {
            "id": key_id,
            "name": self.key_data[key_id]["name"],
            "created": "2026-12-22T09:00:00Z",
            "buckets": [
                {
                    "name": n,
                    "read": d["grants"][key_id][0],
                    "write": d["grants"][key_id][1],
                    "owner": d["grants"][key_id][2],
                }
                for n, d in self.bucket_data.items()
                if key_id in d["grants"]
            ],
        }

    def web_create(self, kind: str, spec: dict) -> dict:
        self.web_calls.append(("create", kind, spec))
        if not self.web_result.get("ok"):
            return self.web_result
        self.sites.append(spec)
        return {
            "ok": True,
            "code": None,
            "output": "",
            "path": f"/etc/{kind}/sites/{spec['domains'][0]}",
        }

    def web_enabled(self, kind: str, path: str, enabled: bool) -> dict:
        self.web_calls.append(("enabled", kind, path, enabled))
        return self.web_result

    def web_certificates(self) -> dict:
        return self.certs

    def web_job(self, job_id: str) -> dict:
        return {
            "id": job_id,
            "action": "certbot_issue",
            "target": DOMAIN,
            "status": "success",
            "output": "Congratulations",
            "started_at": "2026-12-22T10:00:00Z",
            "finished_at": "2026-12-22T10:00:20Z",
        }

    def web_certbot_issue(self, kind: str, body: dict) -> dict:
        self.web_calls.append(("certbot", kind, body))
        return {
            "id": "a" * 32,
            "action": "certbot_issue",
            "target": " ".join(body["domains"]),
            "status": "running",
            "output": "",
            "started_at": "2026-12-22T10:00:00Z",
            "finished_at": None,
        }

    def s3_action(self, action: str) -> dict:
        self.calls.append(action)
        if action == "delete-data":
            if self.container:
                raise ApiError(409, "s3_running")
            self.data = False
        elif action == "remove":
            self.container = None
        else:
            self.container = "running" if action == "start" else "stopped"
        return self._status()


@pytest.fixture
def fake(app, auth_client):
    agent = FakeS3Agent()
    previous = app.state.agent
    app.state.agent = agent
    yield agent
    app.state.agent = previous


def local_name(client) -> str:
    return client.get("/api/servers").json()[0]["name"]


def audit() -> list[tuple[str, str]]:
    with get_sessionmaker()() as db:
        rows = db.query(S3Action).order_by(S3Action.id).all()
        return [(row.action, row.result) for row in rows]


def test_nothing_is_installed_at_first(auth_client, fake):
    body = auth_client.get("/api/s3").json()
    assert body["state"] == "none"
    assert body["installed"] is False
    assert body["agent_error"] is None


def test_install_and_see_the_state(auth_client, fake):
    response = auth_client.post("/api/s3/install")
    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["state"], body["version"], body["installed"]) == ("running", "v2.6.0", True)
    assert body["has_credentials"] is True
    assert body["uptime_seconds"] == 42
    assert audit() == [("install", "ok")]
    # Refreshing the page is enough to see a service that stopped on its own.
    fake.container = "stopped"
    assert auth_client.get("/api/s3").json()["state"] == "stopped"


def test_secrets_are_encrypted_and_never_returned(auth_client, fake):
    responses = [
        auth_client.post("/api/s3/install").text,
        auth_client.get("/api/s3").text,
        auth_client.get("/api/s3/logs").text,
        auth_client.get("/api/servers").text,
    ]
    assert len(fake.tokens) == 2
    for text in responses:
        assert not any(secret in text for secret in fake.tokens)
    with get_sessionmaker()() as db:
        row = db.query(S3Space).one()
        assert row.admin_token_encrypted
        assert fake.tokens[0] not in row.admin_token_encrypted
        assert not any(
            fake.tokens[0] in json.dumps([r.detail, r.result]) for r in db.query(S3Action).all()
        )


def test_a_second_install_is_refused(auth_client, fake):
    assert auth_client.post("/api/s3/install").status_code == 200
    again = auth_client.post("/api/s3/install")
    assert (again.status_code, again.json()["code"]) == (409, "s3_exists")
    assert fake.calls.count("install") == 1
    assert audit() == [("install", "ok"), ("install", "s3_exists")]


def test_a_failed_install_shows_why_and_can_be_retried(auth_client, fake):
    fake.install_error = ApiError(502, "image_pull_failed", "no route to registry")
    failed = auth_client.post("/api/s3/install")
    assert failed.status_code == 502
    body = auth_client.get("/api/s3").json()
    assert body["state"] == "failed"
    assert "image_pull_failed" in body["last_error"]
    fake.install_error = None
    assert auth_client.post("/api/s3/install").json()["state"] == "running"
    assert audit() == [("install", "image_pull_failed"), ("install", "ok")]


def test_stop_and_start_keep_the_data(auth_client, fake):
    auth_client.post("/api/s3/install")
    assert auth_client.post("/api/s3/stop").json()["state"] == "stopped"
    assert auth_client.post("/api/s3/start").json()["state"] == "running"
    assert fake.data is True
    assert [a for a, _ in audit()] == ["install", "stop", "start"]


def test_remove_keeps_the_data_and_install_finds_it_again(auth_client, fake):
    auth_client.post("/api/s3/install")
    removed = auth_client.post("/api/s3/remove").json()
    assert (removed["state"], removed["installed"], removed["data_exists"]) == (
        "removed",
        False,
        True,
    )
    assert fake.data is True
    assert auth_client.post("/api/s3/install").json()["state"] == "running"


def test_actions_on_a_missing_space_are_404(auth_client, fake):
    for action in ("start", "stop", "remove"):
        response = auth_client.post(f"/api/s3/{action}")
        assert (response.status_code, response.json()["code"]) == (404, "s3_not_installed")


def test_data_is_deleted_only_when_removed_and_named(auth_client, fake):
    name = local_name(auth_client)
    auth_client.post("/api/s3/install")

    running = auth_client.post("/api/s3/delete-data", json={"confirm": name})
    assert (running.status_code, running.json()["code"]) == (409, "s3_running")

    auth_client.post("/api/s3/remove")
    wrong = auth_client.post("/api/s3/delete-data", json={"confirm": "not-the-name"})
    assert (wrong.status_code, wrong.json()["code"]) == (422, "confirmation_mismatch")
    assert fake.data is True

    done = auth_client.post("/api/s3/delete-data", json={"confirm": name})
    assert done.status_code == 200
    assert (done.json()["state"], done.json()["data_exists"]) == ("none", False)
    assert fake.data is False
    results = [r for a, r in audit() if a == "delete_data"]
    assert results == ["s3_running", "confirmation_mismatch", "ok"]


def test_read_only_mode_blocks_changes_but_not_reading(auth_client, fake):
    auth_client.post("/api/s3/install")
    server_id = auth_client.get("/api/servers").json()[0]["id"]
    with get_sessionmaker()() as db:
        db.add(ContainerSettings(id=server_id, read_only=True, hidden=[], locked=[], monitored=[]))
        db.commit()
    for path in ("install", "start", "stop", "remove"):
        response = auth_client.post(f"/api/s3/{path}")
        assert (response.status_code, response.json()["code"]) == (403, "containers_read_only")
    assert auth_client.get("/api/s3").json()["read_only"] is True
    assert auth_client.get("/api/s3/logs").status_code == 200


def test_an_outdated_agent_is_explained(auth_client, fake):
    fake.capable = False
    assert auth_client.get("/api/s3").json()["agent_error"] == "agent_outdated"
    response = auth_client.post("/api/s3/install")
    assert (response.status_code, response.json()["code"]) == (409, "agent_outdated")


def test_the_local_agent_being_off_is_explained(auth_client, fake):
    fake.down = "agent_unreachable"
    assert auth_client.get("/api/s3").json()["agent_error"] == "s3_local_agent_off"
    response = auth_client.post("/api/s3/install")
    assert (response.status_code, response.json()["code"]) == (503, "s3_local_agent_off")


def test_an_unreachable_agent_shows_the_last_known_state(auth_client, fake):
    auth_client.post("/api/s3/install")
    fake.down = "agent_timeout"
    body = auth_client.get("/api/s3").json()
    assert body["agent_error"] == "agent_timeout"
    assert (body["state"], body["version"]) == ("running", "v2.6.0")
    assert body["last_seen_at"] is not None


def test_the_stored_state_is_corrected_to_what_the_agent_reports(auth_client, fake):
    auth_client.post("/api/s3/install")
    # The service was removed by hand, and the data too.
    fake.container, fake.data = None, False
    assert auth_client.get("/api/s3").json()["state"] == "none"
    with get_sessionmaker()() as db:
        assert db.query(S3Space).count() == 0


def test_a_space_unknown_to_the_panel_is_found_again(auth_client, fake):
    # The panel's database was restored from an older backup.
    fake.container, fake.data = "running", True
    body = auth_client.get("/api/s3").json()
    assert (body["state"], body["installed"]) == ("running", True)


def test_a_server_with_a_space_cannot_be_deleted(auth_client, fake):
    response = auth_client.post(
        "/api/servers", json={"name": "edge", "host": "10.0.0.5", "port": 8443}
    )
    assert response.status_code == 201, response.text
    created = response.json()["server"]
    with get_sessionmaker()() as db:
        assert db.get(Server, created["id"]) is not None
        db.add(S3Space(server_id=created["id"], state="removed", created_at=utcnow()))
        db.commit()
    refused = auth_client.delete(f"/api/servers/{created['id']}")
    assert (refused.status_code, refused.json()["code"]) == (409, "server_has_s3")


def test_every_s3_route_needs_a_session(client):
    for method, path in (
        ("GET", "/api/s3"),
        ("GET", "/api/s3/logs"),
        ("POST", "/api/s3/install"),
        ("POST", "/api/s3/stop"),
        ("POST", "/api/s3/delete-data"),
    ):
        assert client.request(method, path, json={}).status_code == 401


# --- buckets, keys and grants ---


def installed(client, fake):
    assert client.post("/api/s3/install").status_code == 200
    return fake


def test_buckets_need_a_running_space(auth_client, fake):
    missing = auth_client.get("/api/s3/buckets")
    assert (missing.status_code, missing.json()["code"]) == (404, "s3_not_installed")
    installed(auth_client, fake)
    fake.container = "stopped"
    auth_client.get("/api/s3")  # the page notices
    stopped = auth_client.get("/api/s3/buckets")
    assert (stopped.status_code, stopped.json()["code"]) == (409, "s3_not_running")


def test_create_list_limit_and_delete_a_bucket(auth_client, fake):
    installed(auth_client, fake)
    made = auth_client.post("/api/s3/buckets", json={"name": "app-one", "max_size": 5_000_000})
    assert made.status_code == 201, made.text
    assert (made.json()["name"], made.json()["max_size"]) == ("app-one", 5_000_000)
    again = auth_client.post("/api/s3/buckets", json={"name": "app-one"})
    assert (again.status_code, again.json()["code"]) == (409, "s3_conflict")

    limited = auth_client.put("/api/s3/buckets/app-one/quota", json={"max_objects": 10})
    assert (limited.json()["max_size"], limited.json()["max_objects"]) == (None, 10)
    assert [b["name"] for b in auth_client.get("/api/s3/buckets").json()["buckets"]] == ["app-one"]

    wrong = auth_client.delete("/api/s3/buckets/app-one?confirm=other")
    assert (wrong.status_code, wrong.json()["code"]) == (422, "confirmation_mismatch")
    fake.objects.add("app-one")
    full = auth_client.delete("/api/s3/buckets/app-one?confirm=app-one")
    assert (full.status_code, full.json()["code"]) == (409, "s3_conflict")
    fake.objects.clear()
    assert auth_client.delete("/api/s3/buckets/app-one?confirm=app-one").status_code == 204
    assert auth_client.get("/api/s3/buckets").json()["buckets"] == []
    assert [r for a, r in audit() if a.startswith("bucket")] == [
        ("ok"),
        ("s3_conflict"),
        ("ok"),
        ("confirmation_mismatch"),
        ("s3_conflict"),
        ("ok"),
    ]


def test_a_key_secret_is_shown_once_and_never_kept(auth_client, fake):
    installed(auth_client, fake)
    created = auth_client.post("/api/s3/keys", json={"name": "project-a"})
    assert created.status_code == 201, created.text
    secret = created.json()["secret_key"]
    assert secret == "S" * 64
    listed = auth_client.get("/api/s3/keys")
    assert secret not in listed.text and "secret" not in listed.text
    with get_sessionmaker()() as db:
        stored = json.dumps(
            [(r.action, r.result, r.detail) for r in db.query(S3Action).all()]
            + [r.admin_token_encrypted for r in db.query(S3Space).all()]
        )
    assert secret not in stored
    assert auth_client.get("/api/s3").text.count(secret) == 0


def test_grants_set_what_a_key_may_do(auth_client, fake):
    installed(auth_client, fake)
    auth_client.post("/api/s3/buckets", json={"name": "app-one"})
    key = auth_client.post("/api/s3/keys", json={"name": "project-a"}).json()

    grant = {"bucket": "app-one", "key_id": key["id"], "read": True, "write": True}
    done = auth_client.put("/api/s3/grants", json=grant)
    assert done.status_code == 200, done.text
    assert [(k["name"], k["read"], k["write"], k["owner"]) for k in done.json()["keys"]] == [
        ("project-a", True, True, False)
    ]
    listed = auth_client.get("/api/s3/keys").json()["keys"][0]
    assert listed["buckets"] == [{"name": "app-one", "read": True, "write": True, "owner": False}]

    revoked = auth_client.put("/api/s3/grants", json={"bucket": "app-one", "key_id": key["id"]})
    assert revoked.json()["keys"] == []
    missing = auth_client.put("/api/s3/grants", json={**grant, "bucket": "nope"})
    assert (missing.status_code, missing.json()["code"]) == (404, "s3_not_found")

    assert auth_client.delete(f"/api/s3/keys/{key['id']}").status_code == 204
    assert auth_client.get("/api/s3/keys").json()["keys"] == []
    assert audit()[1:] == [
        ("bucket_create", "ok"),
        ("key_create", "ok"),
        ("grant_set", "ok"),
        ("grant_set", "ok"),
        ("grant_set", "s3_not_found"),
        ("key_delete", "ok"),
    ]


def test_changes_are_blocked_in_read_only_mode_but_lists_work(auth_client, fake):
    installed(auth_client, fake)
    auth_client.post("/api/s3/buckets", json={"name": "app-one"})
    server_id = auth_client.get("/api/servers").json()[0]["id"]
    with get_sessionmaker()() as db:
        db.add(ContainerSettings(id=server_id, read_only=True, hidden=[], locked=[], monitored=[]))
        db.commit()
    for method, path, body in (
        ("POST", "/api/s3/buckets", {"name": "app-two"}),
        ("PUT", "/api/s3/buckets/app-one/quota", {"max_size": 1}),
        ("POST", "/api/s3/keys", {"name": "k"}),
        ("PUT", "/api/s3/grants", {"bucket": "app-one", "key_id": "x", "read": True}),
        ("DELETE", "/api/s3/buckets/app-one?confirm=app-one", None),
    ):
        response = auth_client.request(method, path, json=body)
        assert (response.status_code, response.json()["code"]) == (403, "containers_read_only")
    assert auth_client.get("/api/s3/buckets").status_code == 200
    assert auth_client.get("/api/s3/keys").status_code == 200


def test_an_agent_without_bucket_support_is_outdated(auth_client, fake):
    installed(auth_client, fake)
    fake.buckets_capable = False
    response = auth_client.get("/api/s3/buckets")
    assert (response.status_code, response.json()["code"]) == (409, "agent_outdated")
    # The space itself still works with such an agent.
    assert auth_client.get("/api/s3").json()["state"] == "running"


def test_the_space_tells_how_to_reach_it(auth_client, fake):
    body = auth_client.get("/api/s3").json()
    assert (body["endpoint"], body["region"]) == ("http://mbp-s3:3900", "garage")


def test_invalid_names_are_refused_before_the_agent(auth_client, fake):
    installed(auth_client, fake)
    for name in ("ab", "x" * 64):
        assert auth_client.post("/api/s3/buckets", json={"name": name}).status_code == 422
    assert (
        auth_client.post("/api/s3/buckets", json={"name": "app-one", "max_size": -1}).status_code
        == 422
    )
    assert not any(c.startswith("buckets") for c in fake.calls)


# --- a domain with HTTPS ---

DOMAIN = "s3.example.com"


def certificate(days: int = 60) -> dict:
    from datetime import UTC, datetime, timedelta

    return {
        "names": [DOMAIN],
        "error": None,
        "not_after": (datetime.now(UTC) + timedelta(days=days)).isoformat(),
    }


def domain_on(client, fake, kind="nginx"):
    installed(client, fake)
    response = client.put("/api/s3/domain", json={"domain": DOMAIN, "kind": kind})
    assert response.status_code == 200, response.text
    return response.json()


def test_a_domain_gets_a_reverse_proxy_site_and_no_target_from_the_panel(auth_client, fake):
    body = domain_on(auth_client, fake)
    assert (body["domain"], body["web_kind"], body["domain_https"]) == (DOMAIN, "nginx", False)
    # Not encrypted yet: the page shows http until a certificate exists.
    assert body["endpoint"] == f"http://{DOMAIN}"
    (_, kind, spec) = fake.web_calls[0]
    assert (kind, spec) == ("nginx", {"template": "s3", "domains": [DOMAIN]})
    assert ("domain_set", "ok") in audit()


def test_the_endpoint_becomes_https_when_a_valid_certificate_exists(auth_client, fake):
    domain_on(auth_client, fake)
    fake.certs = {"/etc/letsencrypt/live/x/fullchain.pem": certificate()}
    body = auth_client.get("/api/s3").json()
    assert (body["domain_https"], body["endpoint"]) == (True, f"https://{DOMAIN}")
    fake.certs = {"/etc/letsencrypt/live/x/fullchain.pem": certificate(days=-1)}
    assert auth_client.get("/api/s3").json()["domain_https"] is False


def test_a_domain_needs_a_running_space_a_valid_name_and_the_loopback_port(auth_client, fake):
    nothing = auth_client.put("/api/s3/domain", json={"domain": DOMAIN, "kind": "nginx"})
    assert (nothing.status_code, nothing.json()["code"]) == (404, "s3_not_installed")
    installed(auth_client, fake)
    bad = auth_client.put("/api/s3/domain", json={"domain": "not a domain", "kind": "nginx"})
    assert (bad.status_code, bad.json()["code"]) == (422, "invalid_domain")
    fake.loopback = False
    old = auth_client.put("/api/s3/domain", json={"domain": DOMAIN, "kind": "nginx"})
    assert (old.status_code, old.json()["code"]) == (409, "s3_needs_reinstall")
    assert fake.web_calls == []


def test_only_one_domain_and_a_refused_site_is_not_remembered(auth_client, fake):
    installed(auth_client, fake)
    fake.web_result = {"ok": False, "code": "config_test_failed", "output": "nginx: [emerg]"}
    refused = auth_client.put("/api/s3/domain", json={"domain": DOMAIN, "kind": "nginx"})
    assert (refused.status_code, refused.json()["code"]) == (409, "config_test_failed")
    assert auth_client.get("/api/s3").json()["domain"] is None
    fake.web_result = {"ok": True}
    assert (
        auth_client.put("/api/s3/domain", json={"domain": DOMAIN, "kind": "nginx"}).status_code
        == 200
    )
    again = auth_client.put("/api/s3/domain", json={"domain": "other.example.com", "kind": "nginx"})
    assert (again.status_code, again.json()["code"]) == (409, "s3_domain_exists")


def test_the_web_servers_read_only_mode_blocks_the_domain(auth_client, fake):
    from mbp.models import WebServerSettings

    installed(auth_client, fake)
    server_id = auth_client.get("/api/servers").json()[0]["id"]
    with get_sessionmaker()() as db:
        db.add(WebServerSettings(id=server_id, read_only=True))
        db.commit()
    response = auth_client.put("/api/s3/domain", json={"domain": DOMAIN, "kind": "nginx"})
    assert (response.status_code, response.json()["code"]) == (403, "webservers_read_only")
    assert auth_client.get("/api/s3").json()["domain"] is None


def test_the_certificate_is_a_job_for_the_domain(auth_client, fake):
    none = auth_client.post("/api/s3/domain/certificate", json={})
    assert (none.status_code, none.json()["code"]) == (404, "s3_no_domain")
    domain_on(auth_client, fake)
    response = auth_client.post("/api/s3/domain/certificate", json={"email": "ops@example.com"})
    assert response.status_code == 202, response.text
    assert response.json()["id"] == "a" * 32
    (_, kind, payload) = fake.web_calls[-1]
    assert (kind, payload) == (
        "nginx",
        {"domains": [DOMAIN], "email": "ops@example.com", "redirect": True},
    )
    assert ("domain_cert", "ok") in audit()
    # The page follows the job with the web servers' own endpoint.
    job = auth_client.get(f"/api/webservers/-/jobs/{'a' * 32}")
    assert (job.status_code, job.json()["status"]) == (200, "success")


def test_removing_the_domain_switches_the_site_off(auth_client, fake):
    domain_on(auth_client, fake)
    fake.certs = {"x": certificate()}
    body = auth_client.delete("/api/s3/domain").json()
    assert (body["domain"], body["web_kind"]) == (None, None)
    assert body["endpoint"] == "http://mbp-s3:3900"
    assert fake.web_calls[-1][0:2] == ("enabled", "nginx")
    assert fake.web_calls[-1][3] is False
    assert auth_client.delete("/api/s3/domain").status_code == 404


def test_data_cannot_be_deleted_while_a_domain_points_at_it(auth_client, fake):
    domain_on(auth_client, fake)
    auth_client.post("/api/s3/remove")
    # The data was kept; so is the record that a domain is set up.
    assert auth_client.get("/api/s3").json()["state"] == "removed"
    refused = auth_client.post("/api/s3/delete-data", json={"confirm": local_name(auth_client)})
    assert (refused.status_code, refused.json()["code"]) == (409, "s3_domain_set")
    auth_client.delete("/api/s3/domain")
    assert (
        auth_client.post(
            "/api/s3/delete-data", json={"confirm": local_name(auth_client)}
        ).status_code
        == 200
    )


def test_domain_routes_need_a_session(client):
    for method, path in (
        ("PUT", "/api/s3/domain"),
        ("POST", "/api/s3/domain/certificate"),
        ("DELETE", "/api/s3/domain"),
    ):
        assert client.request(method, path, json={}).status_code == 401


# --- the files in a bucket ---


def space_with_bucket(client, fake, name="media"):
    installed(client, fake)
    assert client.post("/api/s3/buckets", json={"name": name}).status_code == 201
    return name


def test_files_the_panels_own_key_is_made_once_granted_and_never_listed(auth_client, fake):
    bucket = space_with_bucket(auth_client, fake)
    page = auth_client.get(f"/api/s3/buckets/{bucket}/objects")
    assert page.status_code == 200, page.text
    assert page.json() == {
        "bucket_public": False,
        "prefix": "",
        "folders": [],
        "files": [],
        "next_token": None,
    }
    # The first call was refused, the key was granted read and write, and the call repeated.
    paths = [path for path, _ in fake.object_calls]
    assert paths == ["list", "list"]
    assert fake.calls.count("keys/create") == 1
    auth_client.get(f"/api/s3/buckets/{bucket}/objects")
    assert fake.calls.count("keys/create") == 1
    # It is not one of the admin's keys: not in the key list, not on the bucket, not editable.
    assert auth_client.get("/api/s3/keys").json()["keys"] == []
    listed = auth_client.get("/api/s3/buckets").json()["buckets"][0]
    assert listed["keys"] == []
    internal = next(iter(fake.key_data))
    assert auth_client.delete(f"/api/s3/keys/{internal}").json()["code"] == "s3_internal_key"
    grant = {"bucket": bucket, "key_id": internal, "read": False, "write": False, "owner": False}
    assert auth_client.put("/api/s3/grants", json=grant).json()["code"] == "s3_internal_key"


def test_files_the_secret_of_the_panels_key_is_stored_encrypted(auth_client, fake):
    bucket = space_with_bucket(auth_client, fake)
    auth_client.get(f"/api/s3/buckets/{bucket}/objects")
    with get_sessionmaker()() as db:
        row = db.query(S3Space).one()
        assert row.panel_key_id and row.panel_key_secret_encrypted
        assert "S" * 64 not in row.panel_key_secret_encrypted


def test_files_folders_uploads_listing_and_download(auth_client, fake):
    bucket = space_with_bucket(auth_client, fake)
    base = f"/api/s3/buckets/{bucket}"
    made = auth_client.post(f"{base}/folders", json={"prefix": "", "name": "photos"})
    assert (made.status_code, made.json()) == (201, {"prefix": "photos/", "name": "photos"})
    sub = auth_client.post(f"{base}/folders", json={"prefix": "photos/", "name": "2026"})
    assert sub.json()["prefix"] == "photos/2026/"
    up = auth_client.put(f"{base}/upload?key=photos/a%20b.txt", content=b"hello" * 1000)
    assert (up.status_code, up.json()) == (201, {"size": 5000})
    auth_client.put(f"{base}/upload?key=readme.txt", content=b"top")

    top = auth_client.get(f"{base}/objects").json()
    assert [f["name"] for f in top["folders"]] == ["photos"]
    assert [(f["name"], f["size"]) for f in top["files"]] == [("readme.txt", 3)]
    inner = auth_client.get(f"{base}/objects?prefix=photos/").json()
    assert [f["name"] for f in inner["folders"]] == ["2026"]
    assert [(f["key"], f["name"]) for f in inner["files"]] == [("photos/a b.txt", "a b.txt")]

    got = auth_client.get(f"{base}/download?key=photos/a%20b.txt")
    assert got.content == b"hello" * 1000
    # Never served as a page: whatever the stored type, it is a sandboxed attachment.
    assert got.headers["content-disposition"].startswith("attachment;")
    assert got.headers["x-content-type-options"] == "nosniff"
    assert got.headers["content-security-policy"] == "sandbox"
    assert got.headers["content-type"].startswith("application/octet-stream")
    assert got.headers["x-object-type"] == "text/html"


def test_files_delete_one_or_a_whole_folder(auth_client, fake):
    bucket = space_with_bucket(auth_client, fake)
    base = f"/api/s3/buckets/{bucket}"
    for key in ("d/1.txt", "d/sub/2.txt", "keep.txt"):
        auth_client.put(f"{base}/upload?key={key}", content=b"x")
    assert auth_client.delete(f"{base}/objects?key=keep.txt").status_code == 204
    gone = auth_client.delete(f"{base}/folders?prefix=d/")
    assert (gone.status_code, gone.json()) == (200, {"deleted": 2})
    assert auth_client.get(f"{base}/objects").json()["files"] == []
    # A folder prefix ends with a slash; a bare name is refused.
    refused = auth_client.delete(f"{base}/folders?prefix=d")
    assert (refused.status_code, refused.json()["code"]) == (422, "invalid_object_key")


def test_files_bad_names_are_refused_before_anything_is_sent(auth_client, fake):
    bucket = space_with_bucket(auth_client, fake)
    base = f"/api/s3/buckets/{bucket}"
    for name in ("a/b", "..", " ", "x\x00y"):
        bad = auth_client.post(f"{base}/folders", json={"prefix": "", "name": name})
        assert (bad.status_code, bad.json()["code"]) == (422, "invalid_folder_name"), name
    assert auth_client.put(f"{base}/upload?key=/abs", content=b"x").json()["code"] == (
        "invalid_object_key"
    )
    assert auth_client.get(f"{base}/objects?prefix=photos").status_code == 422
    assert fake.object_calls == []


def test_files_changes_are_audited_and_follow_the_read_only_rule(auth_client, fake):
    bucket = space_with_bucket(auth_client, fake)
    base = f"/api/s3/buckets/{bucket}"
    auth_client.post(f"{base}/folders", json={"prefix": "", "name": "f"})
    auth_client.put(f"{base}/upload?key=f/x.txt", content=b"1")
    auth_client.get(f"{base}/download?key=f/x.txt")
    auth_client.delete(f"{base}/objects?key=f/x.txt")
    assert [a for a in audit() if a[0].startswith(("folder", "object"))] == [
        ("folder_create", "ok"),
        ("object_upload", "ok"),
        ("object_get", "ok"),
        ("object_delete", "ok"),
    ]
    with get_sessionmaker()() as db:
        db.add(ContainerSettings(id=1, read_only=True, hidden=[], locked=[], monitored=[]))
        db.commit()
    assert auth_client.put(f"{base}/upload?key=y", content=b"1").json()["code"] == (
        "containers_read_only"
    )
    assert auth_client.delete(f"{base}/objects?key=f/").json()["code"] == "containers_read_only"
    assert (
        auth_client.put(f"{base}/visibility", json={"public": True, "key": None}).status_code == 403
    )
    # Looking is still allowed.
    assert auth_client.get(f"{base}/objects").status_code == 200


def test_files_a_missing_file_and_an_outdated_agent(auth_client, fake):
    bucket = space_with_bucket(auth_client, fake)
    base = f"/api/s3/buckets/{bucket}"
    missing = auth_client.get(f"{base}/download?key=nope.txt")
    assert (missing.status_code, missing.json()["code"]) == (404, "s3_object_not_found")
    fake.objects_capable = False
    old = auth_client.get(f"{base}/objects")
    assert (old.status_code, old.json()["code"]) == (409, "agent_outdated")


def test_files_an_unknown_bucket_is_not_found(auth_client, fake):
    installed(auth_client, fake)
    response = auth_client.get("/api/s3/buckets/ghost/objects")
    assert (response.status_code, response.json()["code"]) == (404, "s3_not_found")


def test_files_share_links_need_the_https_domain(auth_client, fake):
    bucket = space_with_bucket(auth_client, fake)
    base = f"/api/s3/buckets/{bucket}"
    auth_client.put(f"{base}/upload?key=a.txt", content=b"1")
    none = auth_client.post(f"{base}/share", json={"key": "a.txt", "expires_in": 3600})
    assert (none.status_code, none.json()["code"]) == (409, "s3_no_public_endpoint")
    auth_client.put("/api/s3/domain", json={"domain": DOMAIN, "kind": "nginx"})
    fake.certs = {"x": certificate()}
    link = auth_client.post(f"{base}/share", json={"key": "a.txt", "expires_in": 600})
    assert link.status_code == 200, link.text
    assert link.json()["url"].startswith(f"https://{DOMAIN}/{bucket}/a.txt?")
    assert link.json()["expires_in"] == 600
    assert ("object_share", "ok") in audit()
    too_long = auth_client.post(f"{base}/share", json={"key": "a.txt", "expires_in": 10**9})
    assert too_long.status_code == 422


def test_files_routes_need_a_session(client):
    for method, path in (
        ("GET", "/api/s3/buckets/x/objects"),
        ("POST", "/api/s3/buckets/x/folders"),
        ("DELETE", "/api/s3/buckets/x/objects?key=a"),
        ("GET", "/api/s3/buckets/x/download?key=a"),
        ("PUT", "/api/s3/buckets/x/upload?key=a"),
        ("POST", "/api/s3/buckets/x/share"),
    ):
        assert client.request(method, path).status_code == 401, path


def test_public_file_and_bucket(auth_client, fake):
    bucket = space_with_bucket(auth_client, fake)
    base = f"/api/s3/buckets/{bucket}"
    key = "عکس +&.png"
    for name in [key, "other.html"]:
        auth_client.put(f"{base}/upload", params={"key": name}, content=b"test")

    def listing():
        page = auth_client.get(f"{base}/objects").json()
        return {f["key"]: f["public_url"] for f in page["files"]}

    def visibility(public, target=None):
        assert (
            auth_client.put(
                f"{base}/visibility", json={"public": public, "key": target}
            ).status_code
            == 204
        )

    assert listing()[key] is None
    visibility(True, key)
    link = listing()[key]
    assert auth_client.get(link.split("?")[0], params={"key": "other.html"}).status_code == 404
    visibility(True)
    other = listing()["other.html"]
    assert auth_client.get(other).headers["content-disposition"] == "attachment"
    visibility(False)
    assert auth_client.get(other).status_code == 404
    assert auth_client.head(link).headers["content-length"] == "4"
    got = auth_client.get(link)
    assert got.content == b"test"
    assert got.headers["content-type"] == "image/png"
    visibility(False, key)
    assert auth_client.get(link).status_code == 404
    visibility(True, key)
    fresh = listing()[key]
    assert fresh != link
    auth_client.delete(f"{base}/objects", params={"key": key})
    auth_client.put(f"{base}/upload", params={"key": key}, content=b"replacement")
    assert auth_client.get(fresh).status_code == 404
    visibility(True, key)
    final = listing()[key]
    auth_client.cookies.clear()
    assert auth_client.get(final).content == b"replacement"
    assert auth_client.put(f"{base}/visibility", json={"public": True}).status_code == 401


def test_public_links_require_explicit_scope_and_same_bucket(auth_client, fake, monkeypatch):
    from mbp.config import get_settings

    monkeypatch.setattr(get_settings(), "s3_public_origin", "https://cdn.example.org")
    bucket = space_with_bucket(auth_client, fake)
    base = f"/api/s3/buckets/{bucket}"
    # A missing or misspelled key must never publish the entire bucket.
    assert auth_client.put(f"{base}/visibility", json={"public": True}).status_code == 422
    publish = {"public": True, "key": None}
    assert auth_client.put(f"{base}/visibility", json=publish).status_code == 204
    auth_client.put(f"{base}/upload", params={"key": "1/Capture001.png"}, content=b"png")
    page = auth_client.get(f"{base}/objects", params={"prefix": "1/"}).json()
    assert page["bucket_public"]
    link = page["files"][0]["public_url"]
    assert link.startswith("https://cdn.example.org/api/public/s3/")
    assert link.endswith("?key=1%2FCapture001.png")
    assert auth_client.get(link).content == b"png"
    original = fake._bucket
    monkeypatch.setattr(fake, "_bucket", lambda name: {**original(name), "id": "new-bucket"})
    assert auth_client.get(link).status_code == 404
    assert not auth_client.get(f"{base}/objects").json()["bucket_public"]


def test_external_proxy_origins_without_managed_certificate(auth_client, fake):
    bucket = space_with_bucket(auth_client, fake)
    base = f"/api/s3/buckets/{bucket}"
    auth_client.put(f"{base}/upload?key=a.png", content=b"image")
    settings = {"share_origin": "https://s3.example.org/", "public_origin": "cdn.example.org"}
    result = auth_client.put("/api/s3/origins", json=settings)
    assert result.json()["share_origin"] == "https://s3.example.org"
    assert result.json()["domain"] is None
    body = {"key": "a.png", "expires_in": 604800}
    link = auth_client.post(f"{base}/share", json=body)
    assert link.json()["url"].startswith("https://s3.example.org/media/a.png?")
    assert link.json()["expires_in"] == 604800
    auth_client.put(f"{base}/visibility", json={"public": True, "key": None})
    assert auth_client.get("/api/s3/buckets").json()["buckets"][0]["bucket_public"]
    file = auth_client.get(f"{base}/objects").json()["files"][0]
    assert file["public_url"].startswith("https://cdn.example.org/api/public/s3/")
    for bad in ["http://example.org", "https://user@host.org", "example.org/path"]:
        assert (
            auth_client.put("/api/s3/origins", json={**settings, "public_origin": bad}).status_code
            == 422
        )
    auth_client.put("/api/s3/origins", json={"share_origin": "", "public_origin": ""})
    assert auth_client.post(f"{base}/share", json=body).status_code == 409
