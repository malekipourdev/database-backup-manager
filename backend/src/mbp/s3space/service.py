"""The managed S3 space of a server: rules on top of its agent, and the audit log.

The panel keeps what the agent cannot: the admin token (encrypted, regenerated at each
installation, never returned) and the last known state. What the agent reports is what the
page shows; the stored state is corrected to match it.
"""

import hashlib
import logging
import re
import secrets
from datetime import UTC, datetime
from urllib.parse import quote

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from mbp.api.errors import ApiError
from mbp.config import get_settings
from mbp.containers.agent_client import AgentClient
from mbp.db import utcnow
from mbp.logging import register_secret
from mbp.models import S3Action, S3Space, Server
from mbp.models.s3 import S3Public
from mbp.repositories.container_repository import ContainerRepository
from mbp.repositories.s3_repository import S3Repository
from mbp.security import crypto
from mbp.webservers.service import WebServerService

logger = logging.getLogger(__name__)

ACTIONS = ("start", "stop", "remove")
# Where a project on the same server reaches the space (see mbp.agent.s3): on the panel's
# own server by name, on the panel's compose network; elsewhere on the loopback interface.
ENDPOINT_LOCAL = "http://mbp-s3:3900"
ENDPOINT_REMOTE = "http://127.0.0.1:3900"
REGION = "garage"
PANEL_KEY_NAME = "mbp-panel"
DOMAIN_RE = re.compile(r"([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}")
# States in which a new installation is allowed.
REINSTALLABLE = ("removed", "failed")


