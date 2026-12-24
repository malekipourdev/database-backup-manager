"""The managed S3 space of this server: one Garage container, run by the agent.

The agent builds the container from fixed values (a pinned image, fixed ports and paths); the
panel sends only the two secrets Garage needs. The secrets are written into the container's
/etc as files readable by root only, never into its environment or command line, and the
agent keeps no copy: the panel sends the admin token again whenever it needs it.

Reachability: on the panel's own server the container joins the panel's internal network and
publishes nothing; on another server its two ports are published on the loopback interface only.
The data lives in two named volumes, so removing the container keeps it.
"""

import contextlib
import io
import re
import tarfile
import time
from datetime import UTC, datetime

import httpx

from mbp.agent.docker import (
    MAX_LOG_LINES,
    PANEL_LABEL,
    DockerClient,
    DockerError,
    parse_logs,
)

IMAGE = "dxflrs/garage"
VERSION = "v2.6.0"
# Pinned by digest as well as by version: a moved tag can never change what runs.
DIGEST = "sha256:4b5a318fc9fe2fbec5d3af590eeafe05d83492e6411266fa0b9e215c20264013"
CONTAINER = "mbp-s3"
DATA_VOLUME = "mbp-s3-data"
META_VOLUME = "mbp-s3-meta"
ROLE = "s3"
S3_PORT = 3900
# Where the host's web server reaches the S3 API (a fixed value, never sent by the panel).
S3_TARGET = "http://127.0.0.1:3900"
RPC_PORT = 3901
ADMIN_PORT = 3903
HEALTH_TIMEOUT_SECONDS = 40
ACTIONS = ("start", "stop", "remove", "delete-data")

BUCKET_RE = re.compile(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]")
KEY_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}")
KEY_ID_RE = re.compile(r"GK[0-9a-f]{24}")
ADMIN_TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{32,128}")
RPC_SECRET_RE = re.compile(r"[0-9a-f]{64}")

CONFIG = f"""metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "lmdb"
replication_factor = 1
rpc_bind_addr = "[::]:{RPC_PORT}"
rpc_public_addr = "127.0.0.1:{RPC_PORT}"
rpc_secret_file = "/etc/garage-rpc-secret"

[s3_api]
s3_region = "garage"
api_bind_addr = "[::]:{S3_PORT}"

[admin]
api_bind_addr = "[::]:{ADMIN_PORT}"
admin_token_file = "/etc/garage-admin-token"
"""