class S3Service:
    def __init__(self, db: Session, agent: AgentClient, server: Server) -> None:
        self.db = db
        self.agent = agent
        self.server = server
        self.repo = S3Repository(db)

    # --- reading ---

    def _capable(self, buckets: bool = False, objects: bool = False) -> None:
        """Raises a clear error when this server's agent cannot manage S3 (and its buckets)."""
        try:
            caps = self.agent.capabilities()
        except ApiError as exc:
            if exc.code == "agent_unreachable" and self.server.is_local:
                raise ApiError(503, "s3_local_agent_off") from exc
            raise
        if (
            not caps.get("s3")
            or (buckets and not caps.get("s3_buckets"))
            or (objects and not caps.get("s3_objects"))
        ):
            raise ApiError(409, "agent_outdated")

    def view(self) -> dict:
        """The space as the page shows it. An unreachable agent gives the last known state."""
        row = self.repo.get(self.server.id)
        try:
            self._capable()
            live = self.agent.s3_status()
        except ApiError as exc:
            return self._out(row, None, exc.code)
        row = self._reconcile(row, live)
        return self._out(row, live, None, self._https(row))

    def _reconcile(self, row: S3Space | None, live: dict) -> S3Space | None:
        """Correct the stored state to what the agent reports."""
        now = utcnow()
        if live.get("installed"):
            if row is None:
                # Installed on the server but unknown here (the panel's database was restored).
                row = S3Space(server_id=self.server.id, state=live["state"], created_at=now)
                self.repo.add(row)
            row.state = live["state"]
            row.version = live.get("version")
            row.last_error = None
        elif row is not None and row.state != "failed":
            if live.get("data_exists") or row.domain:
                row.state = "removed"
            else:
                self.repo.delete(row)
                row = None
        if row is not None:
            row.last_seen_at = now
        self.db.commit()
        return row

    def _https(self, row: S3Space | None) -> bool | None:
        """Whether the domain has a valid certificate on the server; None without a domain."""
        if row is None or not row.domain:
            return None
        try:
            certs = self.agent.web_certificates()
        except ApiError:
            return None
        now = datetime.now(UTC)
        for info in certs.values():
            if info.get("error") or row.domain not in (info.get("names") or []):
                continue
            try:
                if datetime.fromisoformat(info["not_after"]) > now:
                    return True
            except (KeyError, ValueError):
                continue
        return False

    def _out(
        self,
        row: S3Space | None,
        live: dict | None,
        agent_error: str | None,
        https: bool | None = None,
    ) -> dict:
        settings = ContainerRepository(self.db).get_settings(self.server.id)
        out: dict = {
            "installed": row is not None and row.state not in ("removed", "failed"),
            "state": row.state if row else "none",
            "version": row.version if row else None,
            "installed_at": row.installed_at if row else None,
            "last_error": row.last_error if row else None,
            "last_seen_at": row.last_seen_at if row else None,
            "has_credentials": bool(row and row.admin_token_encrypted),
            "data_exists": bool(live and live.get("data_exists"))
            or (row is not None and row.state == "removed"),
            "uptime_seconds": live.get("uptime_seconds") if live else None,
            "agent_error": agent_error,
            "read_only": settings.read_only,
            "server_name": self.server.name,
            "is_local": self.server.is_local,
            "endpoint": self._endpoint(row, https),
            "domain": row.domain if row else None,
            "domain_https": https,
            "share_origin": row.share_origin if row else None,
            "public_origin": row.public_origin if row else None,
            "web_kind": row.web_kind if row else None,
            # Published on the host's loopback interface, as a web server needs (None: unknown).
            "loopback": live.get("loopback") if live else None,
            "region": REGION,
        }
        return out

    def _endpoint(self, row: S3Space | None, https: bool | None) -> str:
        if row is not None and row.domain:
            return f"{'https' if https else 'http'}://{row.domain}"
        return ENDPOINT_LOCAL if self.server.is_local else ENDPOINT_REMOTE

    def logs(self, tail: int) -> dict:
        self._capable()
        return self.agent.s3_logs(tail)

    # --- changing ---

    def _guard(self) -> None:
        if ContainerRepository(self.db).get_settings(self.server.id).read_only:
            raise ApiError(403, "containers_read_only")
        self._capable()

    def install(self, *, actor: str, source: str) -> dict:
        return self._run("install", actor, source, self._install)

    def act(self, action: str, *, actor: str, source: str) -> dict:
        if action not in ACTIONS:
            raise ApiError(404, "not_found")
        return self._run(action, actor, source, lambda: self._act(action))

    def delete_data(self, confirm: str, *, actor: str, source: str) -> dict:
        def run() -> dict:
            if confirm != self.server.name:
                raise ApiError(422, "confirmation_mismatch", fields={"confirm": "mismatch"})
            row = self.repo.get(self.server.id)
            if row is not None and row.state not in ("removed", "failed"):
                raise ApiError(409, "s3_running")
            if row is not None and row.domain:
                raise ApiError(409, "s3_domain_set")
            live = self.agent.s3_action("delete-data")
            if row is not None:
                self.repo.delete(row)
                self.db.commit()
            return live

        return self._run("delete_data", actor, source, run)

    def _install(self) -> dict:
        row = self.repo.get(self.server.id)
        if row is not None and row.state not in REINSTALLABLE:
            raise ApiError(409, "s3_exists")
        admin_token = secrets.token_urlsafe(32)
        rpc_secret = secrets.token_hex(32)
        register_secret(admin_token)
        register_secret(rpc_secret)
        now = utcnow()
        if row is None:
            row = S3Space(server_id=self.server.id, state="installing", created_at=now)
            self.repo.add(row)
        row.state = "installing"
        row.last_error = None
        row.admin_token_encrypted = crypto.encrypt(admin_token)
        try:
            self.db.commit()
        except IntegrityError as exc:
            self.db.rollback()
            raise ApiError(409, "s3_exists") from exc
        try:
            live = self.agent.s3_install(admin_token, rpc_secret)
        except ApiError as exc:
            row = self.repo.get(self.server.id)
            if row is not None:
                row.state = "failed"
                row.last_error = f"{exc.code}: {exc.detail}"[:300] if exc.detail else exc.code
                self.db.commit()
            raise
        row = self.repo.get(self.server.id)
        row.state = live["state"]
        row.version = live.get("version")
        row.installed_at = utcnow()
        row.last_seen_at = row.installed_at
        self.db.commit()
        return live

    def _act(self, action: str) -> dict:
        row = self.repo.get(self.server.id)
        if row is None or row.state == "removed":
            raise ApiError(404, "s3_not_installed")
        if row.state == "failed":
            # The agent cleaned up after the failure; only the failed entry can be dismissed.
            if action != "remove":
                raise ApiError(404, "s3_not_installed")
            live = self.agent.s3_status()
            if live.get("installed"):
                live = self.agent.s3_action("remove")
            row.state = "removed"
            self.db.commit()
            return live
        live = self.agent.s3_action(action)
        row.state = "removed" if action == "remove" else live["state"]
        row.last_seen_at = utcnow()
        self.db.commit()
        return live

    def _run(self, action: str, actor: str, source: str, work, target: str = "", view=True):
        try:
            self._guard()
            result = work()
        except ApiError as exc:
            detail = " ".join(part for part in (target, exc.detail) if part)
            self._audit(actor, source, action, exc.code, detail or None)
            raise
        self._audit(actor, source, action, "ok", target or None)
        logger.info("%s (%s) did %s on the S3 space of %s", actor, source, action, self.server.name)
        return self.view() if view else result

    def _audit(self, actor: str, source: str, action: str, result: str, detail: str | None) -> None:
        self.repo.add_action(
            S3Action(
                created_at=utcnow(),
                actor=actor[:100],
                source=source,
                server_id=self.server.id,
                server_name=self.server.name[:60],
                action=action,
                result=result[:64],
                detail=(detail or None) and detail[:300],
            )
        )
        self.db.commit()

    # --- buckets, keys and who may use what ---

    def _token(self) -> str:
        """The admin token, for the agent; the space must be installed and running."""
        row = self.repo.get(self.server.id)
        if row is None or not row.admin_token_encrypted or row.state in ("removed", "failed"):
            raise ApiError(404, "s3_not_installed")
        if row.state not in ("running", "unhealthy"):
            raise ApiError(409, "s3_not_running")
        token = crypto.decrypt(row.admin_token_encrypted)
        register_secret(token)
        return token

    def _admin(self, path: str, **payload) -> dict:
        self._capable(buckets=True)
        return self.agent.s3_admin(path, {"admin_token": self._token(), **payload})

    def _internal_id(self) -> str | None:
        row = self.repo.get(self.server.id)
        return row.panel_key_id if row else None

    def buckets(self) -> list[dict]:
        hidden = self._internal_id()
        buckets = self._admin("buckets/list")["buckets"]
        row = self.repo.get(self.server.id)
        published = set(
            self.db.execute(
                select(S3Public.bucket_id, S3Public.bucket).where(
                    S3Public.space_id == row.id, S3Public.key == ""
                )
            )
        )
        for bucket in buckets:
            bucket["bucket_public"] = (bucket["id"], bucket["name"]) in published
            bucket["keys"] = [k for k in bucket.get("keys", []) if k["id"] != hidden]
        return buckets

    def keys(self) -> list[dict]:
        hidden = self._internal_id()
        return [k for k in self._admin("keys/list")["keys"] if k["id"] != hidden]

    def create_bucket(
        self, name: str, max_size: int | None, max_objects: int | None, *, actor: str, source: str
    ) -> dict:
        return self._change(
            "bucket_create",
            actor,
            source,
            name,
            lambda: self._admin(
                "buckets/create", name=name, max_size=max_size, max_objects=max_objects
            ),
        )

    def set_quota(
        self, name: str, max_size: int | None, max_objects: int | None, *, actor: str, source: str
    ) -> dict:
        return self._change(
            "bucket_quota",
            actor,
            source,
            name,
            lambda: self._admin(
                "buckets/quota", name=name, max_size=max_size, max_objects=max_objects
            ),
        )

    def delete_bucket(self, name: str, confirm: str, *, actor: str, source: str) -> None:
        def work() -> dict:
            if confirm != name:
                raise ApiError(422, "confirmation_mismatch", fields={"confirm": "mismatch"})
            result = self._admin("buckets/delete", name=name)
            self._forget_links(name, prefix="")
            return result

        self._change("bucket_delete", actor, source, name, work)

    def create_key(self, name: str, *, actor: str, source: str) -> dict:
        """The key with its secret: shown once, never stored by the panel."""
        key = self._change(
            "key_create", actor, source, name, lambda: self._admin("keys/create", name=name)
        )
        register_secret(key["secret_key"])
        return key

    def delete_key(self, key_id: str, *, actor: str, source: str) -> None:
        if key_id == self._internal_id():
            raise ApiError(409, "s3_internal_key")
        self._change(
            "key_delete", actor, source, key_id, lambda: self._admin("keys/delete", key_id=key_id)
        )

    def set_grant(
        self,
        bucket: str,
        key_id: str,
        read: bool,
        write: bool,
        owner: bool,
        *,
        actor: str,
        source: str,
    ) -> dict:
        if key_id == self._internal_id():
            raise ApiError(409, "s3_internal_key")
        flags = "".join(c for c, on in (("r", read), ("w", write), ("o", owner)) if on) or "-"
        return self._change(
            "grant_set",
            actor,
            source,
            f"{bucket} {key_id} {flags}",
            lambda: self._admin(
                "grants", bucket=bucket, key_id=key_id, read=read, write=write, owner=owner
            ),
        )

    def _change(self, action: str, actor: str, source: str, target: str, work) -> dict:
        return self._run(action, actor, source, work, target=target, view=False)

    # --- a domain with HTTPS, through the server's web server ---

    def _web(self) -> WebServerService:
        return WebServerService(self.db, self.agent, self.server)

    def set_domain(self, domain: str, kind: str, *, actor: str, source: str) -> dict:
        """Serve the space on a domain: a reverse-proxy site on the server's nginx or Apache."""
        name = domain.strip().lower()

        def work() -> dict:
            if not DOMAIN_RE.fullmatch(name) or len(name) > 253:
                raise ApiError(422, "invalid_domain", fields={"domain": "invalid_domain"})
            row = self.repo.get(self.server.id)
            if row is None or row.state in ("removed", "failed"):
                raise ApiError(404, "s3_not_installed")
            if row.state not in ("running", "unhealthy"):
                raise ApiError(409, "s3_not_running")
            if row.domain:
                raise ApiError(409, "s3_domain_exists")
            if not self.agent.s3_status().get("loopback"):
                # Installed before the port was published: installing again keeps the data.
                raise ApiError(409, "s3_needs_reinstall")
            result = self._web().change(
                kind,
                "create",
                name,
                lambda: self.agent.web_create(kind, {"template": "s3", "domains": [name]}),
                actor=actor,
                source=source,
            )
            if not result.get("ok"):
                raise ApiError(409, result.get("code") or "web_change_failed", result.get("output"))
            row.domain, row.web_kind, row.web_site_path = name, kind, result.get("path")
            self.db.commit()
            return result

        return self._run("domain_set", actor, source, work, target=name)

    def issue_certificate(self, email: str | None, *, actor: str, source: str) -> dict:
        """Ask Let's Encrypt for the domain's certificate (a job the page follows)."""

        def work() -> dict:
            row = self._with_domain()
            web = self._web()
            payload = {
                "domains": [row.domain],
                "email": email or web.settings.acme_email,
                "redirect": True,
            }
            return web.start_job(
                row.web_kind,
                "certbot_issue",
                row.domain,
                lambda: self.agent.web_certbot_issue(row.web_kind, payload),
                actor=actor,
                source=source,
            )

        job = self._run("domain_cert", actor, source, work, target=self._domain_name(), view=False)
        return job

    def remove_domain(self, *, actor: str, source: str) -> dict:
        """Stop serving the space on its domain: the site is switched off (its file stays)."""

        def work() -> dict:
            row = self._with_domain()
            result = self._web().change(
                row.web_kind,
                "disable",
                row.web_site_path or row.domain,
                lambda: self.agent.web_enabled(row.web_kind, row.web_site_path, False),
                actor=actor,
                source=source,
            )
            if not result.get("ok"):
                raise ApiError(409, result.get("code") or "web_change_failed", result.get("output"))
            row.domain = row.web_kind = row.web_site_path = None
            self.db.commit()
            return result

        return self._run("domain_remove", actor, source, work, target=self._domain_name())

    def _with_domain(self) -> S3Space:
        row = self.repo.get(self.server.id)
        if row is None or not row.domain or not row.web_kind:
            raise ApiError(404, "s3_no_domain")
        return row

    def _domain_name(self) -> str:
        row = self.repo.get(self.server.id)
        return row.domain if row and row.domain else ""

    # --- the files in a bucket, through the panel's own key ---

    def _panel_key(self) -> tuple[str, str]:
        """The panel's own key (made on first use): its id and secret."""
        row = self.repo.get(self.server.id)
        if row is not None and row.panel_key_id and row.panel_key_secret_encrypted:
            secret = crypto.decrypt(row.panel_key_secret_encrypted)
            register_secret(secret)
            return row.panel_key_id, secret
        key = self._admin("keys/create", name=PANEL_KEY_NAME)
        register_secret(key["secret_key"])
        row = self.repo.get(self.server.id)
        row.panel_key_id = key["id"]
        row.panel_key_secret_encrypted = crypto.encrypt(key["secret_key"])
        self.db.commit()
        return key["id"], key["secret_key"]

    def _ensure_access(self, bucket: str) -> None:
        """Lets the panel's key read and write this bucket (it has no rights until granted)."""
        key_id, _ = self._panel_key()
        known = {b["name"] for b in self._admin("buckets/list")["buckets"]}
        if bucket not in known:
            raise ApiError(404, "s3_not_found")
        self._admin("grants", bucket=bucket, key_id=key_id, read=True, write=True, owner=False)

    def _access(self, bucket: str) -> dict:
        self._capable(buckets=True, objects=True)
        self._token()
        key_id, secret = self._panel_key()
        return {"key_id": key_id, "secret": secret, "bucket": bucket}

    def _files(self, bucket: str, path: str, **extra) -> dict:
        """One call about the files; the panel's key is granted the bucket the first time."""
        payload = {**self._access(bucket), **extra}
        try:
            return self.agent.s3_objects(path, payload)
        except ApiError as exc:
            if exc.code != "s3_object_denied":
                raise
        self._ensure_access(bucket)
        return self.agent.s3_objects(path, payload)

    @staticmethod
    def _valid_key(key: str) -> str:
        if (
            not key
            or key.startswith("/")
            or len(key.encode()) > 1024
            or any(ord(c) < 32 or ord(c) == 127 for c in key)
        ):
            raise ApiError(422, "invalid_object_key", fields={"key": "invalid_object_key"})
        return key

    @staticmethod
    def _valid_prefix(prefix: str) -> str:
        if prefix and not prefix.endswith("/"):
            raise ApiError(422, "invalid_object_key", fields={"prefix": "invalid_object_key"})
        if prefix:
            S3Service._valid_key(prefix)
        return prefix

    def list_objects(self, bucket: str, prefix: str, token: str | None, limit: int) -> dict:
        prefix = self._valid_prefix(prefix)
        page = self._files(bucket, "list", prefix=prefix, token=token, limit=limit)
        keys = [f["key"] for f in page["files"]]
        links = list(self.db.scalars(self._links(bucket).where(S3Public.key.in_(["", *keys]))))
        bucket_id = self._bucket_id(bucket) if links else None
        tokens = {link.key: link.token for link in links if link.bucket_id == bucket_id}
        origin = self.repo.get(self.server.id).public_origin or get_settings().s3_public_origin

        def describe(f):
            key = f["key"]
            token = tokens.get(key) or tokens.get("")
            url = f"{origin}/api/public/s3/{token}?key={quote(key, safe='')}" if token else None
            return {**f, "name": key[len(prefix) :], "public_url": url, "published": key in tokens}

        return {
            "bucket_public": "" in tokens,
            "prefix": prefix,
            "folders": [
                {"prefix": p, "name": p[len(prefix) :].rstrip("/")} for p in page["folders"]
            ],
            "files": [describe(f) for f in page["files"]],
            "next_token": page["next_token"],
        }

    def make_folder(self, bucket: str, prefix: str, name: str, *, actor: str, source: str) -> dict:
        prefix = self._valid_prefix(prefix)
        clean = name.strip()
        if (
            not clean
            or "/" in clean
            or clean in (".", "..")
            or len(clean.encode()) > 255
            or any(ord(c) < 32 or ord(c) == 127 for c in clean)
        ):
            raise ApiError(422, "invalid_folder_name", fields={"name": "invalid_folder_name"})
        key = self._valid_key(f"{prefix}{clean}/")

        def work() -> dict:
            self._ensure_access(bucket)
            self._files(bucket, "folder", key=key)
            return {"prefix": key}

        return self._run("folder_create", actor, source, work, target=f"{bucket}/{key}", view=False)

    def delete_object(self, bucket: str, key: str, *, actor: str, source: str) -> None:
        key = self._valid_key(key)

        def work() -> dict:
            self._ensure_access(bucket)
            result = self._files(bucket, "delete", key=key)
            self._forget_links(bucket, key=key)
            return result

        self._run("object_delete", actor, source, work, target=f"{bucket}/{key}", view=False)

    def delete_folder(self, bucket: str, prefix: str, *, actor: str, source: str) -> dict:
        prefix = self._valid_prefix(prefix)
        if not prefix:
            raise ApiError(422, "invalid_object_key", fields={"prefix": "invalid_object_key"})

        def work() -> dict:
            self._ensure_access(bucket)
            result = self._files(bucket, "delete-prefix", prefix=prefix)
            self._forget_links(bucket, prefix=prefix)
            return result

        return self._run(
            "folder_delete", actor, source, work, target=f"{bucket}/{prefix}", view=False
        )

    def object_info(self, bucket: str, key: str) -> dict:
        return self._files(bucket, "head", key=self._valid_key(key))

    def open_download(self, bucket: str, key: str, *, actor: str, source: str):
        """(info, open response) of a file; the caller streams it and closes it."""
        key = self._valid_key(key)
        payload = self._access(bucket)
        payload["key"] = key
        try:
            result = self.agent.s3_download(payload)
        except ApiError as exc:
            if exc.code != "s3_object_denied":
                self._audit(actor, source, "object_get", exc.code, f"{bucket}/{key}")
                raise
            self._ensure_access(bucket)
            result = self.agent.s3_download(payload)
        self._audit(actor, source, "object_get", "ok", f"{bucket}/{key}")
        return result

    def upload(self, bucket: str, key: str, chunks, *, actor: str, source: str) -> dict:
        key = self._valid_key(key)

        def work() -> dict:
            self._capable(buckets=True, objects=True)
            self._ensure_access(bucket)
            access = self._access(bucket)
            headers = {
                "X-S3-Key-Id": access["key_id"],
                "X-S3-Secret": access["secret"],
                "X-S3-Bucket": bucket,
                "X-S3-Key": quote(key, safe="/"),
            }
            return self.agent.s3_upload(headers, chunks)

        return self._run("object_upload", actor, source, work, target=f"{bucket}/{key}", view=False)

    def share(self, bucket: str, key: str, expires: int, *, actor: str, source: str) -> dict:
        """A link that downloads the file until it expires; needs the space's HTTPS domain."""
        key = self._valid_key(key)

        def work() -> dict:
            row = self.repo.get(self.server.id)
            endpoint = row.share_origin if row else None
            if not endpoint and row and row.domain and self._https(row):
                endpoint = f"https://{row.domain}"
            if not endpoint:
                raise ApiError(409, "s3_no_public_endpoint")
            self._files(bucket, "head", key=key)
            result = self._files(bucket, "share", key=key, endpoint=endpoint, expires=expires)
            return {"url": result["url"], "expires_in": expires}

        return self._run("object_share", actor, source, work, target=f"{bucket}/{key}", view=False)

    def _bucket_id(self, name: str) -> str:
        for item in self._admin("buckets/list", name=name)["buckets"]:
            if item["name"] == name:
                return item["id"]
        raise ApiError(404, "s3_bucket_not_found")

    def _links(self, bucket: str):
        row = self.repo.get(self.server.id)
        if not row:
            raise ApiError(404, "s3_not_installed")
        return select(S3Public).where(S3Public.space_id == row.id, S3Public.bucket == bucket)

    def visibility(self, bucket: str, key: str | None, public: bool, *, actor: str, source: str):
        def work():
            if key is not None:
                self._valid_key(key)
            bucket_id = self._bucket_id(bucket)
            query = self._links(bucket).where(S3Public.bucket_id == bucket_id)
            # Keep indexes short on MySQL and distinguish case-sensitive S3 keys.
            digest = hashlib.sha256((key or "").encode()).hexdigest()
            link = self.db.scalar(query.where(S3Public.key_hash == digest))
            if public and not link:
                self._ensure_access(bucket)
                if key:
                    self.object_info(bucket, key)
                row = self.repo.get(self.server.id)
                self.db.add(
                    S3Public(
                        token=secrets.token_hex(24),
                        key_hash=digest,
                        space_id=row.id,
                        bucket=bucket,
                        bucket_id=bucket_id,
                        key=key or "",
                    )
                )
                try:
                    self.db.flush()
                except IntegrityError as exc:
                    self.db.rollback()
                    raise ApiError(409, "s3_conflict") from exc
            elif not public and link:
                self.db.delete(link)

        self._run(
            "publish" if public else "unpublish",
            actor,
            source,
            work,
            target=f"{bucket}/{key or ''}",
            view=False,
        )

    def public_download(self, link: S3Public, key: str):
        # Never grant permissions, mint credentials or write audit records for anonymous traffic.
        row = self.repo.get(self.server.id)
        if (
            not row
            or not row.panel_key_id
            or not row.panel_key_secret_encrypted
            or any(part in (".", "..") for part in key.split("/"))
            or self._bucket_id(link.bucket) != link.bucket_id
        ):
            raise ApiError(404, "s3_object_not_found")
        return self.agent.s3_download(
            {
                "bucket": link.bucket,
                "key": self._valid_key(key),
                "key_id": row.panel_key_id,
                "secret": crypto.decrypt(row.panel_key_secret_encrypted),
            }
        )

    def _forget_links(self, bucket: str, *, key=None, prefix=None):
        for link in self.db.scalars(self._links(bucket)):
            if (key is not None and link.key == key) or (
                prefix is not None and link.key.startswith(prefix)
            ):
                self.db.delete(link)

    def set_origins(self, share: str, public: str, *, actor: str, source: str):
        """Operator-managed HTTPS endpoints. No probes or changes to host configuration."""

        def normalize(value: str):
            value = value.strip().lower().removeprefix("https://").removesuffix("/")
            if not value:
                return None
            host, _, port = value.partition(":")
            if (
                not DOMAIN_RE.fullmatch(host)
                or len(host) > 253
                or (
                    ":" in value
                    and (not re.fullmatch("[0-9]{1,5}", port) or not 1 <= int(port) <= 65535)
                )
            ):
                raise ApiError(422, "invalid_domain")
            suffix = f":{int(port)}" if port and int(port) != 443 else ""
            return f"https://{host}{suffix}"

        def work():
            self._token()
            row = self.repo.get(self.server.id)
            row.share_origin, row.public_origin = normalize(share), normalize(public)

        return self._run("link_origins", actor, source, work)