def config_archive(admin_token: str, rpc_secret: str) -> bytes:
    """The container's /etc files as a tar: the secrets are readable by root (uid 0) only."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as tar:
        for name, content, mode in (
            ("garage.toml", CONFIG, 0o644),
            ("garage-rpc-secret", rpc_secret, 0o600),
            ("garage-admin-token", admin_token, 0o600),
        ):
            data = content.encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = mode
            info.uid = info.gid = 0
            info.mtime = int(time.time())
            tar.addfile(info, io.BytesIO(data))
    return out.getvalue()


class S3Manager:
    def __init__(
        self,
        docker: DockerClient,
        *,
        remote: bool,
        network: str = "mbp-net",
        http: httpx.Client | None = None,
    ) -> None:
        self.docker = docker
        self.remote = remote
        self.network = network
        # Where the agent reaches the container's admin API (never published to the network).
        host = "127.0.0.1" if remote else CONTAINER
        self.admin_url = f"http://{host}:{ADMIN_PORT}"
        # ... and its S3 API, for the files of the space.
        self.data_url = f"http://{host}:{S3_PORT}"
        self.http = http or httpx.Client(timeout=5.0)

    # --- reading ---

    def _inspect(self) -> dict | None:
        try:
            return self.docker.inspect(CONTAINER)
        except DockerError as exc:
            if exc.code == "container_not_found":
                return None
            raise

    def healthy(self) -> bool:
        try:
            return self.http.get(f"{self.admin_url}/health").status_code == 200
        except httpx.HTTPError:
            return False

    def data_exists(self) -> bool:
        return self.docker.volume_exists(DATA_VOLUME) or self.docker.volume_exists(META_VOLUME)

    def status(self) -> dict:
        inspect = self._inspect()
        data = self.data_exists()
        if inspect is None:
            return {"installed": False, "state": "absent", "data_exists": data, "version": None}
        state = inspect.get("State") or {}
        running = state.get("Status") == "running"
        label = "stopped"
        if running:
            label = "running" if self.healthy() else "unhealthy"
        labels = (inspect.get("Config") or {}).get("Labels") or {}
        published = (inspect.get("HostConfig") or {}).get("PortBindings") or {}
        started = state.get("StartedAt") if running else None
        uptime = None
        if started and not started.startswith("0001"):
            try:
                begun = datetime.fromisoformat(started.replace("Z", "+00:00"))
                uptime = max(0, int((datetime.now(UTC) - begun).total_seconds()))
            except ValueError:
                uptime = None
        return {
            "installed": True,
            "state": label,
            "data_exists": data,
            "version": labels.get("mbp.s3.version", VERSION),
            "started_at": started if running else None,
            "uptime_seconds": uptime,
            "restart_count": inspect.get("RestartCount", 0),
            # Published on the host's loopback interface, so a web server can serve it.
            "loopback": f"{S3_PORT}/tcp" in published,
            "error": (state.get("Error") or None) if not running else None,
        }

    def logs(self, tail: int) -> dict:
        inspect = self._inspect()
        if inspect is None:
            raise DockerError("s3_not_installed", 404)
        lines = parse_logs(self.docker.logs_raw(inspect["Id"], min(tail, MAX_LOG_LINES)), False)
        return {"lines": lines[-tail:], "truncated": len(lines) > tail}

    # --- changing ---

    def _admin(self, token: str, method: str, path: str, json: dict | None = None) -> dict:
        try:
            response = self.http.request(
                method,
                f"{self.admin_url}{path}",
                json=json,
                headers={"Authorization": f"Bearer {token}"},
            )
        except httpx.HTTPError as exc:
            raise DockerError("s3_unreachable", 502) from exc
        if response.status_code >= 400:
            raise self._admin_error(response)
        # Deletions answer with an empty body.
        return response.json() if response.content.strip() else {}

    @staticmethod
    def _admin_error(response: httpx.Response) -> DockerError:
        """The S3 service's refusal as an agent error (its message holds no secrets)."""
        try:
            message = str(response.json().get("message", ""))[:300]
        except ValueError:
            message = ""
        status = response.status_code
        if status == 404:
            return DockerError("s3_not_found", 404, message)
        if status == 409:
            return DockerError("s3_conflict", 409, message)
        if status == 400:
            return DockerError("s3_invalid", 422, message)
        return DockerError("s3_admin_error", 502, f"HTTP {status}")

    def _prepare_layout(self, token: str) -> None:
        """A single node needs one role in the cluster layout before it accepts objects."""
        status = self._admin(token, "GET", "/v2/GetClusterStatus")
        nodes = status.get("nodes") or []
        if not nodes:
            raise DockerError("s3_admin_error", 502, "no node")
        if nodes[0].get("role") is not None:
            return  # data kept from an earlier installation
        node_id = nodes[0]["id"]
        staged = self._admin(
            token,
            "POST",
            "/v2/UpdateClusterLayout",
            {"roles": [{"id": node_id, "zone": "dc1", "capacity": 10**12, "tags": []}]},
        )
        self._admin(
            token, "POST", "/v2/ApplyClusterLayout", {"version": int(staged.get("version", 0)) + 1}
        )

    def _wait_ready(self, token: str) -> None:
        deadline = time.monotonic() + HEALTH_TIMEOUT_SECONDS
        last: DockerError | None = None
        while time.monotonic() < deadline:
            inspect = self._inspect()
            if inspect is None or (inspect.get("State") or {}).get("Status") != "running":
                raise DockerError("s3_exited", 502, "the S3 service stopped while starting")
            try:
                self._prepare_layout(token)
                last = None
                break
            except DockerError as exc:
                last = exc
                time.sleep(1)
        if last is not None:
            raise last
        while time.monotonic() < deadline:
            if self.healthy():
                return
            time.sleep(1)
        raise DockerError("s3_unhealthy", 502, "the S3 service did not become healthy")

    def install(self, admin_token: str, rpc_secret: str) -> dict:
        if not ADMIN_TOKEN_RE.fullmatch(admin_token) or not RPC_SECRET_RE.fullmatch(rpc_secret):
            raise DockerError("invalid_s3_secret", 422)
        if self._inspect() is not None:
            raise DockerError("s3_exists", 409)
        if not self.docker.image_present(f"{IMAGE}@{DIGEST}"):
            self.docker.pull_image(IMAGE, DIGEST)
        created = [v for v in (DATA_VOLUME, META_VOLUME) if not self.docker.volume_exists(v)]
        for volume in created:
            self.docker.create_volume(volume, {PANEL_LABEL: ROLE})
        ref = None
        try:
            ref = self.docker.create(self._container_body(), CONTAINER)
            self.docker.put_archive(ref, "/etc", config_archive(admin_token, rpc_secret))
            self.docker.start(ref)
            self._wait_ready(admin_token)
        except DockerError:
            # Nothing half-installed stays behind; data that existed before is never touched.
            if ref is not None:
                self._remove_quietly()
            for volume in created:
                self.docker.remove_volume(volume)
            raise
        return self.status()

    def _container_body(self) -> dict:
        host: dict = {
            "Binds": [f"{DATA_VOLUME}:/var/lib/garage/data", f"{META_VOLUME}:/var/lib/garage/meta"],
            "RestartPolicy": {"Name": "unless-stopped"},
            "CapDrop": ["ALL"],
            "SecurityOpt": ["no-new-privileges:true"],
        }
        body: dict = {
            "Image": f"{IMAGE}@{DIGEST}",
            "Labels": {PANEL_LABEL: ROLE, "mbp.s3.version": VERSION},
            "HostConfig": host,
        }
        # Loopback only: the firewall and the internet never see these ports. The S3 port is
        # published in both modes so the host's web server can serve it on a domain; on the
        # panel's own server the admin port stays on the internal network only.
        bindings = {f"{S3_PORT}/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(S3_PORT)}]}
        body["ExposedPorts"] = {f"{S3_PORT}/tcp": {}}
        if self.remote:
            bindings[f"{ADMIN_PORT}/tcp"] = [{"HostIp": "127.0.0.1", "HostPort": str(ADMIN_PORT)}]
            body["ExposedPorts"][f"{ADMIN_PORT}/tcp"] = {}
        host["PortBindings"] = bindings
        if not self.remote:
            host["NetworkMode"] = self.network
            body["NetworkingConfig"] = {"EndpointsConfig": {self.network: {"Aliases": [CONTAINER]}}}
        return body

    def _remove_quietly(self) -> None:
        with contextlib.suppress(DockerError):
            self.docker.remove(CONTAINER)

    def act(self, action: str) -> dict:
        if action not in ACTIONS:
            raise DockerError("invalid_action", 400)
        inspect = self._inspect()
        if action == "delete-data":
            if inspect is not None:
                raise DockerError("s3_running", 409)
            self.docker.remove_volume(DATA_VOLUME)
            self.docker.remove_volume(META_VOLUME)
            return self.status()
        if inspect is None:
            raise DockerError("s3_not_installed", 404)
        if action == "remove":
            self.docker.remove(inspect["Id"])
        else:
            self.docker.action(inspect["Id"], action)
        return self.status()

    # --- buckets, keys and who may use what (the S3 service's admin API) ---

    def _bucket_view(self, info: dict) -> dict:
        quotas = info.get("quotas") or {}
        return {
            "id": info["id"],
            "name": (info.get("globalAliases") or [""])[0],
            "created": info.get("created"),
            "objects": info.get("objects", 0),
            "bytes": info.get("bytes", 0),
            "max_size": quotas.get("maxSize"),
            "max_objects": quotas.get("maxObjects"),
            "keys": [
                {
                    "id": key["accessKeyId"],
                    "name": key.get("name", ""),
                    "read": bool((key.get("permissions") or {}).get("read")),
                    "write": bool((key.get("permissions") or {}).get("write")),
                    "owner": bool((key.get("permissions") or {}).get("owner")),
                }
                for key in info.get("keys") or []
            ],
        }

    @staticmethod
    def _checked_bucket(name: str) -> str:
        if not BUCKET_RE.fullmatch(name) or ".." in name:
            raise DockerError("invalid_bucket_name", 422)
        return name

    @staticmethod
    def _checked_key(key_id: str) -> str:
        if not KEY_ID_RE.fullmatch(key_id):
            raise DockerError("s3_not_found", 404)
        return key_id

    def _bucket_info(self, token: str, name: str) -> dict:
        self._checked_bucket(name)
        return self._admin(token, "GET", f"/v2/GetBucketInfo?globalAlias={name}")

    def bucket_info(self, token: str, name: str) -> dict:
        return self._bucket_view(self._bucket_info(token, name))

    def list_buckets(self, token: str) -> list[dict]:
        listed = self._admin(token, "GET", "/v2/ListBuckets")
        infos = [self._admin(token, "GET", f"/v2/GetBucketInfo?id={item['id']}") for item in listed]
        return sorted((self._bucket_view(info) for info in infos), key=lambda b: b["name"])

    def create_bucket(
        self, token: str, name: str, max_size: int | None, max_objects: int | None
    ) -> dict:
        self._checked_bucket(name)
        info = self._admin(token, "POST", "/v2/CreateBucket", {"globalAlias": name})
        if max_size is not None or max_objects is not None:
            info = self._set_quota(token, info["id"], max_size, max_objects)
        return self._bucket_view(info)

    def _set_quota(
        self, token: str, bucket_id: str, max_size: int | None, max_objects: int | None
    ) -> dict:
        return self._admin(
            token,
            "POST",
            f"/v2/UpdateBucket?id={bucket_id}",
            {"quotas": {"maxSize": max_size, "maxObjects": max_objects}},
        )

    def set_quota(
        self, token: str, name: str, max_size: int | None, max_objects: int | None
    ) -> dict:
        info = self._bucket_info(token, name)
        return self._bucket_view(self._set_quota(token, info["id"], max_size, max_objects))

    def delete_bucket(self, token: str, name: str) -> None:
        info = self._bucket_info(token, name)
        # The service refuses a bucket that still holds objects.
        self._admin(token, "POST", f"/v2/DeleteBucket?id={info['id']}")

    def list_keys(self, token: str) -> list[dict]:
        listed = self._admin(token, "GET", "/v2/ListKeys")
        keys = []
        for item in listed:
            info = self._admin(token, "GET", f"/v2/GetKeyInfo?id={item['id']}")
            keys.append(
                {
                    "id": item["id"],
                    "name": item.get("name", ""),
                    "created": item.get("created"),
                    "buckets": [
                        {
                            "name": (b.get("globalAliases") or [""])[0],
                            "read": bool((b.get("permissions") or {}).get("read")),
                            "write": bool((b.get("permissions") or {}).get("write")),
                            "owner": bool((b.get("permissions") or {}).get("owner")),
                        }
                        for b in info.get("buckets") or []
                    ],
                }
            )
        return sorted(keys, key=lambda k: (k["name"].lower(), k["id"]))

    def create_key(self, token: str, name: str) -> dict:
        """The only time the secret key is returned: the service can show it again, the panel
        does not keep it."""
        if not KEY_NAME_RE.fullmatch(name):
            raise DockerError("invalid_key_name", 422)
        info = self._admin(token, "POST", "/v2/CreateKey", {"name": name})
        return {
            "id": info["accessKeyId"],
            "name": info.get("name", name),
            "created": info.get("created"),
            "secret_key": info["secretAccessKey"],
            "buckets": [],
        }

    def delete_key(self, token: str, key_id: str) -> None:
        self._admin(token, "POST", f"/v2/DeleteKey?id={self._checked_key(key_id)}")

    def set_grant(
        self, token: str, bucket: str, key_id: str, read: bool, write: bool, owner: bool
    ) -> dict:
        """Make the key's rights on the bucket exactly these (all false: no access)."""
        info = self._bucket_info(token, bucket)
        self._checked_key(key_id)
        wanted = {"read": read, "write": write, "owner": owner}
        for path, flags in (
            ("/v2/AllowBucketKey", {k: True for k, v in wanted.items() if v}),
            ("/v2/DenyBucketKey", {k: True for k, v in wanted.items() if not v}),
        ):
            if flags:
                info = self._admin(
                    token,
                    "POST",
                    path,
                    {
                        "bucketId": info["id"],
                        "accessKeyId": key_id,
                        "permissions": {"read": False, "write": False, "owner": False} | flags,
                    },
                )
        return self._bucket_view(info)
